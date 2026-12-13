import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { INTERNAL_SOURCE_PACKAGE_EXCLUDED_PATHS } from "../../../tools/server-scripts/lib/source-package-contract.ts";
import { assertRuntimeDockerfileServiceIsolation } from "../../../tools/server-scripts/verify-model-gateway-detachment.ts";

const root = resolve(import.meta.dirname, "../../..");
describe("Model Gateway Docker build isolation", () => {
  const contracts = "COPY services/model-gateway/contracts ./services/model-gateway/contracts";
  const backend = `FROM deps AS build\n${contracts}`;
  const web = "FROM deps AS build-ui";

  it("admits one backend contract copy and an independent UI build", () => {
    expect(() => assertRuntimeDockerfileServiceIsolation(`${backend}\n${web}`)).not.toThrow();
  });

  it.each([
    `FROM deps AS build\n${web}`,
    `${backend}\n${contracts}\n${web}`,
    `${backend}\n${web}\n${contracts}`,
    `${backend}\nFROM build AS build-ui`,
    `${backend}\nCOPY services/model-gateway ./services/model-gateway\n${web}`,
    `${backend}\n${web}\nFROM deps AS runtime\nCOPY . ./`
  ])("rejects missing, repeated, inherited or overbroad service inputs: %s", (dockerfile) => {
    expect(() => assertRuntimeDockerfileServiceIsolation(dockerfile)).toThrow();
  });
});

describe("benchmark product boundary policy (not artifact evidence)", () => {
  it("excludes only the development entry and retains production build inputs", async () => {
    const manifest = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
    expect(manifest.workspaces).not.toContain("../Meshrix.js-Benchmark/packages/node-benchmark");
    expect(manifest.dependencies?.["meshrix-node-benchmark"]).toBeUndefined();
    expect(manifest.devDependencies?.["meshrix-node-benchmark"]).toBeUndefined();
    expect(manifest.files).toContain("!tools/server-scripts/benchmark-gateway.ts");
    expect(manifest.files).toContain("!dist/tools/server-scripts/benchmark-gateway.*");
    expect(INTERNAL_SOURCE_PACKAGE_EXCLUDED_PATHS).toContain("tools/server-scripts/benchmark-gateway.ts");
    const compiler = JSON.parse(await readFile(resolve(root, "tsconfig.node.json"), "utf8"));
    expect(compiler.exclude).toContain("tools/server-scripts/benchmark-gateway.ts");
    const docker = await readFile(resolve(root, "Dockerfile"), "utf8");
    expect(docker).toMatch(/RUN npm run build:node && rm -f tools\/server-scripts\/benchmark-gateway\.ts/u);
    expect(docker).toMatch(/RUN npm run build:web && rm -f tools\/server-scripts\/benchmark-gateway\.ts/u);
  });
});
