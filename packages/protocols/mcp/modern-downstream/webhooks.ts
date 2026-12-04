import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { classifyOutboundHost } from "@meshrix/foundation/security/outbound-egress-policy";

export const MCP_EVENT_MAX_BYTES = 262_144;
const WEBHOOK_TIMEOUT_MS = 10_000;
const MAX_CHALLENGE_BYTES = 4096;

export interface McpWebhookEvent {
  readonly eventId: string;
  readonly name: string;
  /** Occurrence time in ISO 8601 with a timezone, not the signing time. */
  readonly timestamp: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly cursor: string | null;
}

export interface McpWebhookTarget {
  readonly id: string;
  readonly url: string;
  readonly secret: string;
  readonly previousSecret?: { readonly secret: string; readonly validUntilMs: number };
}

export interface McpWebhookRequest {
  readonly method: "POST";
  readonly redirect: "error";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal: AbortSignal;
}

/** Inject only transports that pin validated public addresses, preserve TLS identity,
 * reject redirects, and honor cancellation through response body consumption. */
export type McpWebhookFetch = (url: string, init: McpWebhookRequest) => Promise<Response>;

type CallbackReason = "invalid_url" | "challenge_failed" | "timeout" | "delivery_failed";

export class CallbackEndpointError extends Error {
  readonly reason: CallbackReason;

  constructor(reason: CallbackReason) {
    super("CallbackEndpointError");
    this.name = "CallbackEndpointError";
    this.reason = reason;
  }
}

// Additional conservative exclusions beyond the shared egress classifier.
const specialUse = new BlockList();
for (const ip of ["192.0.0.0", "192.0.2.0", "192.88.99.0", "198.51.100.0", "203.0.113.0"]) {
  specialUse.addSubnet(ip, 24, "ipv4");
}
for (const [ip, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  specialUse.addSubnet(ip, bits, "ipv6");
}
const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");

function publicAddress(address: string): boolean {
  const family = isIP(address);
  if (classifyOutboundHost(address).category !== "public") return false;
  if (family === 4) return !specialUse.check(address, "ipv4");
  return family === 6 && !address.includes("%") && globalIpv6.check(address, "ipv6") && !specialUse.check(address, "ipv6");
}

export function webhookUrl(value: unknown): string {
  // Check the original text too: WHATWG normalizes away empty credentials
  // and the URL's hash getter does not distinguish an empty fragment.
  const authority = typeof value === "string" ? /^https:\/\/([^/\\?#\s]+)/i.exec(value)?.[1] : undefined;
  if (typeof value !== "string" || !authority || authority.includes("@") || /[\s\\#\u0000-\u001f\u007f]/u.test(value)) {
    throw new CallbackEndpointError("invalid_url");
  }
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || !url.hostname || url.username || url.password) {
    throw new CallbackEndpointError("invalid_url");
  }
  const host = classifyOutboundHost(url.hostname.replace(/\.$/u, ""));
  if (host.restricted || (host.kind !== "hostname" && !publicAddress(host.host))) {
    throw new CallbackEndpointError("invalid_url");
  }
  return url.href;
}

/** Direct HTTPS: no proxy, no pooled connection, no redirect and no second DNS
 * lookup. Node dials only the address returned by this lookup and uses the URL
 * hostname for SNI and certificate verification. Literal IPs are checked above. */
export const nodeWebhookFetch: McpWebhookFetch = async (target, init) => {
  const url = webhookUrl(target);
  return new Promise<Response>((resolve, reject) => {
    const outgoing = request(url, {
      method: "POST",
      agent: false,
      rejectUnauthorized: true,
      signal: init.signal,
      headers: { ...init.headers, "Content-Length": Buffer.byteLength(init.body) },
      lookup(host, options, callback) {
        lookup(host, { all: true }, (error, addresses) => {
          if (error) return callback(error, "", 0);
          const first = addresses[0];
          if (!first || addresses.some(({ address }) => !publicAddress(address))) {
            return callback(new CallbackEndpointError("invalid_url"), "", 0);
          }
          if (options.all) callback(null, addresses);
          else callback(null, first.address, first.family);
        });
      }
    }, (incoming) => {
      const status = incoming.statusCode ?? 500;
      if (status < 200 || status > 599 || (status >= 300 && status < 400)) {
        incoming.destroy();
        reject(new CallbackEndpointError("delivery_failed"));
        return;
      }
      const headers = new Headers();
      for (const [name, values] of Object.entries(incoming.headersDistinct)) {
        for (const value of values ?? []) headers.append(name, value);
      }
      const empty = status === 204 || status === 205;
      const body = empty ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
      if (empty) incoming.destroy();
      resolve(new Response(body, { status, headers }));
    });
    outgoing.once("error", reject);
    outgoing.once("upgrade", (_response, socket) => {
      socket.destroy();
      reject(new CallbackEndpointError("delivery_failed"));
    });
    outgoing.end(init.body);
  });
};

export function decodeWebhookSecret(value: unknown): Buffer {
  if (typeof value !== "string" || !/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/u.test(value)) throw new TypeError("Invalid webhook secret.");
  const encoded = value.slice(6);
  const key = Buffer.from(encoded, "base64");
  const canonical = key.toString("base64");
  if (key.length < 24 || key.length > 64 || (canonical !== encoded && canonical.replace(/=+$/u, "") !== encoded)) {
    throw new TypeError("Invalid webhook secret.");
  }
  return key;
}

async function postSigned(
  url: string, id: string, messageId: string, body: string, keys: readonly Buffer[],
  webhookFetch: McpWebhookFetch, signal: AbortSignal, signedAt = Date.now()
): Promise<Response> {
  if (!/^[\x21-\x7e]+$/u.test(id) || !/^[\x21-\x7e]+$/u.test(messageId)) throw new TypeError("Invalid webhook identifier.");
  signal.throwIfAborted();
  const timestamp = String(Math.floor(signedAt / 1000));
  const signatures = keys.map((key) => `v1,${createHmac("sha256", key).update(`${messageId}.${timestamp}.`).update(body).digest("base64")}`);
  const response = await webhookFetch(url, {
    method: "POST", redirect: "error", signal, body,
    headers: {
      "Content-Type": "application/json",
      "webhook-id": messageId,
      "webhook-timestamp": timestamp,
      "webhook-signature": signatures.join(" "),
      "X-MCP-Subscription-Id": id
    }
  });
  if (response.redirected || (response.status >= 300 && response.status < 400)) {
    await discard(response);
    throw new CallbackEndpointError("delivery_failed");
  }
  return response;
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

async function readChallenge(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) {
    await discard(response);
    throw new CallbackEndpointError(response.ok ? "challenge_failed" : "delivery_failed");
  }
  const reader = response.body.getReader();
  const bytes = Buffer.alloc(MAX_CHALLENGE_BYTES);
  let used = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      if (used + next.value.length > bytes.length) throw new CallbackEndpointError("challenge_failed");
      bytes.set(next.value, used);
      used += next.value.length;
    }
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used)))?.challenge;
    } catch {
      throw new CallbackEndpointError("challenge_failed");
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function callbackSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(WEBHOOK_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function verifyWebhook(
  url: string, id: string, key: Buffer, webhookFetch: McpWebhookFetch, signal?: AbortSignal
): Promise<void> {
  const challenge = randomBytes(32).toString("base64url");
  const deadline = callbackSignal(signal);
  try {
    const response = await postSigned(url, id, `msg_verification_${randomUUID()}`, JSON.stringify({ type: "verification", challenge }), [key], webhookFetch, deadline);
    const echo = await readChallenge(response);
    deadline.throwIfAborted();
    const actual = typeof echo === "string" ? Buffer.from(echo) : Buffer.alloc(0);
    const expected = Buffer.from(challenge);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new CallbackEndpointError("challenge_failed");
  } catch (error) {
    if ((deadline.aborted && (deadline.reason as { name?: string })?.name === "TimeoutError") || (error as { name?: string })?.name === "TimeoutError") {
      throw new CallbackEndpointError("timeout");
    }
    if (error instanceof CallbackEndpointError) throw error;
    throw new CallbackEndpointError("delivery_failed");
  }
}

export interface McpWebhookDeliveryOptions {
  readonly webhookFetch?: McpWebhookFetch;
  readonly signal?: AbortSignal;
  /** Total attempts, including the initial send. Default: 3; range: 1–5. */
  readonly attempts?: number;
}

/** A resolver can recheck subscription lifetime, permissions and signing keys
 * before every attempt. Return undefined to stop; event bytes never change. */
export async function deliverMcpWebhook(
  target: McpWebhookTarget | (() => Promise<McpWebhookTarget | undefined>),
  event: McpWebhookEvent,
  { webhookFetch = nodeWebhookFetch, signal, attempts = 3 }: McpWebhookDeliveryOptions = {}
): Promise<{ accepted: boolean; status: number } | undefined> {
  if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 5) throw new RangeError("Webhook attempts must be between 1 and 5.");
  const { eventId, name, timestamp, data, cursor } = event;
  const body = JSON.stringify({ eventId, name, timestamp, data, cursor });
  if (Buffer.byteLength(body) > MCP_EVENT_MAX_BYTES) throw new RangeError("Event payload exceeds 256 KiB.");
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await delay(1000 * 2 ** (attempt - 1), undefined, { signal });
    signal?.throwIfAborted();
    const destination = typeof target === "function" ? await target() : target;
    if (!destination) return undefined;
    const url = webhookUrl(destination.url);
    const { id, secret, previousSecret } = destination;
    const signedAt = Date.now();
    const keys = [decodeWebhookSecret(secret)];
    if (previousSecret && previousSecret.validUntilMs > signedAt) keys.push(decodeWebhookSecret(previousSecret.secret));
    const deadline = callbackSignal(signal);
    let response: Response;
    try {
      response = await postSigned(url, id, eventId, body, keys, webhookFetch, deadline, signedAt);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof CallbackEndpointError || attempt + 1 === attempts) throw error;
      continue;
    }
    const { ok: accepted, status } = response;
    await discard(response);
    if (accepted || (status !== 408 && status !== 429 && status < 500) || attempt + 1 === attempts) return { accepted, status };
  }
}
