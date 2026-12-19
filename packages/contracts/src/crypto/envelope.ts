/**
 * Post-quantum `ML-DSA-87` (FIPS 204, Security Category 5) verification and
 * extensible multi-signature envelope contract.
 *
 * Runtime-neutral core: works identically in Node.js (22, 24, 26+) and
 * WebAssembly-enabled edge runtimes without relying on runtime-specific
 * `node:crypto` or `crypto.subtle` post-quantum extensions.
 */

export const PQ_CRYPTO_SUITE_MLDSA87_V1 = "pq-mldsa87-v1" as const;
export const HYBRID_CRYPTO_SUITE_MLDSA87_ED25519_V1 = "hybrid-mldsa87-ed25519-v1" as const;
export const HYBRID_CRYPTO_SUITE_MLDSA87_P384_V1 = "hybrid-mldsa87-p384-v1" as const;

export type ActiveCryptoSuiteId = typeof PQ_CRYPTO_SUITE_MLDSA87_V1;
export type ReservedHybridCryptoSuiteId =
  | typeof HYBRID_CRYPTO_SUITE_MLDSA87_ED25519_V1
  | typeof HYBRID_CRYPTO_SUITE_MLDSA87_P384_V1;
export type KnownCryptoSuiteId = ActiveCryptoSuiteId | ReservedHybridCryptoSuiteId;

export const ACTIVE_CRYPTO_SUITES: readonly ActiveCryptoSuiteId[] = Object.freeze([
  PQ_CRYPTO_SUITE_MLDSA87_V1
]);

export const RESERVED_CRYPTO_SUITES: readonly ReservedHybridCryptoSuiteId[] = Object.freeze([
  HYBRID_CRYPTO_SUITE_MLDSA87_ED25519_V1,
  HYBRID_CRYPTO_SUITE_MLDSA87_P384_V1
]);

export const SIGNATURE_ALG_ML_DSA_87 = "ml-dsa-87" as const;

export const ML_DSA_87_PUBLIC_KEY_BYTES = 2_592 as const;
export const ML_DSA_87_PUBLIC_KEY_BASE64_CHARS = 3_456 as const;
export const ML_DSA_87_SIGNATURE_BYTES = 4_627 as const;
export const ML_DSA_87_SIGNATURE_BASE64_CHARS = 6_172 as const;
export const ML_DSA_87_SEED_BYTES = 32 as const;
export const ML_DSA_87_MAX_MESSAGE_BYTES = 262_144 as const;

/** ASN.1 NIST FIPS 204 ML-DSA-87 SubjectPublicKeyInfo DER header preceding the 2,592-byte raw key. */
export const ML_DSA_87_SPKI_HEADER_HEX = "30820a32300b060960864801650304031303820a2100" as const;
export const ML_DSA_87_SPKI_DER_BYTES = 2_614 as const;

/** ASN.1 NIST FIPS 204 ML-DSA-87 PKCS#8 v1 seed-form DER header preceding a 32-byte private seed. */
export const ML_DSA_87_PKCS8_SEED_HEADER_HEX = "3034020100300b060960864801650304031304228020" as const;
export const ML_DSA_87_PKCS8_SEED_DER_BYTES = 54 as const;

export const ENVELOPE_VERSION_V2 = 2 as const;
export const MIN_ENVELOPE_SIGNATURES = 1 as const;
export const MAX_ENVELOPE_SIGNATURES = 4 as const;
export const ENVELOPE_MAX_SERIALIZED_BYTES = 64 * 1024;

export const SIGNATURE_ALGORITHM_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/u;
export const SIGNATURE_KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,159}$/u;
export const ENVELOPE_DOMAIN_SEPARATOR_PATTERN = /^[a-z0-9][a-z0-9.:/_-]{1,126}\0$/u;

export interface EnvelopeSignatureEntry {
  readonly alg: string;
  readonly keyId: string;
  readonly pubkey: string;
  readonly sig: string;
}

export interface SignedMultiSigEnvelope {
  readonly v?: number;
  readonly cryptoSuite: string;
  readonly signatures: readonly EnvelopeSignatureEntry[];
  readonly [key: string]: unknown;
}

export interface VerifiedSignatureMatch {
  readonly alg: string;
  readonly keyId: string;
  readonly publicKeyBytes: Uint8Array;
}

export type EnvelopeVerificationResult =
  | {
      readonly ok: true;
      readonly cryptoSuite: string;
      readonly core: Readonly<Record<string, unknown>>;
      readonly canonicalCoreJson: string;
      readonly signingInput: Uint8Array;
      readonly verifiedSignatures: readonly VerifiedSignatureMatch[];
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly reason: string;
    };

export interface CustomAlgorithmVerifier {
  readonly publicKeyBytes: number;
  readonly signatureBytes: number;
  readonly verify: (publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array) => boolean;
}

export type PinnedPublicKeyValue = Uint8Array | string | null | undefined;

export interface VerifyEnvelopeBaseOptions {
  /** Domain separator ending with `\0` (for example `"meshrix.policy.v2\0"`). */
  readonly domain: string;
  /** Allowed `cryptoSuite` identifiers. Defaults to `["pq-mldsa87-v1"]`. */
  readonly allowedCryptoSuites?: readonly string[];
  /** Algorithms that must each be satisfied by at least one pinned verified signature. Defaults to `["ml-dsa-87"]`. */
  readonly requiredAlgorithms?: readonly string[];
  /** Expected `v` integer inside `envelope_core` (`2` by default; pass `null` to skip version equality). */
  readonly expectedVersion?: number | null;
  /** Optional closed-object allowlist for keys inside `envelope_core`. Unknown keys fail closed. */
  readonly allowedCoreKeys?: readonly string[];
  /** When true, every entry in `signatures` must resolve to a pinned key (disallows unpinned rotation-overlap entries). */
  readonly requireAllEntriesPinned?: boolean;
  /** Optional serialized byte budget check (`64 KiB` by default). */
  readonly maxSerializedBytes?: number;
  /** Extension hook for future hybrid dual-signature suites when explicitly enabled by policy. */
  readonly extraAlgorithmVerifiers?: Readonly<Record<string, CustomAlgorithmVerifier>>;
}

export interface VerifyEnvelopeSyncOptions extends VerifyEnvelopeBaseOptions {
  readonly resolvePinnedKey: (lookup: { readonly alg: string; readonly keyId: string }) => PinnedPublicKeyValue;
}

export interface VerifyEnvelopeOptions extends VerifyEnvelopeBaseOptions {
  readonly resolvePinnedKey: (
    lookup: { readonly alg: string; readonly keyId: string }
  ) => PinnedPublicKeyValue | Promise<PinnedPublicKeyValue>;
}

export class EnvelopeCryptoError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "EnvelopeCryptoError";
    this.code = code;
  }
}

const textEncoder = new TextEncoder();

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

const STANDARD_BASE64_SHAPE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2}==)$/u;

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

const ML_DSA_87_SPKI_HEADER = hexToBytes(ML_DSA_87_SPKI_HEADER_HEX);
const ML_DSA_87_PKCS8_SEED_HEADER = hexToBytes(ML_DSA_87_PKCS8_SEED_HEADER_HEX);

/** Constant-time byte slice equality check. */
export function constantTimeBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let diff = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    diff |= left[index]! ^ right[index]!;
  }
  return diff === 0;
}

/** Encodes raw bytes into canonical RFC 4648 §4 standard Base64 with `=` padding. */
export function encodeStandardBase64(bytes: Uint8Array): string {
  let output = "";
  const len = bytes.byteLength;
  let index = 0;
  while (index + 2 < len) {
    const triple = (bytes[index]! << 16) | (bytes[index + 1]! << 8) | bytes[index + 2]!;
    output +=
      BASE64_ALPHABET[(triple >>> 18) & 0x3f]! +
      BASE64_ALPHABET[(triple >>> 12) & 0x3f]! +
      BASE64_ALPHABET[(triple >>> 6) & 0x3f]! +
      BASE64_ALPHABET[triple & 0x3f]!;
    index += 3;
  }
  const remaining = len - index;
  if (remaining === 1) {
    const byte0 = bytes[index]!;
    output +=
      BASE64_ALPHABET[(byte0 >>> 2) & 0x3f]! +
      BASE64_ALPHABET[(byte0 & 0x03) << 4]! +
      "==";
  } else if (remaining === 2) {
    const pair = (bytes[index]! << 8) | bytes[index + 1]!;
    output +=
      BASE64_ALPHABET[(pair >>> 10) & 0x3f]! +
      BASE64_ALPHABET[(pair >>> 4) & 0x3f]! +
      BASE64_ALPHABET[(pair & 0x0f) << 2]! +
      "=";
  }
  return output;
}

/**
 * Decodes canonical RFC 4648 §4 standard Base64, rejecting non-zero padding bits,
 * non-standard characters, whitespace, or length mismatches.
 */
export function decodeStrictStandardBase64(
  value: string,
  expectedByteLength?: number
): Uint8Array | null {
  if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0) {
    return null;
  }
  if (!STANDARD_BASE64_SHAPE.test(value)) {
    return null;
  }
  const padChars = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const decodedLength = (value.length / 4) * 3 - padChars;
  if (expectedByteLength !== undefined && decodedLength !== expectedByteLength) {
    return null;
  }

  // Reject non-canonical trailing pad bits to prevent Base64 representation malleability.
  if (padChars === 2) {
    const c1 = BASE64_LOOKUP[value.charCodeAt(value.length - 3)] ?? -1;
    if (c1 < 0 || (c1 & 0x0f) !== 0) return null;
  } else if (padChars === 1) {
    const c2 = BASE64_LOOKUP[value.charCodeAt(value.length - 2)] ?? -1;
    if (c2 < 0 || (c2 & 0x03) !== 0) return null;
  }

  const out = new Uint8Array(decodedLength);
  let outOffset = 0;
  const fullGroupsEnd = padChars === 0 ? value.length : value.length - 4;

  for (let i = 0; i < fullGroupsEnd; i += 4) {
    const b0 = BASE64_LOOKUP[value.charCodeAt(i)]!;
    const b1 = BASE64_LOOKUP[value.charCodeAt(i + 1)]!;
    const b2 = BASE64_LOOKUP[value.charCodeAt(i + 2)]!;
    const b3 = BASE64_LOOKUP[value.charCodeAt(i + 3)]!;
    const triple = (b0 << 18) | (b1 << 12) | (b2 << 6) | b3;
    out[outOffset] = (triple >>> 16) & 0xff;
    out[outOffset + 1] = (triple >>> 8) & 0xff;
    out[outOffset + 2] = triple & 0xff;
    outOffset += 3;
  }

  if (padChars === 2) {
    const b0 = BASE64_LOOKUP[value.charCodeAt(fullGroupsEnd)]!;
    const b1 = BASE64_LOOKUP[value.charCodeAt(fullGroupsEnd + 1)]!;
    out[outOffset] = ((b0 << 2) | (b1 >>> 4)) & 0xff;
  } else if (padChars === 1) {
    const b0 = BASE64_LOOKUP[value.charCodeAt(fullGroupsEnd)]!;
    const b1 = BASE64_LOOKUP[value.charCodeAt(fullGroupsEnd + 1)]!;
    const b2 = BASE64_LOOKUP[value.charCodeAt(fullGroupsEnd + 2)]!;
    out[outOffset] = ((b0 << 2) | (b1 >>> 4)) & 0xff;
    out[outOffset + 1] = (((b1 & 0x0f) << 4) | (b2 >>> 2)) & 0xff;
  }

  return out;
}

/** Strips the 22-byte ASN.1 SPKI DER prefix from a 2,614-byte ML-DSA-87 SPKI public key. */
export function extractRawMlDsa87PublicKeyFromSpki(spkiDer: Uint8Array): Uint8Array {
  if (
    !(spkiDer instanceof Uint8Array) ||
    spkiDer.byteLength !== ML_DSA_87_SPKI_DER_BYTES ||
    !constantTimeBytesEqual(spkiDer.subarray(0, ML_DSA_87_SPKI_HEADER.byteLength), ML_DSA_87_SPKI_HEADER)
  ) {
    throw new EnvelopeCryptoError(
      "mldsa87_spki_invalid",
      "Expected a 2,614-byte ML-DSA-87 SubjectPublicKeyInfo DER payload."
    );
  }
  return spkiDer.slice(ML_DSA_87_SPKI_HEADER.byteLength);
}

/** Wraps a raw 2,592-byte ML-DSA-87 public key into a 2,614-byte ASN.1 SPKI DER structure. */
export function encodeMlDsa87PublicKeyToSpki(rawPublicKey: Uint8Array): Uint8Array {
  if (!(rawPublicKey instanceof Uint8Array) || rawPublicKey.byteLength !== ML_DSA_87_PUBLIC_KEY_BYTES) {
    throw new EnvelopeCryptoError(
      "mldsa87_public_key_length_invalid",
      "Expected a raw 2,592-byte ML-DSA-87 public key."
    );
  }
  const spki = new Uint8Array(ML_DSA_87_SPKI_DER_BYTES);
  spki.set(ML_DSA_87_SPKI_HEADER, 0);
  spki.set(rawPublicKey, ML_DSA_87_SPKI_HEADER.byteLength);
  return spki;
}

/** Wraps a 32-byte ML-DSA-87 seed into a 54-byte ASN.1 PKCS#8 seed-form DER structure. */
export function encodeMlDsa87SeedToPkcs8(seed: Uint8Array): Uint8Array {
  if (!(seed instanceof Uint8Array) || seed.byteLength !== ML_DSA_87_SEED_BYTES) {
    throw new EnvelopeCryptoError(
      "mldsa87_seed_length_invalid",
      "Expected a 32-byte ML-DSA-87 private seed."
    );
  }
  const pkcs8 = new Uint8Array(ML_DSA_87_PKCS8_SEED_DER_BYTES);
  pkcs8.set(ML_DSA_87_PKCS8_SEED_HEADER, 0);
  pkcs8.set(seed, ML_DSA_87_PKCS8_SEED_HEADER.byteLength);
  return pkcs8;
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isWellFormedUnicode(value: string): boolean {
  const candidate = value as unknown as { isWellFormed?: () => boolean };
  if (typeof candidate.isWellFormed === "function") {
    return candidate.isWellFormed();
  }
  return !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u.test(value);
}

function compareUtf16CodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function jcsSerialize(value: unknown, active: WeakSet<object>, depth: number): string {
  if (depth > 64) {
    throw new EnvelopeCryptoError("jcs_max_depth_exceeded", "JCS value exceeds maximum nesting depth.");
  }
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new EnvelopeCryptoError(
        "jcs_unsafe_number",
        "RFC 8785 JCS envelope profile permits IEEE-754 safe integers only."
      );
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (typeof value === "string") {
    if (!isWellFormedUnicode(value)) {
      throw new EnvelopeCryptoError(
        "jcs_ill_formed_string",
        "JCS strings must be well-formed UTF-16 without unpaired surrogates."
      );
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (active.has(value)) {
      throw new EnvelopeCryptoError("jcs_cyclic_value", "Cyclic array cannot be JCS-canonicalized.");
    }
    active.add(value);
    try {
      const items = value.map((item) => {
        if (item === undefined) {
          throw new EnvelopeCryptoError("jcs_undefined_array_element", "Array elements in JCS must not be undefined.");
        }
        return jcsSerialize(item, active, depth + 1);
      });
      return `[${items.join(",")}]`;
    } finally {
      active.delete(value);
    }
  }
  if (isPlainJsonObject(value)) {
    if (active.has(value)) {
      throw new EnvelopeCryptoError("jcs_cyclic_value", "Cyclic object cannot be JCS-canonicalized.");
    }
    active.add(value);
    try {
      const keys = Object.keys(value).sort(compareUtf16CodeUnits);
      const parts: string[] = [];
      for (const key of keys) {
        if (!isWellFormedUnicode(key)) {
          throw new EnvelopeCryptoError(
            "jcs_ill_formed_string",
            "JCS object property names must be well-formed UTF-16."
          );
        }
        const member = value[key];
        if (member === undefined) continue;
        parts.push(`${JSON.stringify(key)}:${jcsSerialize(member, active, depth + 1)}`);
      }
      return `{${parts.join(",")}}`;
    } finally {
      active.delete(value);
    }
  }
  throw new EnvelopeCryptoError(
    "jcs_unsupported_type",
    `Value of type ${typeof value} is not admitted by the strict JCS profile.`
  );
}

/**
 * Canonicalizes a JSON value using RFC 8785 JCS restricted to safe integers
 * (`Number.isSafeInteger`). Rejects floats, `NaN`, `Infinity`, lone surrogates,
 * non-plain objects, and cyclic graphs.
 */
export function jcsCanonicalize(value: unknown): string {
  return jcsSerialize(value, new WeakSet<object>(), 0);
}

/**
 * Parses a raw JSON text string while rejecting duplicate object keys, non-safe-integer
 * numbers, lone surrogates, excessive nesting, or payloads exceeding `maxBytes`.
 */
export function parseStrictEnvelopeJson(
  jsonText: string,
  maxBytes: number = ENVELOPE_MAX_SERIALIZED_BYTES
): unknown {
  if (typeof jsonText !== "string" || !isWellFormedUnicode(jsonText)) {
    throw new EnvelopeCryptoError("json_invalid_text", "Envelope JSON must be a well-formed string.");
  }
  const encodedBytes = textEncoder.encode(jsonText);
  if (encodedBytes.byteLength === 0 || encodedBytes.byteLength > maxBytes) {
    throw new EnvelopeCryptoError("json_byte_budget_exceeded", "Envelope JSON exceeds its byte budget.");
  }

  let cursor = 0;
  const length = jsonText.length;

  function skipWhitespace(): void {
    while (cursor < length) {
      const ch = jsonText.charCodeAt(cursor);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        cursor += 1;
      } else {
        break;
      }
    }
  }

  function parseStringToken(): string {
    const start = cursor;
    if (jsonText.charCodeAt(cursor) !== 0x22) {
      throw new EnvelopeCryptoError("json_syntax_error", "Expected JSON string.");
    }
    cursor += 1;
    while (cursor < length) {
      const ch = jsonText.charCodeAt(cursor);
      if (ch === 0x22) {
        cursor += 1;
        let parsed: unknown;
        try {
          parsed = JSON.parse(jsonText.slice(start, cursor));
        } catch {
          throw new EnvelopeCryptoError("json_syntax_error", "Malformed JSON string token.");
        }
        if (typeof parsed !== "string" || !isWellFormedUnicode(parsed)) {
          throw new EnvelopeCryptoError("jcs_ill_formed_string", "JSON string contains unpaired surrogate.");
        }
        return parsed;
      }
      if (ch === 0x5c) {
        cursor += 2;
        continue;
      }
      if (ch < 0x20) {
        throw new EnvelopeCryptoError("json_syntax_error", "Unescaped control character in JSON string.");
      }
      cursor += 1;
    }
    throw new EnvelopeCryptoError("json_syntax_error", "Unterminated JSON string.");
  }

  function parseValue(depth: number): unknown {
    if (depth > 64) {
      throw new EnvelopeCryptoError("jcs_max_depth_exceeded", "Envelope JSON exceeds maximum nesting depth.");
    }
    skipWhitespace();
    if (cursor >= length) {
      throw new EnvelopeCryptoError("json_syntax_error", "Unexpected end of JSON input.");
    }
    const ch = jsonText.charCodeAt(cursor);
    if (ch === 0x7b) {
      cursor += 1;
      skipWhitespace();
      const obj: Record<string, unknown> = {};
      const seenKeys = new Set<string>();
      if (cursor < length && jsonText.charCodeAt(cursor) === 0x7d) {
        cursor += 1;
        return obj;
      }
      while (cursor < length) {
        skipWhitespace();
        const key = parseStringToken();
        if (seenKeys.has(key)) {
          throw new EnvelopeCryptoError("json_duplicate_key", `Duplicate JSON key rejected: ${key}`);
        }
        seenKeys.add(key);
        skipWhitespace();
        if (jsonText.charCodeAt(cursor) !== 0x3a) {
          throw new EnvelopeCryptoError("json_syntax_error", "Expected ':' after JSON key.");
        }
        cursor += 1;
        const val = parseValue(depth + 1);
        Object.defineProperty(obj, key, {
          value: val,
          enumerable: true,
          configurable: true,
          writable: true
        });
        skipWhitespace();
        const sep = jsonText.charCodeAt(cursor);
        if (sep === 0x7d) {
          cursor += 1;
          return obj;
        }
        if (sep !== 0x2c) {
          throw new EnvelopeCryptoError("json_syntax_error", "Expected ',' or '}' in JSON object.");
        }
        cursor += 1;
      }
      throw new EnvelopeCryptoError("json_syntax_error", "Unterminated JSON object.");
    }
    if (ch === 0x5b) {
      cursor += 1;
      skipWhitespace();
      const arr: unknown[] = [];
      if (cursor < length && jsonText.charCodeAt(cursor) === 0x5d) {
        cursor += 1;
        return arr;
      }
      while (cursor < length) {
        arr.push(parseValue(depth + 1));
        skipWhitespace();
        const sep = jsonText.charCodeAt(cursor);
        if (sep === 0x5d) {
          cursor += 1;
          return arr;
        }
        if (sep !== 0x2c) {
          throw new EnvelopeCryptoError("json_syntax_error", "Expected ',' or ']' in JSON array.");
        }
        cursor += 1;
      }
      throw new EnvelopeCryptoError("json_syntax_error", "Unterminated JSON array.");
    }
    if (ch === 0x22) {
      return parseStringToken();
    }
    if (jsonText.startsWith("true", cursor)) {
      cursor += 4;
      return true;
    }
    if (jsonText.startsWith("false", cursor)) {
      cursor += 5;
      return false;
    }
    if (jsonText.startsWith("null", cursor)) {
      cursor += 4;
      return null;
    }
    // Number token: enforce strict integer grammar (no fraction/exponent).
    const numMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u.exec(jsonText.slice(cursor));
    if (!numMatch) {
      throw new EnvelopeCryptoError("json_syntax_error", "Unexpected token in JSON.");
    }
    const rawNumber = numMatch[0];
    cursor += rawNumber.length;
    if (/[.eE]/u.test(rawNumber)) {
      throw new EnvelopeCryptoError(
        "jcs_unsafe_number",
        "Floating-point or exponential numbers are forbidden in signed envelopes."
      );
    }
    const parsedNum = Number(rawNumber);
    if (!Number.isSafeInteger(parsedNum)) {
      throw new EnvelopeCryptoError("jcs_unsafe_number", "Integer exceeds IEEE-754 safe integer range.");
    }
    return Object.is(parsedNum, -0) ? 0 : parsedNum;
  }

  const root = parseValue(0);
  skipWhitespace();
  if (cursor !== length) {
    throw new EnvelopeCryptoError("json_syntax_error", "Trailing characters after JSON document.");
  }
  return root;
}

/**
 * Extracts `envelope_core` by copying every defined own property of the top-level
 * envelope except `signatures` (`cryptoSuite` and `v` remain inside `envelope_core`).
 */
export function extractEnvelopeCore(envelope: unknown): Readonly<Record<string, unknown>> {
  if (!isPlainJsonObject(envelope)) {
    throw new EnvelopeCryptoError("envelope_not_object", "Signed envelope must be a plain JSON object.");
  }
  const core: Record<string, unknown> = {};
  for (const key of Object.keys(envelope)) {
    if (key === "signatures") continue;
    const val = envelope[key];
    if (val !== undefined) {
      Object.defineProperty(core, key, {
        value: val,
        enumerable: true,
        configurable: false,
        writable: false
      });
    }
  }
  return Object.freeze(core);
}

/**
 * Computes canonical domain-separated signing bytes:
 * `UTF-8("<domain>\0" + RFC8785_JCS(envelope_core))`.
 */
export function encodeEnvelopeSigningInput(
  domain: string,
  envelopeOrCore: unknown,
  options: { readonly stripSignatures?: boolean } = {}
): {
  readonly core: Readonly<Record<string, unknown>>;
  readonly canonicalCoreJson: string;
  readonly signingInput: Uint8Array;
} {
  if (typeof domain !== "string" || !ENVELOPE_DOMAIN_SEPARATOR_PATTERN.test(domain)) {
    throw new EnvelopeCryptoError(
      "envelope_domain_invalid",
      "Domain separator must be a non-empty ASCII identifier terminated by a single NUL byte."
    );
  }
  if (!isPlainJsonObject(envelopeOrCore)) {
    throw new EnvelopeCryptoError("envelope_not_object", "Envelope core must be a plain JSON object.");
  }
  const stripSignatures = options.stripSignatures !== false;
  const core = stripSignatures ? extractEnvelopeCore(envelopeOrCore) : Object.freeze({ ...envelopeOrCore });
  const canonicalCoreJson = jcsCanonicalize(core);
  const signingInput = textEncoder.encode(`${domain}${canonicalCoreJson}`);
  return { core, canonicalCoreJson, signingInput };
}

const SIGNATURE_ENTRY_KEYS = new Set(["alg", "keyId", "pubkey", "sig"]);

export function assertSignatureEntryStructure(value: unknown): EnvelopeSignatureEntry {
  if (!isPlainJsonObject(value)) {
    throw new EnvelopeCryptoError("signature_entry_not_object", "Signature entry must be a plain JSON object.");
  }
  for (const key of Object.keys(value)) {
    if (!SIGNATURE_ENTRY_KEYS.has(key)) {
      throw new EnvelopeCryptoError("signature_entry_unknown_field", `Unknown signature entry field: ${key}`);
    }
  }
  if (typeof value.alg !== "string" || !SIGNATURE_ALGORITHM_ID_PATTERN.test(value.alg)) {
    throw new EnvelopeCryptoError("signature_alg_invalid", "Signature entry alg is invalid.");
  }
  if (typeof value.keyId !== "string" || !SIGNATURE_KEY_ID_PATTERN.test(value.keyId)) {
    throw new EnvelopeCryptoError("signature_key_id_invalid", "Signature entry keyId is invalid.");
  }
  if (typeof value.pubkey !== "string" || value.pubkey.length === 0) {
    throw new EnvelopeCryptoError("signature_pubkey_invalid", "Signature entry pubkey must be a Base64 string.");
  }
  if (typeof value.sig !== "string" || value.sig.length === 0) {
    throw new EnvelopeCryptoError("signature_value_invalid", "Signature entry sig must be a Base64 string.");
  }
  return Object.freeze({
    alg: value.alg,
    keyId: value.keyId,
    pubkey: value.pubkey,
    sig: value.sig
  });
}

const SUITE_REQUIRED_ALGORITHMS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  [PQ_CRYPTO_SUITE_MLDSA87_V1]: Object.freeze([SIGNATURE_ALG_ML_DSA_87]),
  [HYBRID_CRYPTO_SUITE_MLDSA87_ED25519_V1]: Object.freeze([SIGNATURE_ALG_ML_DSA_87, "ed25519"]),
  [HYBRID_CRYPTO_SUITE_MLDSA87_P384_V1]: Object.freeze([SIGNATURE_ALG_ML_DSA_87, "p-384"])
});

interface WasmVerifierExports {
  readonly memory: WebAssembly.Memory;
  readonly mldsa87_pubkey_ptr: () => number;
  readonly mldsa87_signature_ptr: () => number;
  readonly mldsa87_prepare_message: (len: number) => number;
  readonly mldsa87_verify: (len: number) => number;
}

export type WasmModuleSource =
  | WebAssembly.Module
  | Uint8Array
  | ArrayBuffer
  | (() => WebAssembly.Module | Uint8Array | ArrayBuffer);

function resolveWasmExportsFactory(source: WasmModuleSource): () => WasmVerifierExports {
  let cachedExports: WasmVerifierExports | null = null;
  return () => {
    if (cachedExports) return cachedExports;
    const resolved = typeof source === "function" ? source() : source;
    const wasmModule =
      resolved instanceof WebAssembly.Module
        ? resolved
        : new WebAssembly.Module(resolved as BufferSource);
    const instance = new WebAssembly.Instance(wasmModule, {});
    cachedExports = instance.exports as unknown as WasmVerifierExports;
    return cachedExports;
  };
}

export interface BoundMlDsa87Crypto {
  readonly verifyMlDsa87: (publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array) => boolean;
  readonly verifyEnvelopeSync: (envelope: unknown, options: VerifyEnvelopeSyncOptions) => EnvelopeVerificationResult;
  readonly verifyEnvelope: (envelope: unknown, options: VerifyEnvelopeOptions) => Promise<EnvelopeVerificationResult>;
}

interface ParsedEnvelopePrecheck {
  readonly cryptoSuite: string;
  readonly requiredAlgorithms: readonly string[];
  readonly verifiers: Readonly<Record<string, CustomAlgorithmVerifier>>;
  readonly core: Readonly<Record<string, unknown>>;
  readonly canonicalCoreJson: string;
  readonly signingInput: Uint8Array;
  readonly decodedEntries: readonly {
    readonly alg: string;
    readonly keyId: string;
    readonly presentedPubkeyBytes: Uint8Array;
    readonly signatureBytes: Uint8Array;
    readonly verifier: CustomAlgorithmVerifier;
  }[];
  readonly requireAllEntriesPinned: boolean;
}

function normalizePinnedKeyBytes(
  pinned: PinnedPublicKeyValue,
  expectedByteLength: number
): { ok: true; bytes: Uint8Array } | { ok: false; kind: "unpinned" | "malformed" } {
  if (pinned === null || pinned === undefined) {
    return { ok: false, kind: "unpinned" };
  }
  if (pinned instanceof Uint8Array) {
    if (pinned.byteLength !== expectedByteLength) {
      return { ok: false, kind: "malformed" };
    }
    return { ok: true, bytes: pinned };
  }
  if (typeof pinned === "string") {
    const decoded = decodeStrictStandardBase64(pinned, expectedByteLength);
    if (!decoded) {
      return { ok: false, kind: "malformed" };
    }
    return { ok: true, bytes: decoded };
  }
  return { ok: false, kind: "malformed" };
}

function precheckEnvelope(
  envelope: unknown,
  options: VerifyEnvelopeBaseOptions,
  mlDsa87Verifier: CustomAlgorithmVerifier
): { ok: true; precheck: ParsedEnvelopePrecheck } | { ok: false; failure: EnvelopeVerificationResult } {
  const fail = (code: string, reason: string): { ok: false; failure: EnvelopeVerificationResult } => ({
    ok: false,
    failure: { ok: false, code, reason }
  });

  if (!isPlainJsonObject(envelope)) {
    return fail("envelope_not_object", "Envelope must be a plain JSON object.");
  }

  const maxBytes = options.maxSerializedBytes ?? ENVELOPE_MAX_SERIALIZED_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 256) {
    return fail("verifier_budget_invalid", "maxSerializedBytes configuration is invalid.");
  }

  const allowedSuites = options.allowedCryptoSuites ?? ACTIVE_CRYPTO_SUITES;
  if (!Array.isArray(allowedSuites) || allowedSuites.length === 0) {
    return fail("verifier_policy_invalid", "allowedCryptoSuites must not be empty.");
  }

  const cryptoSuite = envelope.cryptoSuite;
  if (typeof cryptoSuite !== "string" || !allowedSuites.includes(cryptoSuite)) {
    return fail("crypto_suite_disallowed", "Envelope cryptoSuite is missing or not allowed by policy.");
  }

  const expectedVersion = options.expectedVersion === undefined ? ENVELOPE_VERSION_V2 : options.expectedVersion;
  if (expectedVersion !== null && envelope.v !== expectedVersion) {
    return fail("envelope_version_mismatch", `Envelope version must equal ${expectedVersion}.`);
  }

  const suiteRequired = SUITE_REQUIRED_ALGORITHMS[cryptoSuite];
  if (!suiteRequired || suiteRequired.length === 0) {
    return fail("crypto_suite_unknown", "Envelope cryptoSuite has no registered algorithm profile.");
  }

  const requiredAlgorithms = options.requiredAlgorithms ?? suiteRequired;
  if (!Array.isArray(requiredAlgorithms) || requiredAlgorithms.length === 0) {
    return fail("verifier_policy_invalid", "requiredAlgorithms must not be empty.");
  }
  for (const suiteAlg of suiteRequired) {
    if (!requiredAlgorithms.includes(suiteAlg)) {
      return fail(
        "verifier_policy_downgrade_rejected",
        `requiredAlgorithms cannot omit ${suiteAlg} required by ${cryptoSuite}.`
      );
    }
  }

  const verifiers: Record<string, CustomAlgorithmVerifier> = {
    ...(options.extraAlgorithmVerifiers ?? {}),
    [SIGNATURE_ALG_ML_DSA_87]: mlDsa87Verifier
  };

  for (const reqAlg of requiredAlgorithms) {
    if (!Object.hasOwn(verifiers, reqAlg)) {
      return fail("algorithm_verifier_unavailable", `No verifier registered for required algorithm ${reqAlg}.`);
    }
  }

  if (!Array.isArray(envelope.signatures)) {
    return fail("signatures_not_array", "Envelope signatures must be an array.");
  }
  if (
    envelope.signatures.length < MIN_ENVELOPE_SIGNATURES ||
    envelope.signatures.length > MAX_ENVELOPE_SIGNATURES
  ) {
    return fail(
      "signatures_count_out_of_bounds",
      `Envelope signatures must contain between ${MIN_ENVELOPE_SIGNATURES} and ${MAX_ENVELOPE_SIGNATURES} entries.`
    );
  }

  if (options.allowedCoreKeys) {
    const allowedSet = new Set(options.allowedCoreKeys);
    for (const key of Object.keys(envelope)) {
      if (key === "signatures") continue;
      if (!allowedSet.has(key)) {
        return fail("envelope_unknown_field", `Unknown envelope core field: ${key}`);
      }
    }
  }

  let encodedSigning: {
    readonly core: Readonly<Record<string, unknown>>;
    readonly canonicalCoreJson: string;
    readonly signingInput: Uint8Array;
  };
  try {
    encodedSigning = encodeEnvelopeSigningInput(options.domain, envelope, { stripSignatures: true });
  } catch (error) {
    if (error instanceof EnvelopeCryptoError) {
      return fail(error.code, error.message);
    }
    return fail("envelope_canonicalization_failed", "Failed to canonicalize envelope core.");
  }

  // Enforce total serialized byte budget over canonical core + signatures.
  let estimatedSerializedBytes = encodedSigning.signingInput.byteLength;
  const requiredSet = new Set(requiredAlgorithms);
  const seenPairs = new Set<string>();
  const decodedEntries: Array<{
    readonly alg: string;
    readonly keyId: string;
    readonly presentedPubkeyBytes: Uint8Array;
    readonly signatureBytes: Uint8Array;
    readonly verifier: CustomAlgorithmVerifier;
  }> = [];

  for (const rawEntry of envelope.signatures) {
    let entry: EnvelopeSignatureEntry;
    try {
      entry = assertSignatureEntryStructure(rawEntry);
    } catch (error) {
      if (error instanceof EnvelopeCryptoError) {
        return fail(error.code, error.message);
      }
      return fail("signature_entry_invalid", "Malformed signature entry.");
    }

    if (!requiredSet.has(entry.alg)) {
      return fail(
        "disallowed_signature_algorithm",
        `Signature algorithm ${entry.alg} is not permitted under the active policy.`
      );
    }

    const pairKey = `${entry.alg}\0${entry.keyId}`;
    if (seenPairs.has(pairKey)) {
      return fail("duplicate_signature_key_pair", `Duplicate (alg, keyId) in signatures: (${entry.alg}, ${entry.keyId}).`);
    }
    seenPairs.add(pairKey);

    const verifier = verifiers[entry.alg]!;
    if (entry.alg === SIGNATURE_ALG_ML_DSA_87) {
      if (entry.pubkey.length !== ML_DSA_87_PUBLIC_KEY_BASE64_CHARS) {
        return fail("mldsa87_pubkey_encoding_invalid", "ML-DSA-87 pubkey must be 3,456 standard Base64 characters.");
      }
      if (entry.sig.length !== ML_DSA_87_SIGNATURE_BASE64_CHARS) {
        return fail("mldsa87_signature_encoding_invalid", "ML-DSA-87 sig must be 6,172 standard Base64 characters.");
      }
    }

    const presentedPubkeyBytes = decodeStrictStandardBase64(entry.pubkey, verifier.publicKeyBytes);
    if (!presentedPubkeyBytes) {
      return fail("signature_pubkey_encoding_invalid", "Signature entry pubkey failed strict Base64 decoding.");
    }
    const signatureBytes = decodeStrictStandardBase64(entry.sig, verifier.signatureBytes);
    if (!signatureBytes) {
      return fail("signature_encoding_invalid", "Signature entry sig failed strict Base64 decoding.");
    }

    estimatedSerializedBytes += entry.alg.length + entry.keyId.length + entry.pubkey.length + entry.sig.length + 64;
    if (estimatedSerializedBytes > maxBytes) {
      return fail("envelope_byte_budget_exceeded", "Signed envelope exceeds maximum serialized byte budget.");
    }

    decodedEntries.push({
      alg: entry.alg,
      keyId: entry.keyId,
      presentedPubkeyBytes,
      signatureBytes,
      verifier
    });
  }

  return {
    ok: true,
    precheck: {
      cryptoSuite,
      requiredAlgorithms,
      verifiers,
      core: encodedSigning.core,
      canonicalCoreJson: encodedSigning.canonicalCoreJson,
      signingInput: encodedSigning.signingInput,
      decodedEntries,
      requireAllEntriesPinned: options.requireAllEntriesPinned === true
    }
  };
}

function evaluateDecodedEntries(
  precheck: ParsedEnvelopePrecheck,
  pinnedResults: readonly PinnedPublicKeyValue[]
): EnvelopeVerificationResult {
  const fail = (code: string, reason: string): EnvelopeVerificationResult => ({
    ok: false,
    code,
    reason
  });

  const satisfiedAlgorithms = new Set<string>();
  const verifiedSignatures: VerifiedSignatureMatch[] = [];

  for (let i = 0; i < precheck.decodedEntries.length; i += 1) {
    const entry = precheck.decodedEntries[i]!;
    const pinnedNormalized = normalizePinnedKeyBytes(pinnedResults[i], entry.verifier.publicKeyBytes);
    if (!pinnedNormalized.ok) {
      if (pinnedNormalized.kind === "malformed") {
        return fail("pinned_public_key_invalid", `Caller-pinned public key for (${entry.alg}, ${entry.keyId}) is malformed.`);
      }
      if (precheck.requireAllEntriesPinned) {
        return fail("unpinned_key_id", `Signature keyId ${entry.keyId} is not pinned.`);
      }
      continue;
    }

    if (!constantTimeBytesEqual(entry.presentedPubkeyBytes, pinnedNormalized.bytes)) {
      return fail(
        "pinned_public_key_mismatch",
        `Envelope pubkey for (${entry.alg}, ${entry.keyId}) does not match pinned key.`
      );
    }

    const verified = entry.verifier.verify(
      pinnedNormalized.bytes,
      precheck.signingInput,
      entry.signatureBytes
    );
    if (!verified) {
      return fail(
        "signature_verification_failed",
        `Cryptographic signature verification failed for (${entry.alg}, ${entry.keyId}).`
      );
    }

    satisfiedAlgorithms.add(entry.alg);
    verifiedSignatures.push(
      Object.freeze({
        alg: entry.alg,
        keyId: entry.keyId,
        publicKeyBytes: pinnedNormalized.bytes.slice()
      })
    );
  }

  for (const requiredAlg of precheck.requiredAlgorithms) {
    if (!satisfiedAlgorithms.has(requiredAlg)) {
      return fail(
        "missing_required_algorithm_signature",
        `No pinned verified signature satisfied required algorithm ${requiredAlg}.`
      );
    }
  }

  return Object.freeze({
    ok: true,
    cryptoSuite: precheck.cryptoSuite,
    core: precheck.core,
    canonicalCoreJson: precheck.canonicalCoreJson,
    signingInput: precheck.signingInput,
    verifiedSignatures: Object.freeze(verifiedSignatures)
  });
}

/** Binds a precompiled or byte-backed `ML-DSA-87` WebAssembly verifier module to the envelope API. */
export function createBoundMlDsa87Crypto(wasmSource: WasmModuleSource): BoundMlDsa87Crypto {
  const getExports = resolveWasmExportsFactory(wasmSource);

  function verifyMlDsa87(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
    if (
      !(publicKey instanceof Uint8Array) ||
      !(message instanceof Uint8Array) ||
      !(signature instanceof Uint8Array) ||
      publicKey.byteLength !== ML_DSA_87_PUBLIC_KEY_BYTES ||
      signature.byteLength !== ML_DSA_87_SIGNATURE_BYTES ||
      message.byteLength > ML_DSA_87_MAX_MESSAGE_BYTES
    ) {
      return false;
    }
    try {
      const wasm = getExports();
      // Prepare message buffer first so any linear-memory growth settles before viewing memory.buffer.
      const msgPtr = wasm.mldsa87_prepare_message(message.byteLength);
      if (msgPtr === 0) return false;
      const pubPtr = wasm.mldsa87_pubkey_ptr();
      const sigPtr = wasm.mldsa87_signature_ptr();
      const buffer = wasm.memory.buffer;
      new Uint8Array(buffer, pubPtr, ML_DSA_87_PUBLIC_KEY_BYTES).set(publicKey);
      new Uint8Array(buffer, sigPtr, ML_DSA_87_SIGNATURE_BYTES).set(signature);
      if (message.byteLength > 0) {
        new Uint8Array(buffer, msgPtr, message.byteLength).set(message);
      }
      return wasm.mldsa87_verify(message.byteLength) === 1;
    } catch {
      return false;
    }
  }

  const mlDsa87CustomVerifier: CustomAlgorithmVerifier = Object.freeze({
    publicKeyBytes: ML_DSA_87_PUBLIC_KEY_BYTES,
    signatureBytes: ML_DSA_87_SIGNATURE_BYTES,
    verify: verifyMlDsa87
  });

  function verifyEnvelopeSync(
    envelope: unknown,
    options: VerifyEnvelopeSyncOptions
  ): EnvelopeVerificationResult {
    if (typeof options?.resolvePinnedKey !== "function") {
      return { ok: false, code: "verifier_policy_invalid", reason: "resolvePinnedKey callback is required." };
    }
    const checked = precheckEnvelope(envelope, options, mlDsa87CustomVerifier);
    if (!checked.ok) return checked.failure;
    const pinnedResults: PinnedPublicKeyValue[] = [];
    try {
      for (const entry of checked.precheck.decodedEntries) {
        pinnedResults.push(options.resolvePinnedKey({ alg: entry.alg, keyId: entry.keyId }));
      }
    } catch {
      return { ok: false, code: "pinned_key_resolver_failed", reason: "Pinned public key lookup threw an error." };
    }
    return evaluateDecodedEntries(checked.precheck, pinnedResults);
  }

  async function verifyEnvelope(
    envelope: unknown,
    options: VerifyEnvelopeOptions
  ): Promise<EnvelopeVerificationResult> {
    if (typeof options?.resolvePinnedKey !== "function") {
      return { ok: false, code: "verifier_policy_invalid", reason: "resolvePinnedKey callback is required." };
    }
    const checked = precheckEnvelope(envelope, options, mlDsa87CustomVerifier);
    if (!checked.ok) return checked.failure;
    const pinnedResults: PinnedPublicKeyValue[] = [];
    try {
      for (const entry of checked.precheck.decodedEntries) {
        pinnedResults.push(await options.resolvePinnedKey({ alg: entry.alg, keyId: entry.keyId }));
      }
    } catch {
      return { ok: false, code: "pinned_key_resolver_failed", reason: "Pinned public key lookup rejected." };
    }
    return evaluateDecodedEntries(checked.precheck, pinnedResults);
  }

  return Object.freeze({
    verifyMlDsa87,
    verifyEnvelopeSync,
    verifyEnvelope
  });
}
