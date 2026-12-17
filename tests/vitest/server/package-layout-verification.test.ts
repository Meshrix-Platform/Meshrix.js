import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { bundledDependencyPaths, packageIncludedMismatches, scanReleasePackageLayouts } from "../../../tools/scripts/package-layout-verification.ts";
import { scanPublicArtifactFiles } from "../../../tools/server-scripts/lib/public-artifact-boundary.ts";

describe("packed dependency paths", () => {
  const version = "1.0.0";
  const root = { name: "app", version, bundleDependencies: ["@app/lib"], dependencies: { "@app/lib": version, unrelated: version } };
  const workspace = { name: "@app/lib", private: true, version, dependencies: { validator: "^1.0.0" }, peerDependencies: { peer: version } };
  const validator = { name: "validator", version, dependencies: { helper: version }, devDependencies: { dev: version } };
  const helper = { name: "helper", version, dependencies: { validator: "^1.0.0" } };
  const packages = {
    "": root,
    "node_modules/@app/lib": { link: true, resolved: "packages/lib" },
    "packages/lib": workspace,
    "node_modules/validator": validator,
    "node_modules/helper": helper,
    "node_modules/unrelated": { version },
    "node_modules/peer": { version },
    "node_modules/dev": { version },
  };
  const files = new Set(Object.keys(packages).map(key => `${key}/package.json`));
  const manifests = new Map<string, typeof workspace | typeof validator | typeof helper>([
    ["packages/lib/package.json", workspace],
    ["node_modules/validator/package.json", validator],
    ["node_modules/helper/package.json", helper],
    ["node_modules/validator/node_modules/helper/package.json", helper],
  ]);
  const read = async (file: string) => {
    const manifest = manifests.get(file);
    if (!manifest) throw new Error(`Unexpected dependency read: ${file}`);
    return manifest;
  };

  it("follows only packed runtime edges from declared workspaces, including hoisted cycles", async () => {
    expect(await bundledDependencyPaths(root, packages, ["packages/lib"], files, read)).toEqual([
      "node_modules/@app/lib", "node_modules/validator", "node_modules/helper",
    ]);
  });

  it("uses the nearest locked copy without authorizing the hoisted namesake", async () => {
    const nested = "node_modules/validator/node_modules/helper";
    const lock = { ...packages, [nested]: helper };
    const packed = new Set([...files, `${nested}/package.json`]);
    expect(await bundledDependencyPaths(root, lock, ["packages/lib"], packed, read)).toEqual([
      "node_modules/@app/lib", "node_modules/validator", nested,
    ]);
    for (const [tree, listing] of [[packages, packed], [lock, files]] as const) {
      expect(await bundledDependencyPaths(root, tree, ["packages/lib"], listing, read)).toEqual([
        "node_modules/@app/lib", "node_modules/validator",
      ]);
    }
  });

  it("maps workspace-local dependencies to their exact packed path", async () => {
    const local = { name: "validator", version };
    const lock = { ...packages, "packages/lib/node_modules/validator": local };
    const nested = "node_modules/@app/lib/node_modules/validator";
    const packed = new Set([...files, `${nested}/package.json`]);
    const paths = await bundledDependencyPaths(root, lock, ["packages/lib"], packed, async (source, file) => {
      if (source !== "packages/lib/node_modules/validator/package.json") return read(source);
      expect(file).toBe(`${nested}/package.json`);
      return local;
    });
    expect(paths).toEqual(["node_modules/@app/lib", nested]);
  });

  it("still scans reachable content and rejects undeclared siblings and nested packages", async () => {
    const allowedBundledDependencyPaths = await bundledDependencyPaths(root, packages, ["packages/lib"], files, read);
    const directory = await mkdtemp(join(tmpdir(), "meshrix-packed-boundary-"));
    try {
      const paths = [
        "node_modules/helper/fixture.json",
        "node_modules/helper/node_modules/extra/package.json",
        "node_modules/unrelated/package.json",
      ];
      await mkdir(join(directory, "node_modules/helper"), { recursive: true });
      const synthetic = ["Bearer", "synthetic".repeat(3)].join(" ");
      await writeFile(join(directory, paths[0]), JSON.stringify({ synthetic }));
      const scan = await scanPublicArtifactFiles(directory, paths, { allowedBundledDependencyPaths });
      expect(scan.findings).toMatchObject([
        { relativePath: paths[0], ruleId: "bearer_credential" },
        { relativePath: paths[1], ruleId: "repository_or_dependency_metadata" },
        { relativePath: paths[2], ruleId: "repository_or_dependency_metadata" },
      ]);
      expect(JSON.stringify(scan)).not.toContain(synthetic);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("does not infer reachability from the lock, installed tree or pack listing alone", async () => {
    const lock = {
      ...packages,
      "node_modules/validator": { ...validator, dependencies: { unrelated: version } },
    };
    expect(await bundledDependencyPaths(root, lock, ["packages/lib"], files, read)).toEqual([
      "node_modules/@app/lib", "node_modules/validator",
    ]);
    expect(await bundledDependencyPaths(root, packages, [], files, read)).toEqual([]);
    const unbundled = { ...packages, "": { ...root, bundleDependencies: [] } };
    expect(await bundledDependencyPaths(root, unbundled, ["packages/lib"], files, read)).toEqual([]);
    expect(await bundledDependencyPaths(root, packages, ["packages/lib"], files, async () => undefined)).toEqual([]);
  });

  it.each([{ dev: true }, { peer: true }, { version: "1.1.0" }, { link: true, resolved: "packages/lib" }])(
    "rejects stale or non-runtime lock entries: %o", async (fields) => {
      const lock = { ...packages, "node_modules/validator": { ...validator, ...fields } };
      expect(await bundledDependencyPaths(root, lock, ["packages/lib"], files, read)).toEqual(["node_modules/@app/lib"]);
    },
  );

  it("rejects an installed and locked version outside the declared range", async () => {
    const incompatible = { ...validator, version: "2.0.0" };
    const lock = { ...packages, "node_modules/validator": incompatible };
    const paths = await bundledDependencyPaths(root, lock, ["packages/lib"], files, async (source) =>
      source === "node_modules/validator/package.json" ? incompatible : read(source));
    expect(paths).toEqual(["node_modules/@app/lib"]);
  });
});

describe("repository package inclusion metadata", () : any => {
  it("scans the prepared bytes of every product, not the checkout dependency tree", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "meshrix-layout-"));
    const repo = join(scratch, "source");
    try {
      const version = "1.0.0";
      const lib = { name: "@meshrix/lib", version, private: true, dependencies: { validator: version } };
      const product = { version, files: ["index.js"], dependencies: { [lib.name]: version }, bundleDependencies: [lib.name] };
      const root = { ...product, name: "app", workspaces: ["packages/lib", "packages/kernel"] };
      const kernel = { ...product, name: "@meshrix/kernel" };
      const packages = {
        "": root, "packages/lib": lib, "packages/kernel": kernel,
        "node_modules/@meshrix/lib": { link: true, resolved: "packages/lib" },
        "node_modules/validator": { version },
      };
      for (const [dir, manifest] of Object.entries({
        ...packages, "node_modules/@meshrix/lib": lib, "node_modules/validator": { name: "validator", version },
      })) {
        await mkdir(join(repo, dir), { recursive: true });
        await writeFile(join(repo, dir, "package.json"), JSON.stringify(manifest));
      }
      await writeFile(join(repo, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages }));
      const synthetic = ["https:", "//example", ":synthetic", "@example.invalid/"].join("");
      await writeFile(join(repo, "packages/lib/example.json"), JSON.stringify({ synthetic }));
      await writeFile(join(repo, "node_modules/validator/ambient.json"), JSON.stringify({ synthetic }));
      const layouts = await scanReleasePackageLayouts(repo, scratch);
      expect(layouts.map(({ name, root }) => [name, root])).toEqual([[kernel.name, false], [root.name, true]]);
      for (const { files, scan } of layouts) {
        expect(files).not.toContain("node_modules/validator/ambient.json");
        expect(scan.summary.scannedTextFileCount).toBe(files.length);
        expect(scan.findings).toMatchObject([
          { relativePath: "node_modules/@meshrix/lib/example.json", ruleId: "url_embedded_credentials" },
        ]);
        expect(JSON.stringify(scan)).not.toContain(synthetic);
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("compares root entries with the authoritative packed file set", () : any => {
    expect(packageIncludedMismatches([
      { name: "package.json", packageIncluded: true },
      { name: "internal", packageIncluded: false },
      { name: "packages", packageIncluded: true }
    ], [
      "package.json",
      "packages/runtime/index.ts"
    ])).toEqual([]);

    expect(packageIncludedMismatches([
      { name: "internal", packageIncluded: true }
    ], [])).toEqual([{
      name: "internal",
      declaredPackageIncluded: true,
      actualPackageIncluded: false
    }]);
  });
});
