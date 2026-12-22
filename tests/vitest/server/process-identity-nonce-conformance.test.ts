import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { createMemoryCapabilityBindingGuard } from "../../../packages/foundation/src/security/authorization/capability-binding-guard.ts";
import { createMemoryOpaqueCapabilityKeyProvider } from "../../../packages/foundation/src/security/authorization/opaque-capability-key.ts";
import {
  createProcessIdentityRequestHeaders,
  createProcessIdentityService,
  generateProcessIdentityClientKeyPair
} from "../../../packages/foundation/src/security/process-identity/index.ts";
const canned1 = "claim-token";
const canned2 = "capacity-fingerprint";
const canned3 = "capacity-app";




function request(headers: Record<string, any> = {}) : any {
  return {
    headers: { host: "127.0.0.1:0", ...headers },
    socket: { remoteAddress: "127.0.0.1" }
  };
}

describe("process identity nonce capacity", () : any => {
  it.each(["claimTokenFile", "claimRef"])("uses only the selected %s for one bootstrap claim", async (source) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "meshrix-claim-source-"));
    const file = path.join(dataDir, "claim");
    const options = {
      dataDir,
      capabilityKeyProvider: createMemoryOpaqueCapabilityKeyProvider(),
      capabilityBindingGuard: createMemoryCapabilityBindingGuard(),
      ...(source === "claimRef" ? { claimRef: { kind: "file" as const, path: file } } : { claimTokenFile: file })
    };
    const service = createProcessIdentityService(options);
    try {
      expect(() => createProcessIdentityService({ ...options, claimToken: canned1 })).toThrow(/only one/);
      const input = {
        claimToken: canned1,
        clientId: "claim-client",
        installationId: "claim-installation",
        clientFingerprint: {
          fingerprintId: canned2, machineInstanceId: "claim-machine",
          appInstanceId: canned3, runtimeInstanceId: "claim-runtime"
        },
        processPublicKeyPem: generateProcessIdentityClientKeyPair().publicKeyPem,
        defaultIdentityHash: "sha256:claim-default"
      };
      const claim = () => service.bootstrapClaim({ request: request(), input });
      await expect(claim()).resolves.toMatchObject({ reasonCode: "bootstrap_claim_token_unconfigured" });
      await fs.writeFile(file, " ", { mode: 0o600 });
      await expect(claim()).resolves.toMatchObject({ reasonCode: "bootstrap_claim_token_unconfigured" });
      await fs.writeFile(file, `${canned1}\n`);
      await expect(claim()).resolves.toMatchObject({ ok: true });
      await expect(claim()).resolves.toMatchObject({ reasonCode: "bootstrap_claim_already_consumed" });
    } finally {
      await service.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("never evicts an unexpired nonce to admit a new signed request", async () : Promise<any> => {
    const dataDir: any = await fs.mkdtemp(path.join(os.tmpdir(), "meshrix-nonce-capacity-"));
    const capabilityKeyProvider: any = createMemoryOpaqueCapabilityKeyProvider();
    const capabilityBindingGuard: any = createMemoryCapabilityBindingGuard();
    const serviceOptions: Record<string, any> = {
      dataDir,
      claimToken: canned1,
      capabilityKeyProvider,
      capabilityBindingGuard,
      maxNonceCache: 3,
      nonceTtlMs: 60_000
    };
    try {
      const service: any = createProcessIdentityService(serviceOptions);
      const keyPair: any = generateProcessIdentityClientKeyPair();
      const claimed: any = await service.bootstrapClaim({
        request: request(),
        input: {
          claimToken: canned1,
          clientId: "capacity-client",
          installationId: "capacity-installation",
          clientFingerprint: {
            fingerprintId: canned2,
            machineInstanceId: "capacity-machine",
            appInstanceId: canned3,
            runtimeInstanceId: "capacity-runtime"
          },
          processPublicKeyPem: keyPair.publicKeyPem,
          defaultIdentityHash: "sha256:capacity-default"
        }
      });
      expect(claimed.ok).toBe(true);

      const url: any = new URL("/mcp", "http://127.0.0.1");
      const body: any = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const operation: Record<string, any> = {
        id: "mcp.request",
        processIdentity: { required: true, authorizes: true, requireBinding: true }
      };
      const verifyNonce: any = (nonce?: any, targetService: any = service) : any => targetService.verifySignedRequest({
        request: request(createProcessIdentityRequestHeaders({
          privateKeyPem: keyPair.privateKeyPem,
          method: "POST",
          url,
          body,
          clientIdentityPackage: claimed.clientIdentityPackage,
          nonce
        })),
        requestBody: Buffer.from(body),
        url,
        method: "POST",
        operation
      });

      for (const nonce of ["nonce-1", "nonce-2", "nonce-3"]) {
        await expect(verifyNonce(nonce)).resolves.toMatchObject({ ok: true });
      }
      await expect(verifyNonce("nonce-4")).resolves.toMatchObject({
        ok: false,
        status: 503,
        reasonCode: "process_identity_nonce_capacity_exhausted"
      });
      await expect(verifyNonce("nonce-1")).resolves.toMatchObject({
        ok: false,
        reasonCode: "process_identity_nonce_replay"
      });

      const reloaded: any = createProcessIdentityService(serviceOptions);
      await expect(verifyNonce("nonce-1", reloaded)).resolves.toMatchObject({
        ok: false,
        reasonCode: "process_identity_nonce_replay"
      });
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
