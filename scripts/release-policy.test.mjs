import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { parse } from "yaml";
import { describe, expect, it } from "vitest";

import {
  classifyReleaseVersion,
  readReleaseManifests,
  releaseManifestPaths,
  validateReleasePolicy,
} from "./release-policy.mjs";

describe("release policy", () => {
  it("uses unmodified upstream Sigstore for trusted publishing", () => {
    const root = new URL("..", import.meta.url).pathname;
    const workspace = parse(readFileSync(resolve(root, "pnpm-workspace.yaml"), "utf8"));
    const lockfile = parse(readFileSync(resolve(root, "pnpm-lock.yaml"), "utf8"));

    for (const patches of [workspace.patchedDependencies, lockfile.patchedDependencies]) {
      expect(Object.keys(patches ?? {}).filter((name) => name.startsWith("sigstore@"))).toEqual([]);
    }
    expect(existsSync(resolve(root, "patches/sigstore@4.1.1.patch"))).toBe(false);
  });

  it("maps exact snapshot and stable versions to their only supported channels", () => {
    expect(classifyReleaseVersion("2.0.0-snapshot.4")).toEqual({
      tag: "snapshot",
      version: "2.0.0-snapshot.4",
    });
    expect(classifyReleaseVersion("2.0.0")).toEqual({ tag: "latest", version: "2.0.0" });
  });

  it("rejects unsupported prereleases before any publication work can begin", () => {
    expect(() => classifyReleaseVersion("2.0.0-rc.1")).toThrow("Unsupported release version");
    expect(() => classifyReleaseVersion("not-a-version")).toThrow("Unsupported release version");
  });

  it("keeps the complete workspace and public-package inventories explicit", () => {
    expect(releaseManifestPaths).toHaveLength(32);
    expect(releaseManifestPaths.filter((path) => path.startsWith("packages/"))).toHaveLength(24);
    expect(releaseManifestPaths).toContain("packages/ai/package.json");
    expect(releaseManifestPaths).toContain("packages/ai-vercel-ax/package.json");
    for (const name of ["base", "time", "validation"])
      expect(releaseManifestPaths).toContain(`packages/${name}/package.json`);
  });

  it("requires a common version, exact public inventory, tag-free metadata, and concrete pins", () => {
    const manifests = releaseManifestPaths.map((path) => ({
      path,
      manifest: {
        name: path === "package.json" ? "spine-ts" : "@spine-event-engine/" + path.split("/")[1],
        version: "2.0.0-snapshot.4",
        private: !path.startsWith("packages/"),
        ...(path.startsWith("packages/")
          ? {
              publishConfig: {
                access: "public",
                registry: "https://registry.npmjs.org/",
              },
            }
          : {}),
      },
    }));
    expect(validateReleasePolicy(manifests)).toEqual({
      tag: "snapshot",
      version: "2.0.0-snapshot.4",
    });
    manifests[1].manifest.version = "2.0.0";
    expect(() => validateReleasePolicy(manifests)).toThrow("must use the root version");
  });

  it("rejects a static manifest tag because the version classifier is authoritative", () => {
    const manifests = releaseManifestPaths.map((path) => ({
      path,
      manifest: {
        name: path === "package.json" ? "spine-ts" : "@spine-event-engine/" + path.split("/")[1],
        version: "2.0.0-snapshot.4",
        private: !path.startsWith("packages/"),
        ...(path.startsWith("packages/")
          ? {
              publishConfig: {
                access: "public",
                registry: "https://registry.npmjs.org/",
                tag: "snapshot",
              },
            }
          : {}),
      },
    }));
    expect(() => validateReleasePolicy(manifests)).toThrow("must not define publishConfig.tag");
  });

  it("fails closed for each repository policy boundary", () => {
    const entries = readReleaseManifests(new URL("..", import.meta.url).pathname);
    expect(() => validateReleasePolicy(entries.slice(1))).toThrow("32-path inventory");
    const wrongPath = globalThis.structuredClone(entries);
    wrongPath[1].path = "packages/not-auth/package.json";
    expect(() => validateReleasePolicy(wrongPath)).toThrow("32-path inventory");
    const wrongBoundary = globalThis.structuredClone(entries);
    wrongBoundary[1].manifest.name = "@other/auth";
    expect(() => validateReleasePolicy(wrongBoundary)).toThrow("public-name inventory");
    const duplicatePublicName = globalThis.structuredClone(entries);
    duplicatePublicName[2].manifest.name = duplicatePublicName[1].manifest.name;
    expect(() => validateReleasePolicy(duplicatePublicName)).toThrow("public-name inventory");
    const privatePublicPackage = globalThis.structuredClone(entries);
    privatePublicPackage[1].manifest.private = true;
    expect(() => validateReleasePolicy(privatePublicPackage)).toThrow("must not be private");
    const publicExample = globalThis.structuredClone(entries);
    publicExample.at(-1).manifest.private = false;
    expect(() => validateReleasePolicy(publicExample)).toThrow("must be private");
    const wrongConfig = globalThis.structuredClone(entries);
    wrongConfig[1].manifest.publishConfig.access = "restricted";
    expect(() => validateReleasePolicy(wrongConfig)).toThrow("invalid publishConfig");
    const wrongPin = globalThis.structuredClone(entries);
    wrongPin[1].manifest.dependencies = { "@spine-event-engine/core": "1.0.0" };
    expect(() => validateReleasePolicy(wrongPin)).toThrow(
      `must use ${entries[0].manifest.version}`,
    );
  });
});
