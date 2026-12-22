import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { disabledDeviceEnvironmentResult } from "../../../packages/protocols/mcp/adapter/gateway-installer/lib/cli/device-environment.ts";
import { candidateBaseUrls } from "../../../packages/protocols/mcp/adapter/gateway-installer/lib/cli/discovery.ts";
import {
  listFilesystemEntries
} from "../../../packages/protocols/mcp/adapter/gateway-installer/lib/cli/scan-local.ts";
import { summarizeMcpInstallerConvergenceReport } from "../../../tools/server-scripts/lib/mcp-installer-convergence-report.ts";

describe("portable MCP installer discovery", () => {
  it.each(["darwin", "win32", "linux"] as const)("reports explicit environment persistence disablement on %s", (platform) => {
    expect(disabledDeviceEnvironmentResult(platform)).toEqual({
      supported: platform !== "linux",
      persisted: false,
      reason: "disabled"
    });
  });

  it("rejects invalid or unavailable selections instead of trying another endpoint", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "meshrix-mcp-discovery-"));
    try {
      const file = path.join(root, "servers.json");
      const options = { "discovery-file": file, "scan-ports": "7228" };
      await expect(candidateBaseUrls(options)).rejects.toThrow(/discovery file/);
      await expect(candidateBaseUrls({ ...options, "discovery-file": "" })).rejects.toThrow(/path/);
      await fs.writeFile(file, "{");
      await expect(candidateBaseUrls(options)).rejects.toThrow(SyntaxError);
      await expect(candidateBaseUrls({ ...options, url: "https://explicit.invalid/" }))
        .resolves.toEqual(["https://explicit.invalid"]);
      const alternate = "https://alternate.invalid";
      const server = { httpUrl: `${alternate}/mcp` };
      for (const baseUrl of [undefined, "", "bad", "file:///host", "https://user@host"]) {
        await fs.writeFile(file, JSON.stringify({
          serverConfig: { activeName: "chosen", profiles: { chosen: { baseUrl }, other: { baseUrl: alternate } } },
          servers: { meshrix: server }
        }));
        await expect(candidateBaseUrls(options)).rejects.toThrow(/base URL/);
      }
      await fs.writeFile(file, JSON.stringify({ servers: { meshrix: server } }));
      await expect(candidateBaseUrls(options)).resolves.toEqual([alternate]);
      for (const url of ["", "bad", "ftp://host"]) {
        await expect(candidateBaseUrls({ ...options, url })).rejects.toThrow(/base URL/);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps desktop application traversal within the selected root depth", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "meshrix-mcp-scan-depth-"));
    try {
      const expected = path.join(root, "one", "visible.desktop");
      const beyondDepth = path.join(root, "one", "two", "hidden.desktop");
      await fs.mkdir(path.dirname(expected), { recursive: true });
      await fs.mkdir(path.dirname(beyondDepth), { recursive: true });
      await fs.writeFile(expected, "");
      await fs.writeFile(beyondDepth, "");

      const files = await listFilesystemEntries(root, 2, (entry, entryPath) =>
        entry.isFile() && entryPath.endsWith(".desktop")
      );
      expect(files).toEqual([expected]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("MCP installer convergence report", () => {
  it("blocks release readiness when setup fails before any test is recorded", () => {
    expect(summarizeMcpInstallerConvergenceReport({
      tests: [],
      destructiveTests: [],
      executionFailure: { code: "controlled_setup_failure" }
    })).toEqual({
      testCount: 0,
      destructiveTestCount: 0,
      failedCount: 1,
      executionFailureCount: 1,
      releaseReady: false
    });
  });

  it("requires at least one passing test before reporting readiness", () => {
    expect(summarizeMcpInstallerConvergenceReport({
      tests: [{ status: "passed" }],
      destructiveTests: [],
      executionFailure: null
    })).toMatchObject({ failedCount: 0, releaseReady: true });
    expect(summarizeMcpInstallerConvergenceReport({
      tests: [],
      destructiveTests: [],
      executionFailure: null
    })).toMatchObject({ failedCount: 0, releaseReady: false });
  });
});
