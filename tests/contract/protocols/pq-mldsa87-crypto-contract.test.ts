import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as esbuild from "esbuild";
import { describe, expect, it } from "vitest";

import {
  ACTIVE_CRYPTO_SUITES,
  HYBRID_CRYPTO_SUITE_MLDSA87_ED25519_V1,
  HYBRID_CRYPTO_SUITE_MLDSA87_P384_V1,
  ML_DSA_87_PUBLIC_KEY_BASE64_CHARS,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SIGNATURE_BASE64_CHARS,
  ML_DSA_87_SIGNATURE_BYTES,
  PQ_CRYPTO_SUITE_MLDSA87_V1,
  RESERVED_CRYPTO_SUITES,
  SIGNATURE_ALG_ML_DSA_87,
  constantTimeBytesEqual,
  decodeStrictStandardBase64,
  encodeEnvelopeSigningInput,
  encodeMlDsa87PublicKeyToSpki,
  encodeMlDsa87SeedToPkcs8,
  encodeStandardBase64,
  extractEnvelopeCore,
  extractRawMlDsa87PublicKeyFromSpki,
  jcsCanonicalize,
  parseStrictEnvelopeJson,
  verifyEnvelope,
  verifyEnvelopeSync,
  verifyMlDsa87
} from "@meshrix/contracts/crypto";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const wasmPath = path.join(repoRoot, "packages/contracts/src/crypto/mldsa87_verifier.wasm");
const goldenVectorsPath = path.join(
  repoRoot,
  "packages/contracts/src/fixtures/pq-mldsa87-envelope-vectors.json"
);

function sha256Hex(input: Uint8Array | string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function makeNodeMlDsa87KeypairFromSeed(seed: Uint8Array) {
  const pkcs8 = encodeMlDsa87SeedToPkcs8(seed);
  const privateKey = crypto.createPrivateKey({
    key: Buffer.from(pkcs8),
    format: "der",
    type: "pkcs8"
  });
  const publicKey = crypto.createPublicKey(privateKey);
  const spki = new Uint8Array(publicKey.export({ format: "der", type: "spki" }));
  const rawPublicKey = extractRawMlDsa87PublicKeyFromSpki(spki);
  return {
    privateKey,
    publicKey,
    rawPublicKey,
    publicKeyBase64: encodeStandardBase64(rawPublicKey)
  };
}

function signEnvelopeWithNodeCrypto(
  domain: string,
  core: Record<string, unknown>,
  signer: { privateKey: crypto.KeyObject; publicKeyBase64: string; keyId: string }
) {
  const { signingInput } = encodeEnvelopeSigningInput(domain, core, { stripSignatures: false });
  const sigBytes = new Uint8Array(crypto.sign(null, signingInput, signer.privateKey));
  return {
    ...core,
    signatures: [
      {
        alg: SIGNATURE_ALG_ML_DSA_87,
        keyId: signer.keyId,
        pubkey: signer.publicKeyBase64,
        sig: encodeStandardBase64(sigBytes)
      }
    ]
  };
}

function findNodeMajorOnPath(majorPrefix: string): string | null {
  for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, process.platform === "win32" ? "node.exe" : "node");
    if (!existsSync(candidate)) continue;
    const probe = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (probe.status === 0 && String(probe.stdout || "").trim().startsWith(`v${majorPrefix}.`)) {
      return candidate;
    }
  }
  return null;
}

async function allocateEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("failed_to_allocate_ephemeral_port")));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe("post-quantum ML-DSA-87 Wasm verifier and multi-signature envelope contract", () => {
  it("ships a compact, zero-import, host-sanitized safe-Rust WebAssembly verifier artifact", () => {
    const wasmBytes = new Uint8Array(readFileSync(wasmPath));
    expect(wasmBytes.byteLength).toBeGreaterThan(8_192);
    expect(wasmBytes.byteLength).toBeLessThan(131_072);

    const mod = new WebAssembly.Module(wasmBytes);
    expect(WebAssembly.Module.imports(mod)).toEqual([]);
    expect(
      WebAssembly.Module.exports(mod)
        .map((entry) => entry.name)
        .sort()
    ).toEqual([
      "memory",
      "mldsa87_prepare_message",
      "mldsa87_pubkey_ptr",
      "mldsa87_signature_ptr",
      "mldsa87_verify"
    ]);

    const latin1 = Buffer.from(wasmBytes).toString("latin1");
    expect(latin1.includes(os.homedir())).toBe(false);
    const homeParent = path.dirname(os.homedir());
    if (homeParent.length >= 4) {
      expect(latin1.includes(`${homeParent}/`)).toBe(false);
    }

    expect(ACTIVE_CRYPTO_SUITES).toEqual(["pq-mldsa87-v1"]);
    expect(RESERVED_CRYPTO_SUITES).toEqual([
      HYBRID_CRYPTO_SUITE_MLDSA87_ED25519_V1,
      HYBRID_CRYPTO_SUITE_MLDSA87_P384_V1
    ]);
  });

  it("verifies deterministic cross-language golden ML-DSA-87 + RFC 8785 JCS test vectors", async () => {
    const fixture = JSON.parse(readFileSync(goldenVectorsPath, "utf8"));
    expect(fixture.schemaVersion).toBe("meshrix.crypto.pq-mldsa87-vectors/1");
    expect(fixture.vectors.length).toBeGreaterThanOrEqual(2);

    for (const vector of fixture.vectors) {
      const domain = `${vector.domainPrefix}\0`;
      const pubBytes = decodeStrictStandardBase64(
        vector.publicKeyBase64,
        ML_DSA_87_PUBLIC_KEY_BYTES
      );
      const sigBytes = decodeStrictStandardBase64(
        vector.signatureBase64,
        ML_DSA_87_SIGNATURE_BYTES
      );
      expect(pubBytes).not.toBeNull();
      expect(sigBytes).not.toBeNull();
      expect(vector.publicKeyBase64.length).toBe(ML_DSA_87_PUBLIC_KEY_BASE64_CHARS);
      expect(vector.signatureBase64.length).toBe(ML_DSA_87_SIGNATURE_BASE64_CHARS);
      expect(vector.signatureBase64.endsWith("==")).toBe(true);
      expect(sha256Hex(pubBytes!)).toBe(vector.publicKeySha256);
      expect(sha256Hex(sigBytes!)).toBe(vector.signatureSha256);

      const { canonicalCoreJson, signingInput } = encodeEnvelopeSigningInput(
        domain,
        vector.envelope
      );
      expect(canonicalCoreJson).toBe(vector.expectedJcs);
      expect(sha256Hex(canonicalCoreJson)).toBe(vector.expectedJcsSha256);
      expect(sha256Hex(signingInput)).toBe(vector.signingInputSha256);

      expect(verifyMlDsa87(pubBytes!, signingInput, sigBytes!)).toBe(true);

      const syncRes = verifyEnvelopeSync(vector.envelope, {
        domain,
        requireAllEntriesPinned: true,
        resolvePinnedKey: ({ alg, keyId }) =>
          alg === SIGNATURE_ALG_ML_DSA_87 && keyId === vector.keyId ? pubBytes : null
      });
      expect(syncRes.ok).toBe(true);

      const asyncRes = await verifyEnvelope(vector.envelope, {
        domain,
        requireAllEntriesPinned: true,
        resolvePinnedKey: async ({ alg, keyId }) =>
          alg === SIGNATURE_ALG_ML_DSA_87 && keyId === vector.keyId
            ? vector.publicKeyBase64
            : null
      });
      expect(asyncRes.ok).toBe(true);

      // Cross-verify against host OpenSSL node:crypto ML-DSA-87
      const spkiPub = crypto.createPublicKey({
        key: Buffer.from(encodeMlDsa87PublicKeyToSpki(pubBytes!)),
        format: "der",
        type: "spki"
      });
      expect(crypto.verify(null, signingInput, spkiPub, sigBytes!)).toBe(true);
    }

    // Cross-language fixed 0x42^32 seed public-key derivation fingerprint parity
    const seed42 = new Uint8Array(32).fill(0x42);
    const derived42 = makeNodeMlDsa87KeypairFromSeed(seed42);
    expect(sha256Hex(derived42.rawPublicKey)).toBe(
      "45a9a541defc3959ee916f5fa0a692dd5fb2141256e8ae59d700cf1fea16aafa"
    );
  });

  it("verifies bidirectional Node 24/26 node:crypto and safe-Rust Wasm parity", () => {
    const seed = new Uint8Array(crypto.createHash("sha256").update("parity-test-seed-01").digest());
    const kp = makeNodeMlDsa87KeypairFromSeed(seed);
    const domain = "meshrix.policy.v2\0";
    const core = {
      v: 2,
      cryptoSuite: PQ_CRYPTO_SUITE_MLDSA87_V1,
      policyId: "pol_node_wasm_parity_01",
      issuedAt: 1797746400000
    };
    const envelope = signEnvelopeWithNodeCrypto(domain, core, {
      ...kp,
      keyId: "k_node_parity_key_01"
    });
    const verified = verifyEnvelopeSync(envelope, {
      domain,
      resolvePinnedKey: ({ keyId }) => (keyId === "k_node_parity_key_01" ? kp.rawPublicKey : null)
    });
    expect(verified.ok).toBe(true);

    // If a Node 26 binary is available on PATH while running under Node 22/24, execute parity under Node 26 too.
    const node26 = findNodeMajorOnPath("26");
    if (node26) {
      const check = spawnSync(
        node26,
        [
          "--input-type=module",
          "--conditions=source",
          "-e",
          `
          import crypto from "node:crypto";
          import {
            PQ_CRYPTO_SUITE_MLDSA87_V1,
            encodeEnvelopeSigningInput,
            encodeStandardBase64,
            extractRawMlDsa87PublicKeyFromSpki,
            verifyEnvelopeSync
          } from "./packages/contracts/src/crypto/index.ts";
          const { publicKey, privateKey } = crypto.generateKeyPairSync("ml-dsa-87");
          const rawPub = extractRawMlDsa87PublicKeyFromSpki(
            new Uint8Array(publicKey.export({ format: "der", type: "spki" }))
          );
          const domain = "meshrix.policy.v2\\0";
          const core = { v: 2, cryptoSuite: PQ_CRYPTO_SUITE_MLDSA87_V1, seq: 99 };
          const { signingInput } = encodeEnvelopeSigningInput(domain, core, { stripSignatures: false });
          const sig = new Uint8Array(crypto.sign(null, signingInput, privateKey));
          const env = {
            ...core,
            signatures: [{
              alg: "ml-dsa-87",
              keyId: "k_node26_ephemeral_01",
              pubkey: encodeStandardBase64(rawPub),
              sig: encodeStandardBase64(sig)
            }]
          };
          const out = verifyEnvelopeSync(env, {
            domain,
            resolvePinnedKey: ({ keyId }) => keyId === "k_node26_ephemeral_01" ? rawPub : null
          });
          if (!out.ok) process.exit(1);
          `
        ],
        { cwd: repoRoot, encoding: "utf8" }
      );
      expect(check.status).toBe(0);
    }
  });

  it("executes @meshrix/contracts/crypto (workerd condition) and @meshrix/contracts/endpoint-policy inside real workerd V8 Wasm", async () => {
    const workerdBinary = path.join(
      repoRoot,
      "node_modules/workerd/bin",
      process.platform === "win32" ? "workerd.exe" : "workerd"
    );
    if (!existsSync(workerdBinary)) {
      return;
    }

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "meshrix-contracts-workerd-"));
    try {
      await esbuild.build({
        stdin: {
          contents: `
            import { verifySignedEndpointExecutionPolicy, assertMailboxTextPatch } from "@meshrix/contracts/endpoint-policy";
            export default {
              async fetch(request) {
                const body = await request.json();
                const validRes = await verifySignedEndpointExecutionPolicy(body.policyEnvelope, {
                  verifyAtMs: body.verifyAtMs,
                  resolvePinnedKey: async ({ keyId }) => keyId === body.keyId ? body.pubkey : null
                });
                const tamperedEnvelope = {
                  ...body.policyEnvelope,
                  pipelineId: "pipe_tampered_999"
                };
                const tamperedRes = await verifySignedEndpointExecutionPolicy(tamperedEnvelope, {
                  verifyAtMs: body.verifyAtMs,
                  resolvePinnedKey: async ({ keyId }) => keyId === body.keyId ? body.pubkey : null
                });
                const patchCheck = assertMailboxTextPatch(body.patchPayload);
                return Response.json({
                  validOk: validRes.ok,
                  tamperedOk: tamperedRes.ok,
                  tamperedCode: tamperedRes.ok ? null : tamperedRes.code,
                  patchPaths: patchCheck.touchedPaths
                });
              }
            };
          `,
          resolveDir: repoRoot,
          loader: "ts"
        },
        bundle: true,
        format: "esm",
        conditions: ["workerd", "worker"],
        alias: {
          "@meshrix/contracts/crypto": path.join(
            repoRoot,
            "packages/contracts/src/crypto/index.workerd.ts"
          ),
          "@meshrix/contracts/endpoint-policy": path.join(
            repoRoot,
            "packages/contracts/src/endpoint-policy.ts"
          )
        },
        external: ["./mldsa87_verifier.wasm", "node:zlib"],
        outfile: path.join(tmpDir, "worker.mjs")
      });

      copyFileSync(wasmPath, path.join(tmpDir, "mldsa87_verifier.wasm"));
      const port = await allocateEphemeralPort();
      const capnpPath = path.join(tmpDir, "workerd.capnp");
      writeFileSync(
        capnpPath,
        [
          'using Workerd = import "/workerd/workerd.capnp";',
          "const config :Workerd.Config = (",
          '  services = [ (name = "main", worker = .mainWorker) ],',
          `  sockets = [ ( name = "http", address = "127.0.0.1:${port}", http = (), service = "main" ) ]`,
          ");",
          "const mainWorker :Workerd.Worker = (",
          "  modules = [",
          '    (name = "worker.mjs", esModule = embed "worker.mjs"),',
          '    (name = "mldsa87_verifier.wasm", wasm = embed "mldsa87_verifier.wasm")',
          "  ],",
          '  compatibilityDate = "2026-07-30",',
          '  compatibilityFlags = ["nodejs_compat"]',
          ");",
          ""
        ].join("\n"),
        "utf8"
      );

      const child = spawn(workerdBinary, ["serve", capnpPath], {
        stdio: ["ignore", "pipe", "pipe"]
      });
      try {
        // Wait until the ephemeral localhost socket accepts connections.
        let ready = false;
        for (let attempt = 0; attempt < 30; attempt += 1) {
          try {
            const probe = await fetch(`http://127.0.0.1:${port}/`, {
              method: "POST",
              body: "{}"
            });
            if (probe.status > 0) {
              ready = true;
              break;
            }
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        }
        expect(ready).toBe(true);

        const seed = new Uint8Array(crypto.createHash("sha256").update("workerd-policy-seed").digest());
        const signer = makeNodeMlDsa87KeypairFromSeed(seed);
        const policyCore = {
          v: 2,
          cryptoSuite: PQ_CRYPTO_SUITE_MLDSA87_V1,
          policyId: "pol_workerd_e2e_01",
          organizationId: "org_alpha",
          pipelineId: "pipe_workerd_01",
          issuedAt: 1797746400000,
          expiresAt: 1797750000000,
          sandboxPosture: {
            osIsolation: "required",
            stripCredentials: true,
            verifyRegistrySeal: true,
            gitEnvironmentScrub: true
          },
          stages: [
            {
              stageSeq: 1,
              stageId: "worker",
              kind: "worker",
              roleBinding: "role.worker.default",
              sandboxMode: "isolated-no-push",
              networkAccess: "none",
              allowGitPush: false
            }
          ]
        };
        const policyEnvelope = signEnvelopeWithNodeCrypto("meshrix.policy.v2\0", policyCore, {
          ...signer,
          keyId: "k_workerd_authority_01"
        });

        const zlib = await import("node:zlib");
        const diffText = [
          "diff --git a/src/sample.ts b/src/sample.ts",
          "--- a/src/sample.ts",
          "+++ b/src/sample.ts",
          "@@ -1 +1 @@",
          "-export const x = 1;",
          "+export const x = 2;",
          ""
        ].join("\n");
        const compressedBase64 = encodeStandardBase64(
          new Uint8Array(zlib.gzipSync(Buffer.from(diffText, "utf8")))
        );

        const response = await fetch(`http://127.0.0.1:${port}/`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            policyEnvelope,
            verifyAtMs: 1797746500000,
            keyId: "k_workerd_authority_01",
            pubkey: signer.publicKeyBase64,
            patchPayload: {
              encoding: "gzip+base64",
              patch: compressedBase64,
              baseSha: "a".repeat(40)
            }
          })
        });
        expect(response.status).toBe(200);
        const json = (await response.json()) as Record<string, unknown>;
        expect(json).toEqual({
          validOk: true,
          tamperedOk: false,
          tamperedCode: "signature_verification_failed",
          patchPaths: ["src/sample.ts"]
        });
      } finally {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          child.once("exit", () => resolve());
          setTimeout(resolve, 500);
        });
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces RFC 8785 JCS safe-integer profile and strict duplicate-key JSON rejection", () => {
    expect(jcsCanonicalize({ b: 1, a: -0, c: [true, null, "ok"] })).toBe(
      '{"a":0,"b":1,"c":[true,null,"ok"]}'
    );
    expect(() => jcsCanonicalize({ bad: 1.25 })).toThrow(/safe integers only/u);
    expect(() => jcsCanonicalize({ bad: Number.NaN })).toThrow(/safe integers only/u);
    expect(() => jcsCanonicalize({ bad: Number.POSITIVE_INFINITY })).toThrow(/safe integers only/u);
    expect(() => jcsCanonicalize({ bad: Number.MAX_SAFE_INTEGER + 1 })).toThrow(
      /safe integers only/u
    );
    expect(() => jcsCanonicalize({ bad: "\ud800" })).toThrow(/well-formed UTF-16/u);
    expect(() => jcsCanonicalize([undefined])).toThrow(/undefined/u);
    expect(() => jcsCanonicalize(new Date())).toThrow(/not admitted/u);

    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(() => jcsCanonicalize(cyclic)).toThrow(/Cyclic/u);

    expect(parseStrictEnvelopeJson('{"z":10,"a":-0}')).toEqual({ z: 10, a: 0 });
    expect(() => parseStrictEnvelopeJson('{"a":1,"a":2}')).toThrow(/Duplicate JSON key/u);
    expect(() => parseStrictEnvelopeJson('{"nested":{"dup":true,"dup":false}}')).toThrow(
      /Duplicate JSON key/u
    );
    expect(() => parseStrictEnvelopeJson('{"float":3.14}')).toThrow(/Floating-point/u);
    expect(() => parseStrictEnvelopeJson('{"exp":1e5}')).toThrow(/Floating-point/u);
  });

  it("rejects non-canonical Base64 padding bits, wrong key sizes, and malformed SPKI headers", () => {
    // 1 byte 0x00 encodes canonically to "AA=="; "AB==" has non-zero trailing pad bits and MUST fail.
    expect(encodeStandardBase64(Uint8Array.of(0))).toBe("AA==");
    expect(decodeStrictStandardBase64("AA==", 1)).toEqual(Uint8Array.of(0));
    expect(decodeStrictStandardBase64("AB==", 1)).toBeNull();

    // 2 bytes [0, 0] encode canonically to "AAA="; "AAB=" has non-zero trailing pad bits and MUST fail.
    expect(encodeStandardBase64(Uint8Array.of(0, 0))).toBe("AAA=");
    expect(decodeStrictStandardBase64("AAA=", 2)).toEqual(Uint8Array.of(0, 0));
    expect(decodeStrictStandardBase64("AAB=", 2)).toBeNull();

    expect(decodeStrictStandardBase64("AA-_", 3)).toBeNull();
    expect(decodeStrictStandardBase64(" AA==", 1)).toBeNull();
    expect(constantTimeBytesEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 3))).toBe(false);
    expect(constantTimeBytesEqual(Uint8Array.of(1, 2), Uint8Array.of(1))).toBe(false);

    expect(() => extractRawMlDsa87PublicKeyFromSpki(new Uint8Array(100))).toThrow(
      /SubjectPublicKeyInfo/u
    );
    expect(() => encodeMlDsa87PublicKeyToSpki(new Uint8Array(65))).toThrow(/2,592-byte/u);
    expect(() => encodeMlDsa87SeedToPkcs8(new Uint8Array(16))).toThrow(/32-byte/u);
  });

  it("fails closed on unpinned self-signed keys, domain confusion, suite/alg downgrades, and signature tampering", () => {
    const fixture = JSON.parse(readFileSync(goldenVectorsPath, "utf8"));
    const vector = fixture.vectors[0];
    const domain = `${vector.domainPrefix}\0`;
    const pinnedPub = decodeStrictStandardBase64(
      vector.publicKeyBase64,
      ML_DSA_87_PUBLIC_KEY_BYTES
    )!;

    // 1. Self-authenticated key (unpinned keyId) -> rejected!
    expect(
      verifyEnvelopeSync(vector.envelope, {
        domain,
        resolvePinnedKey: () => null
      })
    ).toMatchObject({ ok: false, code: "missing_required_algorithm_signature" });

    // 2. Different pinned public key (attacker signs with their own valid ML-DSA-87 key) -> rejected!
    const attacker = makeNodeMlDsa87KeypairFromSeed(new Uint8Array(32).fill(0x99));
    const forgedEnvelope = signEnvelopeWithNodeCrypto(
      domain,
      extractEnvelopeCore(vector.envelope) as Record<string, unknown>,
      { ...attacker, keyId: vector.keyId }
    );
    expect(
      verifyEnvelopeSync(forgedEnvelope, {
        domain,
        resolvePinnedKey: () => pinnedPub
      })
    ).toMatchObject({ ok: false, code: "pinned_public_key_mismatch" });

    // 3. Domain separator mismatch or missing trailing NUL byte -> rejected!
    expect(
      verifyEnvelopeSync(vector.envelope, {
        domain: "meshrix.dispatch.v2\0",
        resolvePinnedKey: () => pinnedPub
      })
    ).toMatchObject({ ok: false, code: "signature_verification_failed" });

    expect(
      verifyEnvelopeSync(vector.envelope, {
        domain: "meshrix.policy.v2",
        resolvePinnedKey: () => pinnedPub
      })
    ).toMatchObject({ ok: false, code: "envelope_domain_invalid" });

    // 4. Reserved hybrid cryptoSuite or disallowed algorithm -> rejected by default!
    expect(
      verifyEnvelopeSync(
        { ...vector.envelope, cryptoSuite: HYBRID_CRYPTO_SUITE_MLDSA87_ED25519_V1 },
        { domain, resolvePinnedKey: () => pinnedPub }
      )
    ).toMatchObject({ ok: false, code: "crypto_suite_disallowed" });

    expect(
      verifyEnvelopeSync(vector.envelope, {
        domain,
        requiredAlgorithms: ["ed25519"],
        resolvePinnedKey: () => pinnedPub
      })
    ).toMatchObject({ ok: false, code: "verifier_policy_downgrade_rejected" });

    expect(
      verifyEnvelopeSync(
        {
          ...vector.envelope,
          signatures: [
            ...vector.envelope.signatures,
            { alg: "p-256", keyId: "k_legacy_01", pubkey: "AA==", sig: "AA==" }
          ]
        },
        { domain, resolvePinnedKey: () => pinnedPub }
      )
    ).toMatchObject({ ok: false, code: "disallowed_signature_algorithm" });

    // 5. Signature array cardinality (0 or >4), duplicate (alg, keyId), unknown fields -> rejected!
    expect(
      verifyEnvelopeSync(
        { ...vector.envelope, signatures: [] },
        { domain, resolvePinnedKey: () => pinnedPub }
      )
    ).toMatchObject({ ok: false, code: "signatures_count_out_of_bounds" });

    expect(
      verifyEnvelopeSync(
        {
          ...vector.envelope,
          signatures: Array.from({ length: 5 }, (_, idx) => ({
            ...vector.envelope.signatures[0],
            keyId: `k_dup_check_${idx}`
          }))
        },
        { domain, resolvePinnedKey: () => pinnedPub }
      )
    ).toMatchObject({ ok: false, code: "signatures_count_out_of_bounds" });

    expect(
      verifyEnvelopeSync(
        {
          ...vector.envelope,
          signatures: [vector.envelope.signatures[0], vector.envelope.signatures[0]]
        },
        { domain, resolvePinnedKey: () => pinnedPub }
      )
    ).toMatchObject({ ok: false, code: "duplicate_signature_key_pair" });

    expect(
      verifyEnvelopeSync(
        {
          ...vector.envelope,
          signatures: [{ ...vector.envelope.signatures[0], extraField: true }]
        },
        { domain, resolvePinnedKey: () => pinnedPub }
      )
    ).toMatchObject({ ok: false, code: "signature_entry_unknown_field" });

    expect(
      verifyEnvelopeSync(
        { ...vector.envelope, unexpectedField: 1 },
        {
          domain,
          allowedCoreKeys: Object.keys(extractEnvelopeCore(vector.envelope)),
          resolvePinnedKey: () => pinnedPub
        }
      )
    ).toMatchObject({ ok: false, code: "envelope_unknown_field" });

    // 6. Single-byte bit flip in signature -> rejected!
    const rawSig = decodeStrictStandardBase64(
      vector.signatureBase64,
      ML_DSA_87_SIGNATURE_BYTES
    )!;
    const flippedSig = rawSig.slice();
    flippedSig[128] ^= 0x01;
    expect(
      verifyEnvelopeSync(
        {
          ...vector.envelope,
          signatures: [
            {
              ...vector.envelope.signatures[0],
              sig: encodeStandardBase64(flippedSig)
            }
          ]
        },
        { domain, resolvePinnedKey: () => pinnedPub }
      )
    ).toMatchObject({ ok: false, code: "signature_verification_failed" });

    // 7. Key rotation overlap: [unpinned rotated key, pinned active key] succeeds unless requireAllEntriesPinned=true
    const rotatedEnvelope = {
      ...vector.envelope,
      signatures: [
        {
          ...vector.envelope.signatures[0],
          keyId: "k_rotated_previous_2025",
          pubkey: attacker.publicKeyBase64
        },
        vector.envelope.signatures[0]
      ]
    };
    const overlapAllowed = verifyEnvelopeSync(rotatedEnvelope, {
      domain,
      resolvePinnedKey: ({ keyId }) => (keyId === vector.keyId ? pinnedPub : null)
    });
    expect(overlapAllowed.ok).toBe(true);
    if (overlapAllowed.ok) {
      expect(overlapAllowed.verifiedSignatures.map((s) => s.keyId)).toEqual([vector.keyId]);
    }
    expect(
      verifyEnvelopeSync(rotatedEnvelope, {
        domain,
        requireAllEntriesPinned: true,
        resolvePinnedKey: ({ keyId }) => (keyId === vector.keyId ? pinnedPub : null)
      })
    ).toMatchObject({ ok: false, code: "unpinned_key_id" });
  });
});
