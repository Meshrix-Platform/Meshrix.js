// Protocol-neutral dual-channel presence confirmation contract.
// A requester publishes a bounded human-readable confirmation request, while a
// hardware-held signer returns a detached decision receipt. The contract only
// defines validation, canonical bytes and signature verification; custody,
// transport and account policy belong to implementations.

import { canonicalJson } from "./serialization/canonical-json.ts";

export const PRESENCE_CONFIRMATION_KIND = "meshrix.presence.confirmation/1" as const;
export const PRESENCE_CONFIRMATION_MIN_TTL_SECONDS = 30 as const;
export const PRESENCE_CONFIRMATION_MAX_TTL_SECONDS = 43_200 as const;
export const PRESENCE_CONFIRMATION_DEFAULT_TTL_SECONDS = 300 as const;
export const PRESENCE_CONFIRMATION_SUMMARY_MAX_BYTES = 512 as const;
export const PRESENCE_CONFIRMATION_LABEL_MAX_BYTES = 64 as const;

export interface PresenceConfirmationRequest {
  readonly summary: string;
  readonly action?: string;
  readonly clientLabel?: string;
  readonly digest?: string;
  readonly ttlSeconds?: number;
}

export type PresenceConfirmationDecision = "approved" | "rejected";

export interface PresenceConfirmationReceipt {
  readonly taskId: string;
  readonly requestId: string;
  readonly challenge: string;
  readonly digest: string;
  readonly decision: PresenceConfirmationDecision;
  readonly signature: string;
  readonly decidedAt: number;
  readonly publicKey: string;
}

const REQUEST_KEYS = new Set(["summary", "action", "clientLabel", "digest", "ttlSeconds"]);
const encoder = new TextEncoder();

function utf8Bytes(value: string): number {
  return encoder.encode(value).length;
}

function printable(value: string): boolean {
  return value.length > 0 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function boundedText(value: unknown, name: string, maxBytes: number): string {
  if (typeof value !== "string" || !printable(value) || utf8Bytes(value) > maxBytes) {
    throw new TypeError(`invalid_${name}`);
  }
  return value;
}

export function assertPresenceConfirmationRequest(value: unknown): PresenceConfirmationRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("invalid_request");
  const input = value as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!REQUEST_KEYS.has(key)) throw new TypeError(`unknown_request_field:${key}`);
  }
  const result: {
    summary: string;
    action?: string;
    clientLabel?: string;
    digest?: string;
    ttlSeconds?: number;
  } = {
    summary: boundedText(input.summary, "summary", PRESENCE_CONFIRMATION_SUMMARY_MAX_BYTES),
  };
  if (input.action !== undefined) {
    if (typeof input.action !== "string" || !/^[a-z0-9._-]{1,64}$/u.test(input.action)) throw new TypeError("invalid_action");
    result.action = input.action;
  }
  if (input.clientLabel !== undefined) {
    result.clientLabel = boundedText(input.clientLabel, "client_label", PRESENCE_CONFIRMATION_LABEL_MAX_BYTES);
  }
  if (input.digest !== undefined) {
    if (typeof input.digest !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(input.digest)) throw new TypeError("invalid_digest");
    result.digest = input.digest;
  }
  if (input.ttlSeconds !== undefined) {
    if (!Number.isSafeInteger(input.ttlSeconds)
        || (input.ttlSeconds as number) < PRESENCE_CONFIRMATION_MIN_TTL_SECONDS
        || (input.ttlSeconds as number) > PRESENCE_CONFIRMATION_MAX_TTL_SECONDS) {
      throw new TypeError("invalid_ttl_seconds");
    }
    result.ttlSeconds = input.ttlSeconds as number;
  }
  return result;
}

export interface PresenceConfirmationEnvelopeFields {
  readonly challenge: string;
  readonly digest: string;
  readonly decision: PresenceConfirmationDecision;
}

export function canonicalPresenceConfirmationEnvelope(fields: PresenceConfirmationEnvelopeFields): string {
  if (!fields || typeof fields.challenge !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(fields.challenge)
      || typeof fields.digest !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(fields.digest)
      || (fields.decision !== "approved" && fields.decision !== "rejected")) {
    throw new TypeError("invalid_presence_confirmation_envelope");
  }
  return canonicalJson({
    challenge: fields.challenge,
    decision: fields.decision,
    digest: fields.digest,
    kind: PRESENCE_CONFIRMATION_KIND,
  });
}

function hexBytes(text: string, expectedLength: number): Uint8Array<ArrayBuffer> | null {
  if (!new RegExp(`^[a-fA-F0-9]{${expectedLength * 2}}$`, "u").test(text)) return null;
  const bytes = new Uint8Array(expectedLength);
  for (let index = 0; index < expectedLength; index += 1) {
    bytes[index] = Number.parseInt(text.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function base64UrlBytes(text: string, expectedLength: number): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(text)) return null;
  const standard = text.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const decoded = atob(standard);
    if (decoded.length !== expectedLength) return null;
    return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

/** Verifies the exact canonical presence-confirmation bytes with a pinned
 * uncompressed P-256 public key encoded as hexadecimal. Every malformed key,
 * signature, digest, decision or challenge fails closed. */
export async function verifyPresenceConfirmationSignature(options: {
  readonly publicKeyHex: string;
  readonly digest: string;
  readonly decision: PresenceConfirmationDecision;
  readonly challenge: string;
  readonly signatureBase64Url: string;
}): Promise<boolean> {
  try {
    const publicKeyBytes = hexBytes(options.publicKeyHex, 65);
    const signatureBytes = base64UrlBytes(options.signatureBase64Url, 64);
    if (!publicKeyBytes || !signatureBytes || publicKeyBytes[0] !== 4) return false;
    const message = canonicalPresenceConfirmationEnvelope({
      challenge: options.challenge,
      decision: options.decision,
      digest: options.digest,
    });
    const key = await crypto.subtle.importKey("raw", publicKeyBytes, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signatureBytes, encoder.encode(message));
  } catch {
    return false;
  }
}
