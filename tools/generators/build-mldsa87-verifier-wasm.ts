#!/usr/bin/env node
/**
 * Reproducible safe-Rust `ML-DSA-87` WebAssembly verifier builder and validator.
 *
 * Usage:
 *   node --conditions=source tools/generators/build-mldsa87-verifier-wasm.ts
 *   node --conditions=source tools/generators/build-mldsa87-verifier-wasm.ts --check
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const crateDir = path.join(repoRoot, "tools/crypto/mldsa87-verifier-wasm");
const outputWasmPath = path.join(repoRoot, "packages/contracts/src/crypto/mldsa87_verifier.wasm");

const EXPECTED_FUNCTION_EXPORTS = Object.freeze([
  { suffix: "18mldsa87_pubkey_ptr", exportedName: "mldsa87_pubkey_ptr" },
  { suffix: "21mldsa87_signature_ptr", exportedName: "mldsa87_signature_ptr" },
  { suffix: "23mldsa87_prepare_message", exportedName: "mldsa87_prepare_message" },
  { suffix: "14mldsa87_verify", exportedName: "mldsa87_verify" }
]);

const EXPECTED_FINAL_EXPORTS = Object.freeze([
  "memory",
  "mldsa87_prepare_message",
  "mldsa87_pubkey_ptr",
  "mldsa87_signature_ptr",
  "mldsa87_verify"
]);

function readUleb128(bytes: Uint8Array, offset: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let cursor = offset;
  while (cursor < bytes.length) {
    const byte = bytes[cursor]!;
    cursor += 1;
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result >>> 0, next: cursor };
    }
    shift += 7;
    if (shift > 35) {
      throw new Error("Invalid ULEB128 in WebAssembly binary");
    }
  }
  throw new Error("Truncated ULEB128 in WebAssembly binary");
}

function encodeUleb128(value: number): Uint8Array {
  const out: number[] = [];
  let remaining = value >>> 0;
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining !== 0) byte |= 0x80;
    out.push(byte);
  } while (remaining !== 0);
  return Uint8Array.from(out);
}

function encodeWasmString(text: string): Uint8Array {
  const utf8 = new TextEncoder().encode(text);
  const len = encodeUleb128(utf8.length);
  const out = new Uint8Array(len.length + utf8.length);
  out.set(len, 0);
  out.set(utf8, len.length);
  return out;
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Rewrites WebAssembly Export Section (ID 7) so `#![forbid(unsafe_code)]` Rust
 * v0-mangled export symbols become canonical `mldsa87_*` exports, and strips
 * non-deterministic custom metadata sections (ID 0, e.g. `.producers`).
 */
function canonicalizeWasmBinary(rawBytes: Uint8Array): Uint8Array {
  if (
    rawBytes.length < 8 ||
    rawBytes[0] !== 0x00 ||
    rawBytes[1] !== 0x61 ||
    rawBytes[2] !== 0x73 ||
    rawBytes[3] !== 0x6d ||
    rawBytes[4] !== 0x01 ||
    rawBytes[5] !== 0x00 ||
    rawBytes[6] !== 0x00 ||
    rawBytes[7] !== 0x00
  ) {
    throw new Error("Invalid WebAssembly header");
  }

  const decoder = new TextDecoder();
  const outChunks: Uint8Array[] = [rawBytes.subarray(0, 8)];
  let cursor = 8;

  while (cursor < rawBytes.length) {
    const sectionId = rawBytes[cursor]!;
    const { value: sectionLen, next: payloadStart } = readUleb128(rawBytes, cursor + 1);
    const payloadEnd = payloadStart + sectionLen;
    if (payloadEnd > rawBytes.length) {
      throw new Error("Truncated WebAssembly section");
    }
    const payload = rawBytes.subarray(payloadStart, payloadEnd);
    cursor = payloadEnd;

    if (sectionId === 0) {
      // Strip custom sections (.producers, name, etc.) for size & host-independent determinism.
      continue;
    }

    if (sectionId !== 7) {
      outChunks.push(Uint8Array.of(sectionId), encodeUleb128(payload.length), payload);
      continue;
    }

    // Rewrite Section 7 (Export section).
    let p = 0;
    const { value: exportCount, next: afterCount } = readUleb128(payload, p);
    p = afterCount;
    const keptExports: Array<{ name: string; kind: number; index: number }> = [];

    for (let i = 0; i < exportCount; i += 1) {
      const { value: nameLen, next: nameStart } = readUleb128(payload, p);
      const nameEnd = nameStart + nameLen;
      const rawName = decoder.decode(payload.subarray(nameStart, nameEnd));
      const kind = payload[nameEnd]!;
      const { value: index, next: afterIndex } = readUleb128(payload, nameEnd + 1);
      p = afterIndex;

      if (rawName === "memory" && kind === 0x02) {
        keptExports.push({ name: "memory", kind, index });
        continue;
      }
      const mapped = EXPECTED_FUNCTION_EXPORTS.find(
        (item) => rawName === item.exportedName || rawName.endsWith(item.suffix)
      );
      if (mapped && kind === 0x00) {
        keptExports.push({ name: mapped.exportedName, kind, index });
      }
    }

    keptExports.sort((a, b) => a.name.localeCompare(b.name));
    const entryChunks: Uint8Array[] = [encodeUleb128(keptExports.length)];
    for (const entry of keptExports) {
      entryChunks.push(
        encodeWasmString(entry.name),
        Uint8Array.of(entry.kind),
        encodeUleb128(entry.index)
      );
    }
    const newPayload = concatBytes(entryChunks);
    outChunks.push(Uint8Array.of(7), encodeUleb128(newPayload.length), newPayload);
  }

  return concatBytes(outChunks);
}

function validateCompiledWasmArtifact(wasmBytes: Uint8Array): {
  byteLength: number;
  sha256: string;
} {
  assert.ok(wasmBytes.byteLength > 8_192 && wasmBytes.byteLength < 131_072, "unexpected_wasm_size");
  const mod = new WebAssembly.Module(wasmBytes as unknown as BufferSource);
  const imports = WebAssembly.Module.imports(mod);
  assert.deepEqual(imports, [], "wasm_verifier_must_have_zero_host_imports");

  const exportsList = WebAssembly.Module.exports(mod)
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(exportsList, [...EXPECTED_FINAL_EXPORTS], "wasm_verifier_exports_mismatch");

  // Ensure zero local machine path fragments exist anywhere in the binary.
  const latin1 = Buffer.from(wasmBytes).toString("latin1");
  const home = os.homedir();
  if (home && home.length >= 4) {
    assert.equal(latin1.includes(home), false, "wasm_contains_local_home_path");
  }
  const homeParent = home ? path.dirname(home) : "";
  if (homeParent && homeParent.length >= 4) {
    assert.equal(latin1.includes(`${homeParent}/`), false, "wasm_contains_host_users_prefix");
  }

  // Instantiate and verify behavioral rejection of zeroed signature/key.
  const instance = new WebAssembly.Instance(mod, {});
  const exportsObj = instance.exports as {
    memory: WebAssembly.Memory;
    mldsa87_pubkey_ptr: () => number;
    mldsa87_signature_ptr: () => number;
    mldsa87_prepare_message: (len: number) => number;
    mldsa87_verify: (len: number) => number;
  };
  const pubPtr = exportsObj.mldsa87_pubkey_ptr();
  const sigPtr = exportsObj.mldsa87_signature_ptr();
  const msgPtr = exportsObj.mldsa87_prepare_message(16);
  assert.ok(pubPtr > 0 && sigPtr > 0 && msgPtr > 0, "wasm_scratch_pointers_must_be_nonzero");
  assert.equal(exportsObj.mldsa87_prepare_message(300_000), 0, "wasm_must_reject_oversized_message");
  new Uint8Array(exportsObj.memory.buffer, pubPtr, 2592).fill(0);
  new Uint8Array(exportsObj.memory.buffer, sigPtr, 4627).fill(0);
  new Uint8Array(exportsObj.memory.buffer, msgPtr, 16).fill(0x61);
  assert.equal(exportsObj.mldsa87_verify(16), 0, "wasm_must_reject_invalid_zero_signature");

  return {
    byteLength: wasmBytes.byteLength,
    sha256: createHash("sha256").update(wasmBytes).digest("hex")
  };
}

function buildFromRustCrate(): Uint8Array {
  const cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), ".cargo");
  const targetDir = path.join(repoRoot, "build", "wasm-mldsa87-target");
  const discoveryTargetDir = path.join(targetDir, "discovery");
  const slimTargetDir = path.join(targetDir, "slim");

  const remapFlags = [
    `--remap-path-prefix=${cargoHome}=/cargo`,
    `--remap-path-prefix=${repoRoot}=/workspace`,
    `--remap-path-prefix=${os.homedir()}=/home`
  ].join(" ");

  const offlineFlag = existsSync(path.join(crateDir, "Cargo.lock")) ? ["--offline"] : [];

  // Pass 1: discover exact v0-mangled symbol names for our 4 safe-Rust exported functions.
  execFileSync(
    "cargo",
    [
      "build",
      "--lib",
      ...offlineFlag,
      "--release",
      "--target",
      "wasm32-unknown-unknown",
      "--target-dir",
      discoveryTargetDir
    ],
    {
      cwd: crateDir,
      env: {
        ...process.env,
        RUSTFLAGS: `-C symbol-mangling-version=v0 -C link-arg=--export-dynamic ${remapFlags}`
      },
      stdio: "inherit"
    }
  );

  const discoveryWasmPath = path.join(
    discoveryTargetDir,
    "wasm32-unknown-unknown/release/meshrix_mldsa87_verifier_wasm.wasm"
  );
  const discoveryBytes = Buffer.from(execFileSync("cat", [discoveryWasmPath]));
  const discoveryMod = new WebAssembly.Module(discoveryBytes);
  const discoveredExports = WebAssembly.Module.exports(discoveryMod)
    .filter((entry) => entry.kind === "function")
    .map((entry) => entry.name);

  const exportLinkFlags = EXPECTED_FUNCTION_EXPORTS.map((expected) => {
    const match = discoveredExports.find(
      (name) => name.startsWith("_RNvCs") && name.endsWith(expected.suffix)
    );
    if (!match) {
      throw new Error(`Missing expected safe-Rust export symbol for ${expected.exportedName}`);
    }
    return `-C link-arg=--export=${match}`;
  }).join(" ");

  // Pass 2: LTO build exporting ONLY those 4 symbols + memory.
  execFileSync(
    "cargo",
    [
      "build",
      "--lib",
      ...offlineFlag,
      "--release",
      "--target",
      "wasm32-unknown-unknown",
      "--target-dir",
      slimTargetDir
    ],
    {
      cwd: crateDir,
      env: {
        ...process.env,
        RUSTFLAGS: `-C symbol-mangling-version=v0 ${exportLinkFlags} ${remapFlags}`
      },
      stdio: "inherit"
    }
  );

  const slimWasmPath = path.join(
    slimTargetDir,
    "wasm32-unknown-unknown/release/meshrix_mldsa87_verifier_wasm.wasm"
  );
  const rawSlimBytes = new Uint8Array(execFileSync("cat", [slimWasmPath]));
  return canonicalizeWasmBinary(rawSlimBytes);
}

async function main(): Promise<void> {
  const checkOnly = process.argv.includes("--check");
  if (checkOnly) {
    const committedBytes = new Uint8Array(await fs.readFile(outputWasmPath));
    const summary = validateCompiledWasmArtifact(committedBytes);
    process.stdout.write(`${JSON.stringify({ mode: "check", ok: true, ...summary })}\n`);
    return;
  }

  const canonicalWasm = buildFromRustCrate();
  const summary = validateCompiledWasmArtifact(canonicalWasm);
  await fs.mkdir(path.dirname(outputWasmPath), { recursive: true });
  await fs.writeFile(outputWasmPath, canonicalWasm);
  process.stdout.write(
    `${JSON.stringify({
      mode: "build",
      ok: true,
      output: path.relative(repoRoot, outputWasmPath).split(path.sep).join("/"),
      ...summary
    })}\n`
  );
}

await main();
