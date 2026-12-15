import fs from "node:fs";
import path from "node:path";
import type { SpawnSyncOptions, SpawnSyncReturns } from "node:child_process";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: vi.fn() };
});

import { spawnSync } from "node:child_process";

import {
  loadFixture,
  makeTempDir,
  setUpCommandHarness,
  testInputOutputExpectations,
} from "../../test-utils.ts";
import {
  errorMessage,
  findVersionsJson,
  parsePluginsList,
  parseWorkspacesList,
  pluginNameFromTag,
  readAnnotation,
  readCliVersions,
  readDynamicPackagesAnnotation,
  readPackageName,
  readPackageJson,
  run,
} from "./index.ts";

const ANNOTATION_KEY = "io.backstage.dynamic-packages";

const ok = (stdout: string): SpawnSyncReturns<string> => ({
  pid: 1,
  output: [],
  status: 0,
  signal: null,
  stdout,
  stderr: "",
});
const fail = (stderr = ""): SpawnSyncReturns<string> => ({
  pid: 1,
  output: [],
  status: 1,
  signal: null,
  stdout: "",
  stderr,
});
const manifest = (annotation?: string): string =>
  JSON.stringify({
    annotations: annotation === undefined ? {} : { [ANNOTATION_KEY]: annotation },
  });

/** Install a spawnSync fake that records every call. */
function mockSpawn(
  handler: (file: string, args: readonly string[]) => SpawnSyncReturns<string>,
): string[][] {
  const calls: string[][] = [];
  vi.mocked(spawnSync).mockReset();
  vi.mocked(spawnSync).mockImplementation(
    (file: string, args?: readonly string[], _options?: SpawnSyncOptions) => {
      const list = args ?? [];
      calls.push([file, ...list]);
      return handler(file, list);
    },
  );
  return calls;
}

/**
 * Fixture catalog (`__fixtures__/<name>/` — name doubles as the Vitest case title):
 *
 * - `renames-initial-export-and-re-exports-backend-plugin` — happy path for a
 *   backend plugin: reference rename, focused install, export via the shared
 *   script, annotation extraction, image removal
 * - `seeds-frontend-lockfile-after-re-export` — frontend plugin: the fresh
 *   `dist-dynamic/` gets its lockfile seeded after the export
 * - `re-exports-mixed-workspace-skipping-invalid-and-missing-entries` —
 *   comments, blank lines, a path-less `:` line, a YAML-style `- ` marker line
 *   (not stripped — lands in the missing-folder skip), a missing folder,
 *   export args forwarding, `node_modules` exclusion from the rename, and
 *   workspace dependency traversal
 * - `falls-back-to-cli-version-from-versions-json` — no local CLI binary; the
 *   export script gets the CLI version from the overlays `versions.json`
 * - `focuses-type-shims-with-plugin` — `packages/type-shims` is included in
 *   the focused install; root tsconfig without `exclude`
 * - `tolerates-scoped-tsc-failures` — scoped tsc exits non-zero; the module
 *   logs and continues
 * - `dedupes-image-tags-from-duplicate-entries` — the same plugin listed
 *   twice exports twice but its image tag is inspected and removed once
 * - `normalizes-colon-less-plugins-list-entry` — an entry without the
 *   optional `:` (no CLI arguments) exports normally; the temp plugins file
 *   carries the canonical `path:` form
 * - `noops-when-plugins-list-has-no-entries` — only comments in the list;
 *   nothing is renamed or exported
 * - `throws-when-plugins-list-is-missing` — no `plugins-list.yaml` in overlay
 * - `throws-when-initial-export-reference-already-exists` — a
 *   `dist-dynamic.initial-export/` directory is already present
 * - `throws-when-yarn-install-fails` — root `yarn install --immutable` fails
 * - `throws-when-export-fails-and-continues-remaining-plugins` — first plugin
 *   fails, the second still exports, then the module throws listing the
 *   failure; seeding and annotations are skipped
 * - `throws-when-export-publishes-no-image` — the export script exits 0 but
 *   publishes no tag (silent skip); the zero-tag guard records the failure
 * - `throws-when-annotation-is-missing` — packaged image has no
 *   `io.backstage.dynamic-packages` annotation on any transport
 * - `throws-when-no-cli-binary-and-no-versions-json` — neither a local
 *   `rhdh-cli` binary nor a `versions.json` to fall back to
 * - `ignores-image-removal-failures` — `podman rmi` fails; annotations are
 *   still written
 * - `throws-when-skopeo-is-not-on-path` — neither skopeo nor podman can
 *   produce the annotation; extraction fails clearly after the fallbacks
 * - `throws-when-focus-modifies-yarn-lock` — focused install changes the
 *   lockfile
 *
 * Every fixture also asserts the full external-command sequence against its
 * `expected-commands.json` (see `setUpCommandHarness`).
 */
describe("re-export", () => {
  testInputOutputExpectations(import.meta.dirname, run, {
    setup: (fixture, fixtureDir) => setUpCommandHarness(fixture, fixtureDir),
  });

  describe("diagnostics", () => {
    it("logs per-plugin progress and annotation extraction", async () => {
      using fixture = loadFixture(
        import.meta.dirname,
        "renames-initial-export-and-re-exports-backend-plugin",
      );
      setUpCommandHarness(fixture);
      await run(fixture.ctx);
      const messages = vi.mocked(fixture.ctx.log).mock.calls.map((call) => call[0]);
      expect(messages).toContain("plugins/topology-backend: focused install");
      expect(messages).toContain("plugins/topology-backend: exporting");
      expect(messages).toContain("plugins/topology-backend: exported");
      expect(messages).toContain(
        "extracted io.backstage.dynamic-packages for fixtures-topology-backend",
      );
    });

    it("logs and continues when image removal fails", async () => {
      using fixture = loadFixture(import.meta.dirname, "ignores-image-removal-failures");
      setUpCommandHarness(
        fixture,
        path.join(import.meta.dirname, "__fixtures__", "ignores-image-removal-failures"),
      );
      await run(fixture.ctx);
      expect(fixture.ctx.log).toHaveBeenCalledWith(
        "podman rmi failed for localhost/rhdh/fixtures-topology-backend:1.4.2 (ignored)",
      );
    });

    it("logs entries whose folder is missing", async () => {
      using fixture = loadFixture(
        import.meta.dirname,
        "re-exports-mixed-workspace-skipping-invalid-and-missing-entries",
      );
      setUpCommandHarness(fixture);
      await run(fixture.ctx);
      expect(fixture.ctx.log).toHaveBeenCalledWith(
        "plugins/missing-plugin: folder missing, skipping",
      );
    });
  });

  describe("parsePluginsList", () => {
    it("splits at the first colon, treating the colon as optional without args", () => {
      const content = [
        "# comment",
        "",
        "plugins/foo: --ignore-version-check",
        "plugins/foo-no-args:",
        "plugins/no-colon",
        "- plugins/bar:",
        ":",
        "   ",
      ].join("\n");
      expect(parsePluginsList(content)).toEqual([
        { pluginPath: "plugins/foo", args: "--ignore-version-check" },
        { pluginPath: "plugins/foo-no-args", args: "" },
        { pluginPath: "plugins/no-colon", args: "" },
        { pluginPath: "- plugins/bar", args: "" },
      ]);
    });
  });

  describe("parseWorkspacesList", () => {
    it("maps package names to locations, skipping the root and blanks", () => {
      const output = [
        JSON.stringify({ name: "root", location: "." }),
        "",
        JSON.stringify({ name: "@fixtures/plugin", location: "plugins/plugin" }),
      ].join("\n");
      expect(parseWorkspacesList(output)).toEqual(
        new Map([["@fixtures/plugin", "plugins/plugin"]]),
      );
    });

    it("skips non-JSON lines, non-object records, and records with non-string fields", () => {
      const output = [
        "a stray yarn warning line",
        "null",
        JSON.stringify({ name: 42, location: "plugins/plugin" }),
        JSON.stringify({ name: "@fixtures/plugin", location: ["plugins/plugin"] }),
        JSON.stringify({ name: "@fixtures/other", location: "plugins/other" }),
      ].join("\n");
      expect(parseWorkspacesList(output)).toEqual(new Map([["@fixtures/other", "plugins/other"]]));
    });
  });

  describe("pluginNameFromTag", () => {
    it("strips the repository path and version", () => {
      expect(pluginNameFromTag("localhost/rhdh/backstage-plugin-foo:1.2.3")).toBe(
        "backstage-plugin-foo",
      );
    });

    it("keeps the whole segment when there is no version", () => {
      expect(pluginNameFromTag("localhost/rhdh/backstage-plugin-foo")).toBe("backstage-plugin-foo");
    });
  });

  describe("readAnnotation", () => {
    it("reads the annotation from a manifest", () => {
      expect(readAnnotation('{"annotations":{"io.backstage.dynamic-packages":"W10="}}')).toBe(
        "W10=",
      );
    });

    it("returns undefined for a non-object manifest", () => {
      expect(readAnnotation("null")).toBeUndefined();
    });

    it("returns undefined for non-object annotations", () => {
      expect(readAnnotation('{"annotations":"oops"}')).toBeUndefined();
    });

    it("returns undefined when the key is missing", () => {
      expect(readAnnotation('{"annotations":{}}')).toBeUndefined();
    });

    it("returns undefined for a non-string value", () => {
      expect(
        readAnnotation('{"annotations":{"io.backstage.dynamic-packages":42}}'),
      ).toBeUndefined();
    });
  });

  describe("readCliVersions", () => {
    it("reads the CLI version and package", () => {
      using tmp = makeTempDir();
      const versionsPath = path.join(tmp.path, "versions.json");
      fs.writeFileSync(
        versionsPath,
        JSON.stringify({ cli: "1.10.6", cliPackage: "@custom/cli" }, null, 2),
      );
      expect(readCliVersions(versionsPath)).toEqual({
        version: "1.10.6",
        packageName: "@custom/cli",
      });
    });

    it("defaults the package name when absent", () => {
      using tmp = makeTempDir();
      const versionsPath = path.join(tmp.path, "versions.json");
      fs.writeFileSync(versionsPath, JSON.stringify({ cli: "1.10.6" }, null, 2));
      expect(readCliVersions(versionsPath)).toEqual({
        version: "1.10.6",
        packageName: "@red-hat-developer-hub/cli",
      });
    });

    it("throws when the CLI version is missing", () => {
      using tmp = makeTempDir();
      const versionsPath = path.join(tmp.path, "versions.json");
      fs.writeFileSync(versionsPath, JSON.stringify({}, null, 2));
      expect(() => readCliVersions(versionsPath)).toThrow(/Field "cli"/);
    });
  });

  describe("findVersionsJson", () => {
    it("walks up to the nearest versions.json", () => {
      using tmp = makeTempDir();
      fs.mkdirSync(path.join(tmp.path, "workspaces", "test"), { recursive: true });
      fs.writeFileSync(path.join(tmp.path, "versions.json"), "{}");
      expect(findVersionsJson(path.join(tmp.path, "workspaces", "test"))).toBe(
        path.join(tmp.path, "versions.json"),
      );
    });

    it("throws when none exists", () => {
      using tmp = makeTempDir();
      expect(() => findVersionsJson(tmp.path)).toThrow(/versions\.json not found/);
    });
  });

  describe("readPackageJson and readPackageName", () => {
    it("reads the package name", () => {
      using tmp = makeTempDir();
      const pkgPath = path.join(tmp.path, "package.json");
      fs.writeFileSync(pkgPath, JSON.stringify({ name: "@fixtures/pkg" }, null, 2));
      expect(readPackageName(pkgPath)).toBe("@fixtures/pkg");
    });

    it("throws for non-object JSON", () => {
      using tmp = makeTempDir();
      const pkgPath = path.join(tmp.path, "package.json");
      fs.writeFileSync(pkgPath, "[]");
      expect(() => readPackageJson(pkgPath)).toThrow(/Expected a JSON object/);
    });

    it("throws when the name is missing", () => {
      using tmp = makeTempDir();
      const pkgPath = path.join(tmp.path, "package.json");
      fs.writeFileSync(pkgPath, JSON.stringify({ version: "1.0.0" }, null, 2));
      expect(() => readPackageName(pkgPath)).toThrow(/Missing package name/);
    });

    it("throws when the name is empty", () => {
      using tmp = makeTempDir();
      const pkgPath = path.join(tmp.path, "package.json");
      fs.writeFileSync(pkgPath, JSON.stringify({ name: "" }, null, 2));
      expect(() => readPackageName(pkgPath)).toThrow(/Missing package name/);
    });
  });

  describe("errorMessage", () => {
    it("uses the message of Errors", () => {
      expect(errorMessage(new Error("boom"))).toBe("boom");
    });

    it("stringifies other values", () => {
      expect(errorMessage("plain")).toBe("plain");
    });
  });
  describe("readDynamicPackagesAnnotation", () => {
    const TAG = "localhost/rhdh/fixtures-topology-backend:1.4.2";

    it("returns the annotation from containers-storage when readable", () => {
      const calls = mockSpawn((file) => {
        if (file === "skopeo") return ok(manifest("an-storage"));
        return fail();
      });
      expect(readDynamicPackagesAnnotation(TAG, ".")).toBe("an-storage");
      expect(calls).toEqual([["skopeo", "inspect", "--raw", `containers-storage:${TAG}`]]);
    });

    it("falls back to docker-daemon when containers-storage is blocked", () => {
      const calls = mockSpawn((file, args) => {
        if (file === "skopeo" && args[2] === `containers-storage:${TAG}`) {
          return fail("Error during unshare(...): Operation not permitted");
        }
        if (file === "skopeo") return ok(manifest("an-docker"));
        return fail();
      });
      expect(readDynamicPackagesAnnotation(TAG, ".")).toBe("an-docker");
      expect(calls).toEqual([
        ["skopeo", "inspect", "--raw", `containers-storage:${TAG}`],
        ["skopeo", "inspect", "--raw", `docker-daemon:${TAG}`],
      ]);
    });

    it("continues past a readable manifest that lacks the annotation", () => {
      mockSpawn((file, args) => {
        if (file === "skopeo" && args[2] === `containers-storage:${TAG}`) {
          return ok(manifest());
        }
        if (file === "skopeo") return ok(manifest("an-docker"));
        return fail();
      });
      expect(readDynamicPackagesAnnotation(TAG, ".")).toBe("an-docker");
    });

    it("falls back to podman image inspect annotations", () => {
      const calls = mockSpawn((file, args) => {
        if (file === "skopeo") return fail("Error during unshare(...)");
        if (file === "podman" && args[3]?.includes(".Annotations")) return ok("an-podman\n");
        return fail();
      });
      expect(readDynamicPackagesAnnotation(TAG, ".")).toBe("an-podman");
      expect(calls).toEqual([
        ["skopeo", "inspect", "--raw", `containers-storage:${TAG}`],
        ["skopeo", "inspect", "--raw", `docker-daemon:${TAG}`],
        [
          "podman",
          "image",
          "inspect",
          "--format",
          `{{index .Annotations "${ANNOTATION_KEY}"}}`,
          TAG,
        ],
      ]);
    });

    it("falls back to Config.Labels when Annotations is <no value>", () => {
      mockSpawn((file, args) => {
        if (file === "podman" && args[3]?.includes(".Annotations")) return ok("<no value>\n");
        if (file === "podman" && args[3]?.includes(".Config.Labels")) return ok("an-labels\n");
        return fail("Error during unshare(...)");
      });
      expect(readDynamicPackagesAnnotation(TAG, ".")).toBe("an-labels");
    });

    it("returns undefined when every transport fails", () => {
      const calls = mockSpawn((file) => {
        if (file === "podman") return ok("\n");
        return fail("Error during unshare(...)");
      });
      expect(readDynamicPackagesAnnotation(TAG, ".")).toBeUndefined();
      expect(calls).toHaveLength(4);
    });
  });
});
