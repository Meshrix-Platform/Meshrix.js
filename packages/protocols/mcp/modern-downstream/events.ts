import { createHash } from "node:crypto";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import type { AuthenticatedContext } from "@meshrix/contracts/gateway";
import { canonicalJson } from "#meshrix/contracts/serialization/canonical-json";
import {
  decodeWebhookSecret, deliverMcpWebhook, nodeWebhookFetch, verifyWebhook, webhookUrl,
  type McpWebhookDeliveryOptions, type McpWebhookEvent, type McpWebhookFetch, type McpWebhookTarget
} from "./webhooks.ts";

export { CallbackEndpointError, deliverMcpWebhook, MCP_EVENT_MAX_BYTES, nodeWebhookFetch } from "./webhooks.ts";
export type { McpWebhookDeliveryOptions, McpWebhookEvent, McpWebhookFetch, McpWebhookRequest, McpWebhookTarget } from "./webhooks.ts";

const DEFAULT_TTL_MS = 24 * 60 * 60_000;
const MIN_TTL_MS = 60_000;
const MAX_TTL_MS = 7 * DEFAULT_TTL_MS;
const ROTATION_MS = 5 * 60_000;
const VERIFIED_TTL_MS = 5 * 60_000;
const VERIFIED_LIMIT = 1024;

const EVENT_METHODS = ["events/list", "events/subscribe", "events/unsubscribe"] as const;
export type McpEventMethod = typeof EVENT_METHODS[number];
export function isMcpEventMethod(method: string): method is McpEventMethod {
  return EVENT_METHODS.some((eventMethod) => eventMethod === method);
}

type Awaitable<T> = T | Promise<T>;
type Fields = Readonly<Record<string, unknown>>;

export interface McpEventDefinition {
  readonly name: string;
  readonly description: string;
  readonly delivery: readonly ["webhook"];
  readonly inputSchema: Fields;
  readonly payloadSchema: Fields;
}

export interface McpEventPage {
  readonly events: readonly McpEventDefinition[];
  readonly nextCursor?: string;
}

export interface McpEventOwner {
  readonly tenant: string;
  readonly principal: string;
}

export interface McpEventFilter extends McpEventOwner {
  readonly name: string;
  readonly arguments: Fields;
}

export interface McpEventCheckpoint {
  readonly cursor: string | null;
  readonly truncated: boolean;
}

export interface McpEventSubscription extends McpEventFilter, McpWebhookTarget, McpEventCheckpoint {
  readonly expiresAtMs: number | null;
}

export interface McpEventSubscriptionStore {
  get(id: string): Awaitable<McpEventSubscription | undefined>;
  /** Atomically replace or delete the record, including across server replicas.
   * Keep records durable and protect URLs and signing keys at rest. Owners
   * should garbage-collect expired subscriptions and expired rotation keys. */
  update(id: string, change: (current: McpEventSubscription | undefined) => McpEventSubscription | undefined): Awaitable<void>;
}

export interface McpEventsProvider {
  /** Return only this authenticated audience's visible definitions. */
  list(context: AuthenticatedContext, cursor?: string): Awaitable<McpEventPage>;
  /** Definitions and schemas are trusted configuration, immutable once exposed. */
  definition(owner: McpEventOwner, name: string): Awaitable<McpEventDefinition | undefined>;
  /** When no request context is present, recheck current account and filter access
   * using the persisted owner identity. Never assume past consent is current. */
  authorize(filter: McpEventFilter, context?: AuthenticatedContext): Awaitable<boolean>;
  allowNonExpiring?(filter: McpEventFilter, context: AuthenticatedContext): Awaitable<boolean>;
  /** Optional replay checkpoint. The event source owns matching filters, replay
   * and durable acknowledgement, and must not checkpoint past undelivered events. */
  checkpoint?(filter: McpEventFilter, cursor: string | null): Awaitable<McpEventCheckpoint>;
}

export interface McpEventsOptions {
  readonly provider: McpEventsProvider;
  readonly store: McpEventSubscriptionStore;
  readonly webhookFetch?: McpWebhookFetch;
}

export class McpEventParamsError extends Error {}
export class McpEventAccessError extends Error {}

function record(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function active(subscription: McpEventSubscription | undefined, now: number): subscription is McpEventSubscription {
  return Boolean(subscription && (subscription.expiresAtMs === null || subscription.expiresAtMs > now));
}

export class McpEvents {
  readonly #provider: McpEventsProvider;
  readonly #store: McpEventSubscriptionStore;
  readonly #fetch: McpWebhookFetch;
  readonly #ajv = new Ajv2020({ strict: false, validateFormats: false, ownProperties: true, addUsedSchema: false });
  readonly #validators = new WeakMap<Fields, ValidateFunction>();
  readonly #verified = new Map<string, number>();

  constructor({ provider, store, webhookFetch = nodeWebhookFetch }: McpEventsOptions) {
    this.#provider = provider;
    this.#store = store;
    this.#fetch = webhookFetch;
  }

  #valid(schema: Fields, value: Fields): boolean {
    let validate = this.#validators.get(schema);
    if (!validate) {
      validate = this.#ajv.compile(schema);
      // AJV holds compiled schemas strongly by default. Provider definitions can
      // be replaced; let their validators be reclaimed with them.
      this.#ajv.removeSchema(schema);
      this.#validators.set(schema, validate);
    }
    return validate(value) === true;
  }

  async #verify(filter: McpEventFilter, url: string, id: string, key: Buffer, signal?: AbortSignal): Promise<void> {
    const cacheKey = canonicalJson([filter.tenant, filter.principal, url]);
    if ((this.#verified.get(cacheKey) ?? 0) > Date.now()) return;
    await verifyWebhook(url, id, key, this.#fetch, signal);
    this.#verified.delete(cacheKey);
    if (this.#verified.size >= VERIFIED_LIMIT) {
      const oldest = this.#verified.keys().next();
      if (!oldest.done) this.#verified.delete(oldest.value);
    }
    this.#verified.set(cacheKey, Date.now() + VERIFIED_TTL_MS);
  }

  async handle(method: McpEventMethod, context: AuthenticatedContext, input: unknown, signal?: AbortSignal): Promise<Fields> {
    if (input !== undefined && !record(input)) throw new McpEventParamsError("Event parameters must be an object.");
    const params = input ?? {};
    if (method === "events/list") {
      if (params.cursor !== undefined && typeof params.cursor !== "string") throw new McpEventParamsError("Invalid event list cursor.");
      const { events, nextCursor } = await this.#provider.list(context, params.cursor);
      return {
        events: events.map(({ name, description, inputSchema, payloadSchema }) => ({
          name, description, inputSchema, payloadSchema, delivery: ["webhook"]
        })),
        ...(nextCursor === undefined ? {} : { nextCursor })
      };
    }
    const { name, arguments: args = {}, delivery, cursor, ttlMs } = params;
    if (typeof name !== "string" || !name || !record(args) || !record(delivery) || delivery.mode !== "webhook") {
      throw new McpEventParamsError("An event name, object arguments and webhook delivery are required.");
    }
    const url = webhookUrl(delivery.url);
    const filter: McpEventFilter = { tenant: context.tenant, principal: context.principal, name, arguments: args };
    const id = `sub_${createHash("sha256").update(canonicalJson([filter.tenant, filter.principal, url, name, args])).digest("base64url")}`;
    if (method === "events/unsubscribe") {
      signal?.throwIfAborted();
      // The owner is part of the lookup key; no catalog access is required to
      // stop your own subscription, even if the event is no longer published.
      await this.#store.update(id, () => { signal?.throwIfAborted(); return undefined; });
      return {};
    }
    if ((cursor !== undefined && cursor !== null && typeof cursor !== "string")
      || (ttlMs !== undefined && ttlMs !== null && (typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs <= 0))) {
      throw new McpEventParamsError("Invalid event cursor or subscription lifetime.");
    }
    const secret = delivery.secret;
    let key: Buffer;
    try {
      key = decodeWebhookSecret(secret);
    } catch {
      throw new McpEventParamsError("Invalid webhook signing secret.");
    }
    const definition = await this.#provider.definition({ tenant: filter.tenant, principal: filter.principal }, name);
    if (!definition || definition.name !== name) throw new McpEventParamsError("Unknown event name.");
    if (!this.#valid(definition.inputSchema, args)) throw new McpEventParamsError("Arguments do not match the event input schema.");
    if (!await this.#provider.authorize(filter, context)) throw new McpEventAccessError("Event subscription is not authorized.");
    signal?.throwIfAborted();
    await this.#verify(filter, url, id, key, signal);
    const checkpoint = await this.#provider.checkpoint?.(filter, cursor ?? null) ?? { cursor: null, truncated: false };
    const nonExpiring = ttlMs === null && await this.#provider.allowNonExpiring?.(filter, context);
    const lifetime = typeof ttlMs === "number" ? Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, ttlMs)) : DEFAULT_TTL_MS;
    let expiresAtMs: number | null = null;
    await this.#store.update(id, (current) => {
      signal?.throwIfAborted();
      const now = Date.now();
      expiresAtMs = nonExpiring ? null : now + lifetime;
      const previousSecret = !active(current, now) ? undefined
        : current.secret !== secret ? { secret: current.secret, validUntilMs: now + ROTATION_MS }
        : (current.previousSecret?.validUntilMs ?? 0) > now ? current.previousSecret : undefined;
      return { ...filter, ...checkpoint, id, url, secret: secret as string, expiresAtMs, ...(previousSecret ? { previousSecret } : {}) };
    });
    return { id, refreshBefore: expiresAtMs === null ? null : new Date(expiresAtMs).toISOString(), ...checkpoint };
  }

  /** Deliver an event already matched by the source to this subscription's filter.
   * An absent result means the subscription is gone, expired or unauthorized. */
  deliver(id: string, event: McpWebhookEvent, options: Omit<McpWebhookDeliveryOptions, "webhookFetch"> = {}) {
    return deliverMcpWebhook(async () => {
      const subscription = await this.#store.get(id);
      if (!active(subscription, Date.now())) return undefined;
      const { tenant, principal, name, arguments: args, expiresAtMs } = subscription;
      if (name !== event.name) throw new McpEventParamsError("Event name does not match the subscription.");
      if (!await this.#provider.authorize({ tenant, principal, name, arguments: args })) return undefined;
      const definition = await this.#provider.definition({ tenant, principal }, name);
      if (!definition) return undefined;
      if (!this.#valid(definition.payloadSchema, event.data)) throw new McpEventParamsError("Event data does not match the payload schema.");
      if (expiresAtMs !== null && expiresAtMs <= Date.now()) return undefined;
      return subscription;
    }, event, { ...options, webhookFetch: this.#fetch });
  }
}
