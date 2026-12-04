# Protocol Packages

`@meshrix/protocols` owns transport boundaries, protocol negotiation, normalization,
notifications, and protocol-local ports.

## Protocol Families

- `http/` — HTTP and console transport controllers and response normalization.
- `mcp/` — Downstream MCP adapter, discovery, installer, and upstream MCP client helpers.
- `pubsub/` — Runtime notification topics.
- `agent-sync/` and `downstream-client-aspect/` — Client/agent sync and shared aspect helpers.

Product-specific protocol implementations are delivered by verified plugin packages and are not
compiled or exported by `@meshrix/protocols`.

## Boundaries

Domain capabilities live in `packages/agents` and `packages/capabilities`. Protocol adapters
reach them only through registered operations or explicit facades bound by
`packages/server-runtime` composition.

Approved protocol ports include MCP notification-bus configuration, SSE registration, and the
injected Operation Permission provider methods `authorizeRequest` and `listVisibleTools`.
Adapters must not import server-runtime state, agents internals, or capabilities internals.

Unauthorized MCP operations stay hidden or denied through Operation Permission and tag-policy
evaluation on those ports.

## MCP Events

Construct `McpEvents` from `@meshrix/protocols/mcp/modern-downstream/events`
with an event provider and a durable `McpEventSubscriptionStore`, and pass
it as `events` to `createModernDownstreamAdapter`. This opts the same
authenticated MCP endpoint into webhook Events on MCP 2.0 and initialized
Streamable HTTP. Without an Events handler the adapter does not advertise Events.

The provider owns visibility, filter authorization, and matching incoming
application events to subscriptions. For a matched event, call
`events.deliver(subscriptionId, event)`; the handler rechecks expiration and
current authorization before each attempt. Replayable sources own their
durable cursors and acknowledgements and supply a replay checkpoint;
non-replayable sources omit that hook and use `cursor: null`.

The store must atomically update subscriptions, survive restarts, and protect
callback URLs and signing keys at rest. Expiring subscriptions default to one
day, with a one-minute minimum and a seven-day ceiling. Non-expiring grants
require provider opt-in. Refreshes rotate keys with a five-minute overlap.
The default Node webhook transport connects only to validated public addresses
over HTTPS, preserves TLS hostname verification, and never follows redirects.
If injecting a transport, it must enforce the same rules and honor cancellation.

## Verification

```bash
npm run server:verify:protocol-boundary
npm run vitest -- tests/vitest/server/plugin-mcp-outlet-visibility.test.ts
```
