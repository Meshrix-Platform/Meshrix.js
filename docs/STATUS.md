# Meshrix.js Status

Status distinguishes source implementation, deterministic engineering checks
and published artifacts. Each result applies to the source and configuration
it exercised.

## Current product state

| Dimension | Current status |
| --- | --- |
| **Published products** | `meshrix.js@0.3.0` and `@meshrix/gateway@0.3.0` are the published npm products (`@meshrix/gateway` is superseded by `@meshrix/kernel` at the next release). GitHub release `v0.3.0` is available. See [release history](releases/README.md). |
| **Prepared source** | The source version is recorded in [package.json](../package.json); that value does not establish publication. The source also carries the independent `@meshrix/lite` CLI package (`meshrix-lite` binary) pending its first publication. Publication evidence comes from the npm registries and GitHub Releases. |
| **Managed endpoints** | Organization-registered devices receive governed capability distribution through the managed-endpoint contracts and server-runtime dispatch across macOS, Windows, and Linux. Standard MCP discovery, invocation, authorization and revocation apply to every published capability; endpoint registration, authorization receipts, isolated scratch execution, result settlement, publication leases and revocation are server-side governance duties. |
| **Antigravity** | The Agent adapter follows the public Antigravity ACP descriptor and explicit behavior profiles. Local subprocess fixtures exercise configuration, permissions, reservation and enrollment-to-execution behavior; they do not establish acceptance against the real Agent. Unsupported selectors remain rejected according to the selected lane and maintained card. |
| **Self-hosted runtime** | The Node.js server and optional container paths provide the framework runtime. Public contracts also cover MCP 2.0/OpenAI MCP Events delivery and Dual-Channel Presence Confirmation integration boundaries; they do not by themselves establish deployment of a hosted service. |
| **Privacy and recording** | Self-hosted recording explicitly trusts the organization's administrator and local storage permissions; recording content does not have an independent encryption-key boundary. Policy redaction, retention and failure behavior are covered by deterministic tests. |
| **Engineering evidence** | Scoped tests and Node typechecks cover the current migration. Release packaging and clean-consumer checks apply to their exact artifacts; earlier acceptance does not establish later-source readiness. |


## MCP Events and presence confirmation

The next-release source includes protocol support for MCP 2.0/OpenAI MCP Events:
OAuth 2.1 resource binding, subscription-driven Standard Webhooks delivery and
event-driven agent wakeups without idle polling. The public
`@meshrix/contracts/presence-confirmation` contract is protocol-neutral and
defines bounded confirmation requests, canonical signature bytes and P-256
receipt verification. Implementations may race a local biometric confirmation
against a hardware-signed mobile approval and cancel the losing lane; Meshrix.js
does not custody mobile keys or require endpoints to hold long-lived write
credentials for that decision channel.

## Publication and support boundary

The published `0.3.0` products cover the single-node Core platform with Web
Console, standard MCP access, governed upstream services and the independently
embeddable gateway within their documented artifact and environment support.
Project-owned source is Apache-2.0; independent dependency and asset licenses
remain applicable.

The tag-driven release workflow builds, checks, packs and smoke-installs the
npm products before publication and GitHub Release creation. Preparing version
metadata does not publish another release.

## Verification scope

Managed endpoints are registered by the organization, publish capabilities,
execute admitted operations and return settled results through the server-side
governance path. Tenant isolation, TLS, authentication, authorization and
revocation remain enforced on every operation.

Real Agent conversations, provider behavior, visual acceptance, power-loss
behavior, comparative performance and deployment require their own evidence.
They are not established by source review, synthetic fixtures or a local
build. The product-level functional gate remains `npm run verify:acceptance`.
