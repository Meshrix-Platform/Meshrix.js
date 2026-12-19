# Contracts Package

The contracts package defines Meshrix.js's shared operation, event, receipt, module, protocol, and schema contracts.

## Boundaries

- Contracts describe stable data shapes and identifiers; they do not execute capability logic.
- Runtime behavior belongs to the package that owns the corresponding domain.
- Breaking contract changes must update generated artifacts, protocol projections, and acceptance evidence together.
- Post-quantum `ML-DSA-87` WebAssembly signature verification and RFC 8785 JCS extensible multi-signature envelopes live under `@meshrix/contracts/crypto`, and signed multi-stage endpoint execution policy, dispatch, checkpoint/reconcile, and bounded `<= 128 KiB` text-patch contracts live under `@meshrix/contracts/endpoint-policy`.

## Verification

```bash
npm test -- --suite domains.manifest
npm run verify:registry
```
