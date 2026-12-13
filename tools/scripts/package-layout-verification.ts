import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import semver from "semver";

import { scanPublicArtifactFiles } from "../server-scripts/lib/public-artifact-boundary.ts";
import { discoverReleaseSet, prepareReleaseSet } from "../server-scripts/publish-release-set.ts";
import { listInstallabilityTarballFiles } from "../server-scripts/verify-npm-package-installability.ts";

interface PackageManifest {
  name: string;
  version: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  bundleDependencies?: string[];
  bundledDependencies?: string[];
}

interface LockedPackage extends Partial<PackageManifest> {
  link?: boolean;
  resolved?: string;
  dev?: boolean;
  peer?: boolean;
}

export async function bundledDependencyPaths(
  root: PackageManifest,
  packages: Record<string, LockedPackage>,
  workspaceDirectories: readonly string[],
  packedFiles: ReadonlySet<string>,
  readManifest: (source: string, packed: string) => Promise<PackageManifest | undefined>,
  productDirectory = "",
): Promise<string[]> {
  const bundles = new Set(root.bundleDependencies ?? root.bundledDependencies ?? []);
  const product = packages[productDirectory];
  const lockedBundles = new Set(product?.bundleDependencies ?? product?.bundledDependencies ?? []);
  const allowed = new Set<string>();
  // A workspace symlink resolves from its source directory, but npm packs it under node_modules.
  type Location = { source: string; packed: string };
  const queue: { manifest: PackageManifest; parents: Location[] }[] = [
    { manifest: root, parents: [{ source: "", packed: "" }] },
  ];
  for (const { manifest, parents } of queue) {
    const owner = manifest === root ? product : packages[parents[0].source];
    if (!owner || owner.version !== manifest.version || (owner.name && owner.name !== manifest.name)) continue;
    const locked = { ...owner.dependencies, ...owner.optionalDependencies };
    for (const [name, range] of Object.entries({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
      if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/iu.test(name) || locked[name] !== range) continue;
      if (manifest === root && (!bundles.has(name) || !lockedBundles.has(name))) continue;
      const dependencyPath = (base: string) => `${base ? `${base}/` : ""}node_modules/${name}`;
      // A shadowing copy in either tree precludes falling back to a hoisted namesake.
      const index = parents.findIndex(({ source, packed }) =>
        Object.hasOwn(packages, dependencyPath(source)) || packedFiles.has(`${dependencyPath(packed)}/package.json`));
      if (index < 0) continue;
      const installed = dependencyPath(parents[index].source);
      const packed = dependencyPath(parents[index].packed);
      if (allowed.has(packed) || !packedFiles.has(`${packed}/package.json`)) continue;
      const entry = packages[installed];
      if (!entry || entry.dev || entry.peer || Boolean(entry.link) !== (manifest === root)) continue;
      const source = entry.link ? entry.resolved : installed;
      if (!source || (entry.link && !workspaceDirectories.includes(source))) continue;
      const target = packages[source];
      if (!target?.version || target.link || target.dev || target.peer || !semver.satisfies(target.version, range)) continue;
      const child = await readManifest(`${source}/package.json`, `${packed}/package.json`);
      if (child?.name !== name || child.version !== target.version || (target.name && target.name !== name)) continue;
      if (entry.link && child.private !== true) continue;
      allowed.add(packed);
      queue.push({ manifest: child, parents: [{ source, packed }, ...parents.slice(index)] });
    }
  }
  return [...allowed];
}

export async function scanReleasePackageLayouts(rootDir: string, scratch: string) {
  const release = await discoverReleaseSet({ rootDir });
  const workspaces = new Map<string, string>(release.privatePackages.map(
    ({ directory, name }: { directory: string; name: string }) => [directory, name],
  ));
  const { packages } = JSON.parse(await fs.readFile(path.join(rootDir, "package-lock.json"), "utf8"));
  const artifactDirectory = path.join(scratch, "release-set");
  const cache = path.join(scratch, "npm-cache");
  // Packing the checkout directly follows installed workspace links, unlike the publisher's isolated bundles.
  const prepared = await prepareReleaseSet({
    rootDir, artifactDirectory,
    environment: { ...process.env, npm_config_cache: cache, NPM_CONFIG_CACHE: cache, npm_config_offline: "true" },
  });
  const layouts = [];
  for (const artifact of prepared.packages) {
    const product = release.packages.find(({ name }: { name: string }) => name === artifact.name);
    const archive = path.join(artifactDirectory, artifact.filename);
    const files = await listInstallabilityTarballFiles(archive);
    const directory = await fs.mkdtemp(path.join(scratch, "unpack-"));
    try {
      await promisify(execFile)("tar", ["-xzf", archive, "-C", directory]);
      const root = await fs.realpath(path.join(directory, "package"));
      const allowedBundledDependencyPaths = await bundledDependencyPaths(
        product.manifest, packages, [...workspaces.keys()], new Set(files),
        async (source, packed) => {
          const file = path.join(root, packed);
          if (await fs.realpath(file) !== file) return undefined;
          const manifest = JSON.parse(await fs.readFile(file, "utf8"));
          return workspaces.get(path.posix.dirname(source)) === manifest.name ? manifest : undefined;
        },
        product.root ? "" : product.directory,
      );
      const scan = await scanPublicArtifactFiles(root, files, {
        localNeedles: [rootDir, scratch],
        allowedGeneratedOutputSegments: ["dist"],
        allowedGeneratedOutputPrefixes: ["build/dist", "build/usage-skills"],
        allowedBundledDependencyPaths,
      });
      layouts.push({ name: artifact.name, integrity: artifact.integrity, root: product.root, files, scan });
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }
  return layouts;
}

function normalizedPath(value: any = "") : any {
  return String(value).replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
}

export function packageIncludedMismatches(entries: any = [], packedFiles: any = []) : any {
  const normalizedPackedFiles: any = new Set<any>([...packedFiles].map(normalizedPath).filter(Boolean));
  const includedPaths: any = new Set<any>();
  for (const packedPath of normalizedPackedFiles) {
    const parts: any = packedPath.split("/");
    for (let index: any = 1; index <= parts.length; index += 1) {
      includedPaths.add(parts.slice(0, index).join("/"));
    }
  }
  const mismatches: any[] = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const name: any = normalizedPath(entry?.name);
    if (!name || typeof entry?.packageIncluded !== "boolean") continue;
    const actualPackageIncluded: any = includedPaths.has(name);
    if (entry.packageIncluded !== actualPackageIncluded) {
      mismatches.push({
        name,
        declaredPackageIncluded: entry.packageIncluded,
        actualPackageIncluded
      });
    }
  }
  return mismatches;
}
