#!/usr/bin/env node
/**
 * Generates and cross-verifies deterministic FIPS 204 `ML-DSA-87` + RFC 8785 JCS
 * golden multi-signature envelope test vectors across:
 *   1. Safe-Rust `ml-dsa` (`0.1.1`) deterministic signer (`rnd = 0^32`, `ctx = b""`)
 *   2. Safe-Rust `wasm32-unknown-unknown` verifier (`@meshrix/contracts/crypto`)
 *   3. Node.js `node:crypto` OpenSSL `ml-dsa-87` SPKI/PKCS#8 implementation
 *
 * Usage:
 *   node --conditions=source tools/generators/generate-pq-mldsa87-vectors.ts
 *   node --conditions=source tools/generators/generate-pq-mldsa87-vectors.ts --check
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  ML_DSA_87_PUBLIC_KEY_BASE64_CHARS,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SIGNATURE_BASE64_CHARS,
  ML_DSA_87_SIGNATURE_BYTES,
  PQ_CRYPTO_SUITE_MLDSA87_V1,
  SIGNATURE_ALG_ML_DSA_87,
  decodeStrictStandardBase64,
  encodeEnvelopeSigningInput,
  encodeMlDsa87PublicKeyToSpki,
  encodeMlDsa87SeedToPkcs8,
  encodeStandardBase64,
  extractRawMlDsa87PublicKeyFromSpki,
  verifyEnvelopeSync,
  verifyMlDsa87
} from "../../packages/contracts/src/crypto/index.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const crateDir = path.join(repoRoot, "tools/crypto/mldsa87-verifier-wasm");
const fixturePath = path.join(
  repoRoot,
  "packages/contracts/src/fixtures/pq-mldsa87-envelope-vectors.json"
);

function sha256Hex(input: Uint8Array | string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

interface VectorSpec {
  readonly id: string;
  readonly description: string;
  readonly seedLabel: string;
  readonly keyId: string;
  readonly domainPrefix: string;
  readonly envelopeCore: Record<string, unknown>;
}

const VECTOR_SPECS: readonly VectorSpec[] = Object.freeze([
  {
    id: "golden-mldsa87-policy-v2-01",
    description:
      "Deterministic ML-DSA-87 single-signature envelope vector over RFC 8785 JCS safe-integer profile (unordered input keys, nested objects, arrays, escaped strings, Unicode BMP text).",
    seedLabel: "meshrix-pq-mldsa87-golden-seed-v1:policy-authority-01",
    keyId: "k_policy_authority_2026_01",
    domainPrefix: "meshrix.policy.v2",
    envelopeCore: {
      v: 2,
      cryptoSuite: PQ_CRYPTO_SUITE_MLDSA87_V1,
      policyId: "pol_golden_cross_lang_001",
      issuedAt: 1797746400000,
      expiresAt: 1797750000000,
      note: "Line1\nLine2\t\"quoted\" \\ Greek: αβγ",
      limits: {
        maxPatchBytes: 131072,
        retryCount: 0,
        allowNetworkPush: false
      },
      stages: [
        {
          stageSeq: 1,
          stageId: "worker",
          roleBinding: "role.worker.default",
          sandbox: "isolated-no-push"
        },
        {
          stageSeq: 2,
          stageId: "local-gate",
          roleBinding: "role.verifier.readonly",
          sandbox: "readonly"
        }
      ]
    }
  },
  {
    id: "golden-mldsa87-dispatch-v2-hex-keyid-02",
    description:
      "Deterministic ML-DSA-87 dispatch envelope vector using a 32-char lowercase hexadecimal authority keyId.",
    seedLabel: "meshrix-pq-mldsa87-golden-seed-v1:dispatch-authority-02",
    keyId: "0123456789abcdef0123456789abcdef",
    domainPrefix: "meshrix.dispatch.v2",
    envelopeCore: {
      v: 2,
      cryptoSuite: PQ_CRYPTO_SUITE_MLDSA87_V1,
      taskId: "mtask_28ee5adb2d12d451a6fadb1a4f254b590f852d33bc5765e96841ed1d424d7bae",
      endpointId: "ep_workstation_01",
      policyId: "pol_golden_cross_lang_001",
      policyDigest: "sha256:6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b",
      leaseSeq: 1,
      issuedAt: 1797746405000,
      expiresAt: 1797750005000
    }
  }
]);

function verifyVectorAcrossWasmAndNodeCrypto(vector: any): void {
  const domain = `${vector.domainPrefix}\0`;
  assert.equal(vector.domainHex, Buffer.from(domain, "utf8").toString("hex"));

  const seedBytes = Buffer.from(vector.seedHex, "hex");
  assert.equal(seedBytes.byteLength, 32);

  const pubkeyBytes = decodeStrictStandardBase64(
    vector.publicKeyBase64,
    ML_DSA_87_PUBLIC_KEY_BYTES
  );
  assert.ok(pubkeyBytes, `Invalid publicKeyBase64 in ${vector.id}`);
  assert.equal(vector.publicKeyBase64.length, ML_DSA_87_PUBLIC_KEY_BASE64_CHARS);
  assert.equal(sha256Hex(pubkeyBytes), vector.publicKeySha256);

  const sigBytes = decodeStrictStandardBase64(vector.signatureBase64, ML_DSA_87_SIGNATURE_BYTES);
  assert.ok(sigBytes, `Invalid signatureBase64 in ${vector.id}`);
  assert.equal(vector.signatureBase64.length, ML_DSA_87_SIGNATURE_BASE64_CHARS);
  assert.equal(vector.signatureBase64.endsWith("=="), true);
  assert.equal(sha256Hex(sigBytes), vector.signatureSha256);

  const { canonicalCoreJson, signingInput } = encodeEnvelopeSigningInput(
    domain,
    vector.envelope,
    { stripSignatures: true }
  );
  assert.equal(canonicalCoreJson, vector.expectedJcs);
  assert.equal(sha256Hex(canonicalCoreJson), vector.expectedJcsSha256);
  assert.equal(sha256Hex(signingInput), vector.signingInputSha256);

  // 1. Wasm raw verifier check
  assert.equal(verifyMlDsa87(pubkeyBytes, signingInput, sigBytes), true);

  // 2. Full extensible multi-signature envelope verifier check
  const res = verifyEnvelopeSync(vector.envelope, {
    domain,
    requireAllEntriesPinned: true,
    resolvePinnedKey: ({ alg, keyId }) =>
      alg === SIGNATURE_ALG_ML_DSA_87 && keyId === vector.keyId ? pubkeyBytes : null
  });
  assert.equal(res.ok, true, `Envelope verification failed for ${vector.id}`);

  // 3. Node 24/26 node:crypto OpenSSL ML-DSA-87 cross-verification (when supported by host OpenSSL)
  const pkcs8 = encodeMlDsa87SeedToPkcs8(seedBytes);
  let nodePrivKey: crypto.KeyObject | null = null;
  try {
    nodePrivKey = crypto.createPrivateKey({
      key: Buffer.from(pkcs8),
      format: "der",
      type: "pkcs8"
    });
  } catch {
    nodePrivKey = null;
  }
  if (nodePrivKey) {
    const nodePubFromSeed = crypto.createPublicKey(nodePrivKey);
    const spki = new Uint8Array(nodePubFromSeed.export({ format: "der", type: "spki" }));
    const rawFromNode = extractRawMlDsa87PublicKeyFromSpki(spki);
    assert.equal(
      Buffer.from(rawFromNode).equals(Buffer.from(pubkeyBytes)),
      true,
      `Node node:crypto seed->pubkey mismatch for ${vector.id}`
    );

    const importedPub = crypto.createPublicKey({
      key: Buffer.from(encodeMlDsa87PublicKeyToSpki(pubkeyBytes)),
      format: "der",
      type: "spki"
    });
    assert.equal(
      crypto.verify(null, signingInput, importedPub, sigBytes),
      true,
      `Node node:crypto failed to verify Rust deterministic ML-DSA-87 signature for ${vector.id}`
    );

    // Reverse direction: Node hedged signature verified by safe-Rust Wasm verifier!
    const nodeSig = new Uint8Array(crypto.sign(null, signingInput, nodePrivKey));
    assert.equal(nodeSig.byteLength, ML_DSA_87_SIGNATURE_BYTES);
    assert.equal(
      verifyMlDsa87(pubkeyBytes, signingInput, nodeSig),
      true,
      `Safe-Rust Wasm verifier failed to verify Node node:crypto signature for ${vector.id}`
    );
  }
}

async function main(): Promise<void> {
  const checkOnly = process.argv.includes("--check");
  if (checkOnly) {
    const parsed = JSON.parse(await fs.readFile(fixturePath, "utf8"));
    assert.equal(parsed.schemaVersion, "meshrix.crypto.pq-mldsa87-vectors/1");
    assert.ok(Array.isArray(parsed.vectors) && parsed.vectors.length >= 2);
    for (const vector of parsed.vectors) {
      verifyVectorAcrossWasmAndNodeCrypto(vector);
    }
    process.stdout.write(
      `${JSON.stringify({ mode: "check", ok: true, vectorCount: parsed.vectors.length })}\n`
    );
    return;
  }

  const stdinLines: string[] = [];
  const prepared = VECTOR_SPECS.map((spec) => {
    const seedBytes = crypto.createHash("sha256").update(spec.seedLabel, "utf8").digest();
    const seedHex = seedBytes.toString("hex");
    const domain = `${spec.domainPrefix}\0`;
    const { canonicalCoreJson, signingInput } = encodeEnvelopeSigningInput(
      domain,
      spec.envelopeCore,
      { stripSignatures: false }
    );
    const msgHex = Buffer.from(signingInput).toString("hex");
    stdinLines.push(`${seedHex}:${msgHex}`);
    return { spec, seedHex, domain, canonicalCoreJson, signingInput };
  });

  const targetDir = path.join(repoRoot, "build", "wasm-mldsa87-target", "native-vectors");
  const stdout = execFileSync(
    "cargo",
    ["run", "--offline", "--quiet", "--example", "emit_vectors", "--target-dir", targetDir],
    {
      cwd: crateDir,
      input: `${stdinLines.join("\n")}\n`,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024
    }
  );

  const outputLines = stdout
    .trim()
    .split(/\r?\n/u)
    .filter(Boolean);
  assert.equal(outputLines.length, prepared.length);

  const vectors = prepared.map((item, idx) => {
    const [pubHex, sigHex] = outputLines[idx]!.split(":");
    const pubBytes = new Uint8Array(Buffer.from(pubHex!, "hex"));
    const sigBytes = new Uint8Array(Buffer.from(sigHex!, "hex"));
    const publicKeyBase64 = encodeStandardBase64(pubBytes);
    const signatureBase64 = encodeStandardBase64(sigBytes);

    const envelope = {
      ...item.spec.envelopeCore,
      signatures: [
        {
          alg: SIGNATURE_ALG_ML_DSA_87,
          keyId: item.spec.keyId,
          pubkey: publicKeyBase64,
          sig: signatureBase64
        }
      ]
    };

    const vector = {
      id: item.spec.id,
      description: item.spec.description,
      algorithm: SIGNATURE_ALG_ML_DSA_87,
      cryptoSuite: PQ_CRYPTO_SUITE_MLDSA87_V1,
      fips204Mode: "pure",
      fips204ContextHex: "",
      seedLabel: item.spec.seedLabel,
      seedHex: item.seedHex,
      keyId: item.spec.keyId,
      domainPrefix: item.spec.domainPrefix,
      domainHex: Buffer.from(item.domain, "utf8").toString("hex"),
      expectedJcs: item.canonicalCoreJson,
      expectedJcsSha256: sha256Hex(item.canonicalCoreJson),
      signingInputSha256: sha256Hex(item.signingInput),
      publicKeyBytes: ML_DSA_87_PUBLIC_KEY_BYTES,
      publicKeySha256: sha256Hex(pubBytes),
      publicKeyBase64,
      signatureBytes: ML_DSA_87_SIGNATURE_BYTES,
      signatureSha256: sha256Hex(sigBytes),
      signatureBase64,
      envelope
    };
    verifyVectorAcrossWasmAndNodeCrypto(vector);
    return vector;
  });

  const payload = {
    schemaVersion: "meshrix.crypto.pq-mldsa87-vectors/1",
    algorithm: SIGNATURE_ALG_ML_DSA_87,
    cryptoSuite: PQ_CRYPTO_SUITE_MLDSA87_V1,
    publicKeyBytes: ML_DSA_87_PUBLIC_KEY_BYTES,
    signatureBytes: ML_DSA_87_SIGNATURE_BYTES,
    vectors
  };

  await fs.mkdir(path.dirname(fixturePath), { recursive: true });
  await fs.writeFile(fixturePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  process.stdout.write(
    `${JSON.stringify({
      mode: "generate",
      ok: true,
      fixture: path.relative(repoRoot, fixturePath).split(path.sep).join("/"),
      vectors: vectors.map((v) => ({
        id: v.id,
        keyId: v.keyId,
        domainPrefix: v.domainPrefix,
        expectedJcsSha256: v.expectedJcsSha256,
        signingInputSha256: v.signingInputSha256,
        publicKeySha256: v.publicKeySha256,
        signatureSha256: v.signatureSha256
      }))
    })}\n`
  );
}

await main();
