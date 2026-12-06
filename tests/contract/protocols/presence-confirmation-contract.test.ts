import { describe, expect, it } from "vitest";

import {
  PRESENCE_CONFIRMATION_KIND,
  assertPresenceConfirmationRequest,
  canonicalPresenceConfirmationEnvelope,
  verifyPresenceConfirmationSignature
} from "@meshrix/contracts/presence-confirmation";

const valid = {
  summary: "Approve this terminal action",
  action: "presence.confirm",
  clientLabel: "Terminal",
  digest: "sha256:abc123",
  ttlSeconds: 300
};

function base64Url(bytes: ArrayBuffer): string {
  return Buffer.from(bytes).toString("base64url");
}

async function makeKeyPair() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { pair, publicKeyHex: Buffer.from(raw).toString("hex") };
}

describe("presence confirmation contract", () => {
  it("accepts a valid bounded request", () => {
    expect(assertPresenceConfirmationRequest(valid)).toEqual(valid);
    expect(assertPresenceConfirmationRequest({ summary: "hello" })).toEqual({ summary: "hello" });
  });

  it("rejects unknown fields, overlong summaries and invalid ttl values", () => {
    expect(() => assertPresenceConfirmationRequest({ ...valid, extra: true })).toThrow(/unknown_request_field/u);
    expect(() => assertPresenceConfirmationRequest({ summary: "x".repeat(513) })).toThrow(/invalid_summary/u);
    expect(() => assertPresenceConfirmationRequest({ summary: "x", ttlSeconds: 29 })).toThrow(/invalid_ttl/u);
    expect(() => assertPresenceConfirmationRequest({ summary: "x", ttlSeconds: 43201 })).toThrow(/invalid_ttl/u);
  });

  it("produces deterministic canonical envelope bytes independent of input key order", () => {
    const one = canonicalPresenceConfirmationEnvelope({ challenge: "c", digest: "d", decision: "approved" });
    const two = canonicalPresenceConfirmationEnvelope({ decision: "approved", digest: "d", challenge: "c" });
    expect(one).toBe(two);
    expect(one).toBe('{"challenge":"c","decision":"approved","digest":"d","kind":"' + PRESENCE_CONFIRMATION_KIND + '"}');
  });

  it("verifies a runtime-generated P-256 receipt and rejects tampering", async () => {
    const { pair, publicKeyHex } = await makeKeyPair();
    const envelope = canonicalPresenceConfirmationEnvelope({ challenge: "challenge", digest: "digest", decision: "approved" });
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(envelope));
    const signatureBase64Url = base64Url(signature);
    await expect(verifyPresenceConfirmationSignature({
      publicKeyHex, digest: "digest", decision: "approved", challenge: "challenge", signatureBase64Url
    })).resolves.toBe(true);
    await expect(verifyPresenceConfirmationSignature({
      publicKeyHex, digest: "digest", decision: "rejected", challenge: "challenge", signatureBase64Url
    })).resolves.toBe(false);
    await expect(verifyPresenceConfirmationSignature({
      publicKeyHex: "00" + publicKeyHex.slice(2), digest: "digest", decision: "approved", challenge: "challenge", signatureBase64Url
    })).resolves.toBe(false);
  });
});
