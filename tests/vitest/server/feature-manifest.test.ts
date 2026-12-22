import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FEATURE_MANIFEST,
  filterOperationsForFeatures,
  resolveEdition,
  resolveFeatureRuntimeFromEnv
} from "../../../packages/server-runtime/src/composition/features/feature-manifest.ts";

describe("feature manifest public boundary", () : any => {
  const env = { MESHRIX_FEATURES: "security-alerts", MESHRIX_DISABLED_FEATURES: "agent-memory" };

  it("uses inherited lists only when the instance has no feature selection", async () => {
    const inherited = await resolveFeatureRuntimeFromEnv({ env });
    expect(inherited.activeFeatureIds).toContain("security-alerts");
    expect(inherited.activeFeatureIds).not.toContain("agent-memory");
    for (const options of [
      { runtimeOptions: { features: [] } },
      { runtimeOptions: { enableFeatures: [] } },
      { runtimeOptions: { disableFeatures: [] } },
      { runtimeOptions: { edition: "core" } },
      { args: { "without-features": "" } }
    ]) {
      const result = await resolveFeatureRuntimeFromEnv({
        ...options, env: { ...env, MESHRIX_FEATURE_PROFILE: "not-selected.json" }
      });
      expect(result.activeFeatureIds).not.toContain("security-alerts");
      expect(result.activeFeatureIds).toContain("agent-memory");
    }
  });

  it("uses the selected profile and explicit lists without mixing in parent settings", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "meshrix-features-"));
    try {
      const featureProfile = path.join(root, "profile.json");
      await fs.writeFile(featureProfile, JSON.stringify({ name: "chosen", disableFeatures: ["strategy-management"] }));
      const selected = await resolveFeatureRuntimeFromEnv({ runtimeOptions: { featureProfile }, env });
      expect(selected.profileName).toBe("chosen");
      expect(selected.activeFeatureIds).not.toContain("strategy-management");
      expect(selected.activeFeatureIds).not.toContain("security-alerts");
      expect(selected.activeFeatureIds).toContain("agent-memory");
      const grouped = await resolveFeatureRuntimeFromEnv({
        runtimeOptions: { features: { enabled: ["security-alerts"], disabled: ["strategy-management"] } },
        env: { MESHRIX_FEATURES: "unknown", MESHRIX_DISABLED_FEATURES: "work-queue-core" }
      });
      expect(grouped.activeFeatureIds).toContain("security-alerts");
      expect(grouped.activeFeatureIds).not.toContain("strategy-management");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("treats an explicit empty feature deployment as exposing no operations", () : any => {
    const operations: any[] = [{ id: "fixture.read", featureId: "fixture" }];

    expect(filterOperationsForFeatures(operations, null)).toHaveLength(1);
    expect(filterOperationsForFeatures(operations, { activeFeatureIds: [] })).toEqual([]);
  });

  it("keeps public editions focused on the current internal platform baseline", () : any => {
    expect(Object.keys(FEATURE_MANIFEST.editions)).toEqual(["core", "standard", "integrations"]);
    const core: any = resolveEdition("core");
    const standard: any = resolveEdition("standard");
    const integrations: any = resolveEdition("integrations");
    expect(() : any => resolveEdition("custom")).toThrow(/Unknown edition: custom/);

    expect(core.includes).toContain("operation-permission-core");
    expect(core.includes).toContain("downstream-mcp");
    expect(core.includes).toContain("upstream-gateway");
    expect(standard.includes).toContain("operation-permission-core");
    expect(standard.includes).toEqual(core.includes);
    expect(integrations.includes).toEqual(core.includes);
  });
});
