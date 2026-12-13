import { createHmac, randomBytes } from "node:crypto";
import { lookup } from "node:dns";
import { describe, expect, it, vi } from "vitest";
import { createModernDownstreamAdapter } from "@meshrix/protocols/mcp/modern-downstream";
import {
  deliverMcpWebhook, McpEvents, MCP_EVENT_MAX_BYTES, nodeWebhookFetch,
  type McpEventDefinition, type McpEventsProvider, type McpEventSubscription,
  type McpEventSubscriptionStore, type McpWebhookFetch, type McpWebhookRequest
} from "@meshrix/protocols/mcp/modern-downstream/events";
import { context, createTestGateway, modernHttpRequest } from "../support";

vi.mock("node:dns", async (load) => {
  const dns = await load<typeof import("node:dns")>();
  return { ...dns, lookup: vi.fn(dns.lookup) };
});

const definition: McpEventDefinition = {
  name: "comment.created",
  description: "A comment was added to a document.",
  delivery: ["webhook"],
  inputSchema: {
    type: "object", required: ["doc"], additionalProperties: false,
    properties: { doc: { $ref: "#/$defs/key" }, tag: { type: "string" } },
    $defs: { key: { type: "string", minLength: 1 } }
  },
  payloadSchema: {
    type: "object", required: ["text"], additionalProperties: false,
    properties: { text: { type: "string" } }
  }
};
function createWebhookSecret(size: number) {
  const key = randomBytes(size);
  return { key, secret: `whsec_${key.toString("base64")}` };
}

const { key, secret } = createWebhookSecret(24);
const url = "https://receiver.example.com/callback";
const args = { doc: "doc_1", tag: "work" };
const params = { name: definition.name, arguments: args, delivery: { mode: "webhook", url, secret } };
const event = { eventId: "evt_test", name: definition.name, timestamp: "2026-10-01T12:05:00Z", data: { text: "A comment" }, cursor: null };

function ipv4(...octets: [number, number, number, number]): string {
  return octets.join(".");
}

function signature(init: McpWebhookRequest, signingKey: Buffer): string {
  return `v1,${createHmac("sha256", signingKey)
    .update(`${init.headers["webhook-id"]}.${init.headers["webhook-timestamp"]}.${init.body}`).digest("base64")}`;
}

function fixture(overrides: Partial<McpEventsProvider> = {}, webhookFetch?: McpWebhookFetch) {
  const state = new Map<string, McpEventSubscription>();
  const store: McpEventSubscriptionStore = {
    get: (id) => state.get(id),
    update(id, change) {
      const value = change(state.get(id));
      if (value) state.set(id, value);
      else state.delete(id);
    }
  };
  const provider: McpEventsProvider = {
    list: (_context, cursor) => cursor === "page2" ? { events: [] } : { events: [definition], nextCursor: "page2" },
    definition: (_owner, name) => name === definition.name ? definition : undefined,
    authorize: () => true,
    ...overrides
  };
  const fetch = vi.fn<McpWebhookFetch>(webhookFetch ?? (async (_url, init) => {
    const body = JSON.parse(init.body);
    return body.type === "verification" ? Response.json({ challenge: body.challenge }) : new Response(null, { status: 204 });
  }));
  const events = new McpEvents({ provider, store, webhookFetch: fetch });
  const adapter = createModernDownstreamAdapter({ gateway: createTestGateway(), events });
  const rpc = (method: string, payload: Record<string, unknown> = {}, owner = context) =>
    adapter.handle({ ...modernHttpRequest(method, 1, payload), context: owner });
  return { adapter, events, fetch, rpc, state, provider, store };
}

describe("OpenAI MCP Events", () => {
  it("advertises on modern discovery, paginates the authenticated catalog, and is opt-in", async () => {
    const { adapter, rpc } = fixture();
    const discover = modernHttpRequest("server/discover", 1);
    const discovery = await adapter.handle(discover);
    expect(discovery.body).toMatchObject({
      result: { resultType: "complete", supportedVersions: ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"], capabilities: { events: {} } }
    });
    expect((await adapter.handle(modernHttpRequest("events/list", 2))).status).toBe(401);
    expect((await rpc("events/list")).body).toMatchObject({ result: { resultType: "complete", events: [definition], nextCursor: "page2" } });
    expect((await rpc("events/list", { cursor: "page2" })).body).toMatchObject({ result: { events: [] } });
    expect((await rpc("events/list", { cursor: 1 })).body).toMatchObject({ error: { code: -32602 } });
    const disabled = createModernDownstreamAdapter({ gateway: createTestGateway() });
    expect((await disabled.handle(discover)).body).not.toHaveProperty("result.capabilities.events");
    expect((await disabled.handle({ ...modernHttpRequest("events/list", 3), context })).body).toMatchObject({ error: { code: -32601 } });
  });

  it.each(["2025-03-26", "2025-06-18"])("serves untagged Events results through a %s session", async (version) => {
    const { adapter } = fixture();
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    const initialize = await adapter.handle({
      method: "POST", headers, context,
      body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "test", version: "1" } } }
    });
    expect(initialize.body).toMatchObject({ result: { protocolVersion: version, capabilities: { events: {} } } });
    const session = { ...headers, "mcp-session-id": initialize.headers["Mcp-Session-Id"], "mcp-protocol-version": version };
    const call = (method: string, id?: number, payload?: unknown) => adapter.handle({
      method: "POST", headers: session, context, body: { jsonrpc: "2.0", method, ...(id === undefined ? {} : { id }), ...(payload === undefined ? {} : { params: payload }) }
    });
    try {
      expect((await call("notifications/initialized")).status).toBe(202);
      expect((await call("events/list", 2)).body).toEqual({ jsonrpc: "2.0", id: 2, result: { events: [definition], nextCursor: "page2" } });
      expect((await call("events/subscribe", 3, params)).body).toMatchObject({ result: { id: expect.any(String), cursor: null, truncated: false } });
      expect((await call("events/unsubscribe", 4, params)).body).toEqual({ jsonrpc: "2.0", id: 4, result: {} });
    } finally {
      adapter.close();
    }
  });

  it("verifies before activation, deduplicates canonical arguments, and supports restart and rotation", async () => {
    let authorized = true;
    const { rpc, fetch, state, provider, store } = fixture({ authorize: () => authorized });
    const before = Date.now();
    const result = await rpc("events/subscribe", { ...params, cursor: null, ttlMs: 120_000 });
    const first = (result.body as any).result;
    expect(first).toMatchObject({ id: expect.stringMatching(/^sub_/), cursor: null, truncated: false });
    expect(Date.parse(first.refreshBefore)).toBeGreaterThanOrEqual(before + 120_000);
    expect(Date.parse(first.refreshBefore)).toBeLessThanOrEqual(Date.now() + 120_000);
    const [target, verify] = fetch.mock.calls[0];
    expect(target).toBe(url);
    expect(verify).toMatchObject({ method: "POST", redirect: "error", headers: {
      "Content-Type": "application/json",
      "webhook-id": expect.stringMatching(/^msg_verification_/),
      "webhook-signature": signature(verify, key),
      "X-MCP-Subscription-Id": first.id
    } });
    expect(JSON.parse(verify.body)).toEqual({ type: "verification", challenge: expect.any(String) });
    const { key: replacement, secret: rotatedSecret } = createWebhookSecret(32);
    const refresh = await rpc("events/subscribe", {
      ...params, arguments: { tag: "work", doc: "doc_1" }, delivery: { ...params.delivery, secret: rotatedSecret }
    });
    expect(refresh.body).toMatchObject({ result: { id: first.id } });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(state.size).toBe(1);
    const restarted = new McpEvents({ provider, store, webhookFetch: fetch });
    await expect(restarted.deliver(first.id, event)).resolves.toEqual({ accepted: true, status: 204 });
    const delivery = fetch.mock.calls[1][1];
    expect(delivery.headers["webhook-signature"]).toBe(`${signature(delivery, replacement)} ${signature(delivery, key)}`);
    expect(JSON.parse(delivery.body)).toEqual(event);
    const original = state.get(first.id)!;
    state.set(first.id, { ...original, previousSecret: { secret, validUntilMs: before } });
    await restarted.deliver(first.id, event);
    const afterRotation = fetch.mock.calls[2][1];
    expect(afterRotation.headers["webhook-signature"]).toBe(signature(afterRotation, replacement));
    authorized = false;
    await expect(restarted.deliver(first.id, event)).resolves.toBeUndefined();
    authorized = true;
    state.set(first.id, { ...original, expiresAtMs: before });
    await expect(restarted.deliver(first.id, event)).resolves.toBeUndefined();
    await rpc("events/unsubscribe", params, { ...context, tenant: "other" });
    await rpc("events/unsubscribe", params, { ...context, principal: "other" });
    expect(state.size).toBe(1);
    await rpc("events/unsubscribe", params);
    await rpc("events/unsubscribe", params);
    await expect(restarted.deliver(first.id, event)).resolves.toBeUndefined();
    expect(state.size).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("applies provider authorization, non-expiring policy and replay checkpoints", async () => {
    const { rpc, fetch } = fixture({
      authorize: ({ arguments: filter }) => filter.doc !== "hidden",
      allowNonExpiring: ({ arguments: filter }) => filter.tag === "permanent",
      checkpoint: (_filter, cursor) => ({ cursor: "start", truncated: cursor === "expired" })
    });
    expect((await rpc("events/subscribe", { ...params, arguments: { doc: "hidden" } })).body).toMatchObject({ error: { code: -32003 } });
    expect(fetch).not.toHaveBeenCalled();
    expect((await rpc("events/subscribe", { ...params, ttlMs: null, cursor: "expired" })).body).toMatchObject({
      result: { refreshBefore: expect.any(String), cursor: "start", truncated: true }
    });
    expect((await rpc("events/subscribe", { ...params, arguments: { ...args, tag: "permanent" }, ttlMs: null })).body).toMatchObject({
      result: { refreshBefore: null, cursor: "start", truncated: false }
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed requests before touching callback transport", async () => {
    const { rpc, fetch, state } = fixture();
    for (const invalid of [
      { name: "unpublished" }, { arguments: { doc: 1 } }, { arguments: { doc: "valid", extra: true } },
      { delivery: { ...params.delivery, secret: key.toString("base64") } },
      { delivery: { ...params.delivery, secret: secret.slice(0, "whsec_".length + 3) } },
      { delivery: { ...params.delivery, secret: secret + "=" } },
      { delivery: { ...params.delivery, mode: "stream" } }, { ttlMs: -1 }, { cursor: {} }
    ]) {
      expect((await rpc("events/subscribe", { ...params, ...invalid })).body).toMatchObject({ error: { code: -32602 } });
    }
    const restrictedHosts = [
      "localhost.", ipv4(127, 0, 0, 1), ipv4(10, 1, 2, 3), ipv4(100, 64, 0, 1), ipv4(169, 254, 0, 1),
      ipv4(192, 0, 2, 1), ipv4(192, 88, 99, 1), "[::ffff:7f00:1]", "[2001:db8::1]", "[fc00::1]"
    ];
    for (const invalidUrl of [
      "http://receiver.example.com", "//receiver.example.com", "https://@receiver.example.com", `${url}#`,
      ...restrictedHosts.map((host) => `https://${host}/`)
    ]) {
      expect((await rpc("events/subscribe", { ...params, delivery: { ...params.delivery, url: invalidUrl } })).body)
        .toMatchObject({ error: { code: -32015, data: { reason: "invalid_url" } } });
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(state.size).toBe(0);
  });

  it.each([
    ["challenge_failed", async () => Response.json({ challenge: "wrong" })],
    ["challenge_failed", async () => Response.json({ challenge: "x".repeat(4096) })],
    ["timeout", async () => { throw new DOMException("Deadline exceeded", "TimeoutError"); }],
    ["delivery_failed", async () => new Response(null, { status: 503 })],
    ["delivery_failed", async () => Response.redirect("https://other.example.com")]
  ] as const)("returns %s without activating or caching a failed verification", async (reason, respond) => {
    const { rpc, state, fetch } = fixture({}, respond);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await rpc("events/subscribe", params)).body).toMatchObject({ error: { code: -32015, message: "CallbackEndpointError", data: { reason } } });
    }
    expect(state.size).toBe(0);
    expect(fetch.mock.calls[0][1].headers["webhook-id"]).not.toBe(fetch.mock.calls[1][1].headers["webhook-id"]);
    expect(fetch.mock.calls[0][1].body).not.toBe(fetch.mock.calls[1][1].body);
  });
});

describe("Standard Webhooks delivery", () => {
  const target = { id: "sub_test", url, secret };

  it("retries transient failures with the original body and ID and a fresh signing timestamp", async () => {
    const webhookFetch = vi.fn<McpWebhookFetch>().mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(deliverMcpWebhook(target, event, { webhookFetch })).resolves.toEqual({ accepted: true, status: 204 });
    expect(webhookFetch).toHaveBeenCalledTimes(2);
    const [first, second] = webhookFetch.mock.calls.map(([, init]) => init);
    expect(first.body).toBe(second.body);
    expect(second.headers["webhook-id"]).toBe(event.eventId);
    expect(Number(second.headers["webhook-timestamp"])).toBeGreaterThan(Number(first.headers["webhook-timestamp"]));
    expect(first.headers["webhook-signature"]).toBe(signature(first, key));
    expect(second.headers["webhook-signature"]).toBe(signature(second, key));
  });

  it.each([410, 413])("does not retry %s", async (status) => {
    const webhookFetch = vi.fn<McpWebhookFetch>(async () => new Response(null, { status }));
    await expect(deliverMcpWebhook(target, event, { webhookFetch })).resolves.toEqual({ accepted: false, status });
    expect(webhookFetch).toHaveBeenCalledTimes(1);
  });

  it("checks the UTF-8 byte limit before transport and rejects reserved literal destinations", async () => {
    const webhookFetch = vi.fn<McpWebhookFetch>();
    await expect(deliverMcpWebhook(target, { ...event, data: { text: "é".repeat(MCP_EVENT_MAX_BYTES / 2) } }, { webhookFetch })).rejects.toThrow("exceeds 256 KiB");
    expect(webhookFetch).not.toHaveBeenCalled();
    await expect(nodeWebhookFetch("https://198.18.0.1", {
      body: "", headers: {}, method: "POST", redirect: "error", signal: new AbortController().signal
    })).rejects.toMatchObject({ reason: "invalid_url" });
  });

  it("rejects mixed public and restricted DNS answers at connection time", async () => {
    vi.mocked(lookup).mockImplementationOnce(((_host, _options, report) => {
      const done = report as (error: null, addresses: { address: string; family: number }[]) => void;
      done(null, [{ address: ipv4(8, 8, 8, 8), family: 4 }, { address: "::1", family: 6 }]);
    }) as typeof lookup);
    await expect(nodeWebhookFetch(url, {
      body: "", headers: {}, method: "POST", redirect: "error", signal: AbortSignal.timeout(1000)
    })).rejects.toMatchObject({ reason: "invalid_url" });
    expect(lookup).toHaveBeenCalledWith("receiver.example.com", { all: true }, expect.any(Function));
  });
});
