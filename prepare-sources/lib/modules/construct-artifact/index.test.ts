import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import {
  loadFixture,
  makeTempDir,
  mockFetch,
  setUpCommandHarness,
  testInputOutputExpectations,
} from "../../test-utils.ts";
import { createFakeSpawnSync, type TraceEntry } from "../../testing/fake-commands.ts";
import { isRecord } from "../../misc-utils.ts";
import { buildArtifactTree } from "./artifact-tree.ts";
import { readPluginAnnotations, run, runWithDeps } from "./index.ts";
import {
  buildImageRef,
  defaultDownloadOras,
  ensureOras,
  findOrasOnPath,
  orasAssetSuffix,
  sanitizeTag,
} from "./oras.ts";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: vi.fn() };
});

/** The mocked `spawnSync` — dispatch on command/args in implementations. */
const spawnMock = vi.mocked(spawnSync);

const FIXTURES_DIR = path.join(import.meta.dirname, "__fixtures__");

/** Fixed workspace name used by the content fixtures' expected trees. */
const WORKSPACE_NAME = "my-workspace";

/** Fixture whose input workspace has `.source-prep/plugin-annotations.json`. */
const PUSH_FIXTURE = "pushes-staged-artifact-with-annotations";

function listFixtureNames(): string[] {
  return fs
    .readdirSync(FIXTURES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted((a, b) => a.localeCompare(b));
}

/** Recursive file map (relative path → content) for tree comparison. */
function readTree(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (base: string, rel: string): void => {
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      const entryRel = rel.length > 0 ? `${rel}/${entry.name}` : entry.name;
      const entryPath = path.join(base, entry.name);
      if (entry.isDirectory()) {
        walk(entryPath, entryRel);
      } else {
        files[entryRel] = fs.readFileSync(entryPath, "utf8");
      }
    }
  };
  walk(dir, "");
  return files;
}

/** A successful `spawnSync` result with the given output. */
function spawnResult(status: number, stdout = "", stderr = ""): SpawnSyncReturns<string> {
  return { pid: 0, output: [stdout, stderr], stdout, stderr, status, signal: null };
}

/**
 * Stub `TMPDIR` and `PATH` for deterministic oras resolution: the shared
 * `${TMPDIR}/bin/oras` cache lives in a fresh temp dir. Pre-creates the
 * cache entry unless `seedCache: false` is passed (to exercise the default
 * downloader).
 */
function stubOrasEnv(options?: { seedCache?: boolean }): void {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "construct-artifact-test-"));
  onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));
  vi.stubEnv("TMPDIR", tmp);
  vi.stubEnv("PATH", "");
  if (options?.seedCache !== false) {
    const cached = path.join(tmp, "bin", "oras");
    fs.mkdirSync(path.dirname(cached), { recursive: true });
    fs.writeFileSync(cached, "fake oras binary");
    fs.chmodSync(cached, 0o755);
  }
}

/**
 * Stub the push environment from a fixture's `push-env.json`
 * (on top of {@link stubOrasEnv}).
 */
function setUpPushEnv(fixtureName: string, options?: { seedCache?: boolean }): void {
  stubOrasEnv(options);
  const fixtureDir = path.join(FIXTURES_DIR, fixtureName);
  const raw: unknown = JSON.parse(fs.readFileSync(path.join(fixtureDir, "push-env.json"), "utf8"));
  if (!isRecord(raw)) {
    throw new Error(`invalid push-env.json in fixture '${fixtureName}'`);
  }
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") {
      throw new Error(`push-env.json in fixture '${fixtureName}': '${key}' must be a string`);
    }
    vi.stubEnv(key, value);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  spawnMock.mockReset();
});

// ---------------------------------------------------------------------------
// Artifact content fixtures
// ---------------------------------------------------------------------------

/**
 * Content fixture catalog (`__fixtures__/<name>/` — name doubles as the
 * Vitest case title). Fixtures with an `output/artifact/` directory stage the
 * artifact tree from `input/` and must match it exactly:
 *
 * - `excludes-build-output-and-checkout-artifacts` — dist/, dist-types/,
 *   dist-scalprum/, node_modules/, .git/ (workspace root and inside packages)
 *   are not staged
 * - `prunes-dist-dynamic-to-dependency-metadata` — dist-dynamic/ keeps only
 *   package.json, yarn.lock, and embedded/<pkg>/package.json
 * - `stages-declared-root-files-and-yarn-config` — the four root files plus
 *   .yarn/releases and .yarn/plugins; .yarn/cache, install-state.gz, and
 *   undeclared root files (manifest.json, backstage.json, …) are dropped
 * - `stages-nested-plugin-paths` — plugins/group/nested-plugin layout
 * - `stages-only-present-root-files` — absent root files and package roots
 *   are simply not staged
 * - `stages-plugin-and-type-shims-source` — plugin and packages/ source trees
 *   (with .source-prep/ excluded)
 */
describe("construct-artifact content", () => {
  const contentFixtures = listFixtureNames().filter((name) =>
    fs.existsSync(path.join(FIXTURES_DIR, name, "output", "artifact")),
  );
  for (const name of contentFixtures) {
    it(name, () => {
      using fixture = loadFixture(import.meta.dirname, name);
      using dest = makeTempDir();
      buildArtifactTree({
        workspacePath: fixture.ctx.workspacePath,
        overlayPath: fixture.ctx.overlayPath,
        workspaceName: WORKSPACE_NAME,
        destDir: dest.path,
        log: fixture.ctx.log,
      });

      expect(readTree(dest.path)).toEqual(
        readTree(path.join(FIXTURES_DIR, name, "output", "artifact")),
      );
    });
  }
});

// ---------------------------------------------------------------------------
// Module fixtures (push behavior)
// ---------------------------------------------------------------------------

/**
 * Push-behavior fixture catalog. Every fixture runs the module with the
 * command harness; invocations are asserted against `expected-commands.json`
 * (`[]` when the push is skipped), failure modes come from
 * `commands-config.json`, and per-fixture push configuration comes from
 * `push-env.json`:
 *
 * - `derives-branch-and-commit-from-overlay-git` — git queries then oras push,
 *   with the branch from the (faked) overlay checkout
 * - `pushes-staged-artifact-with-annotations` — oras push carrying the
 *   overlay-commit, source-ref, and per-plugin annotations
 * - `throws-when-oras-push-fails` — push failure surfaces the command output
 * - `throws-when-overlay-branch-cannot-be-detected` — detached checkout and
 *   no `OVERLAY_BRANCH` override
 * - `throws-when-plugin-annotations-missing-on-push` — registry configured
 *   but `.source-prep/plugin-annotations.json` absent
 * - `throws-when-plugins-list-missing` — staging rejects; no commands run
 *
 * The remaining fixtures (content-only, registry unset) also run here: the
 * push is skipped and `expected-commands.json` is `[]`.
 */
describe("construct-artifact push", () => {
  testInputOutputExpectations(import.meta.dirname, run, {
    setup: (fixture, fixtureDir) => {
      if (fs.existsSync(path.join(fixtureDir, "push-env.json"))) {
        const name = path.basename(fixtureDir);
        setUpPushEnv(name);
      } else {
        vi.stubEnv("PREPARED_SOURCES_REGISTRY", "");
      }
      setUpCommandHarness(fixture, fixtureDir);
    },
  });

  it("pushes the staged artifact content from the staging directory", async () => {
    using fixture = loadFixture(import.meta.dirname, PUSH_FIXTURE);
    setUpPushEnv(PUSH_FIXTURE);
    // The staging directory is removed after the push, so inspect its content
    // from inside the mocked oras invocation.
    let stagedWorkspaceFile = false;
    let stagedPluginsList = false;
    spawnMock.mockImplementation((file, _args, options) => {
      if (path.basename(file) === "oras") {
        const cwd = String(options?.cwd ?? "");
        stagedWorkspaceFile = fs.existsSync(
          path.join(cwd, "workspaces", "my-workspace", "package.json"),
        );
        stagedPluginsList = fs.existsSync(
          path.join(cwd, "overlay-repo", "workspaces", "my-workspace", "plugins-list.yaml"),
        );
      }
      return spawnResult(0);
    });

    await run(fixture.ctx);

    expect(stagedWorkspaceFile).toBe(true);
    expect(stagedPluginsList).toBe(true);
  });

  it("logs a warning and skips the push when the registry is not configured", async () => {
    using fixture = loadFixture(import.meta.dirname, "stages-only-present-root-files");
    vi.stubEnv("PREPARED_SOURCES_REGISTRY", "");

    await run(fixture.ctx);

    expect(spawnMock).not.toHaveBeenCalled();
    expect(fixture.ctx.log).toHaveBeenCalledWith(
      expect.stringContaining("skipping OCI artifact push"),
    );
  });

  it("throws a clear error when the git state query fails", async () => {
    using fixture = loadFixture(import.meta.dirname, PUSH_FIXTURE);
    stubOrasEnv();
    vi.stubEnv("PREPARED_SOURCES_REGISTRY", "quay.io/rhdh/prepared-sources");
    spawnMock.mockImplementation((file) => {
      if (file === "git") {
        return spawnResult(128, "", "fatal: not a git repository\n");
      }
      return spawnResult(0);
    });

    await expect(run(fixture.ctx)).rejects.toThrow(
      /git branch failed[\s\S]*fatal: not a git repository/,
    );
  });

  it("passes --registry-config when REGISTRY_AUTH_FILE is set", async () => {
    using fixture = loadFixture(import.meta.dirname, PUSH_FIXTURE);
    setUpPushEnv(PUSH_FIXTURE);
    using authDir = makeTempDir();
    const authFile = path.join(authDir.path, "auth.json");
    fs.writeFileSync(authFile, "{}");
    vi.stubEnv("REGISTRY_AUTH_FILE", authFile);
    spawnMock.mockImplementation(() => spawnResult(0));

    await run(fixture.ctx);

    const orasArgs = spawnMock.mock.calls
      .map((call) => call[1])
      .find((args): args is readonly string[] => Array.isArray(args) && args.includes("push"));
    if (orasArgs === undefined) throw new Error("oras push was not invoked");
    expect(orasArgs).toContain("--registry-config");
    expect(orasArgs).toContain(authFile);
  });

  it("throws when REGISTRY_AUTH_FILE points to a missing file", async () => {
    using fixture = loadFixture(import.meta.dirname, PUSH_FIXTURE);
    setUpPushEnv(PUSH_FIXTURE);
    vi.stubEnv("REGISTRY_AUTH_FILE", "/nonexistent/auth.json");

    await expect(run(fixture.ctx)).rejects.toThrow(/REGISTRY_AUTH_FILE/);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("bootstraps oras through the default downloader when nothing is cached", async () => {
    using fixture = loadFixture(import.meta.dirname, PUSH_FIXTURE);
    setUpPushEnv(PUSH_FIXTURE, { seedCache: false });
    const suffix = orasAssetSuffix(process.platform, process.arch);
    if (suffix === null) throw new Error("unsupported test platform");
    mockFetch({
      [`https://github.com/oras-project/oras/releases/download/v1.2.2/oras_1.2.2_${suffix}.tar.gz`]:
        { body: "fake-archive", status: 200, ok: true },
    });
    const trace: TraceEntry[] = [];
    spawnMock.mockImplementation(
      createFakeSpawnSync({ workspacePath: fixture.ctx.workspacePath, commands: {}, trace }),
    );

    await run(fixture.ctx);

    expect(trace.map((entry) => entry.tool)).toEqual(["tar", "oras"]);
    expect(trace[0]?.args).toEqual(["-xzf", "<tmp>/bin/oras.tar.gz", "-C", "<tmp>/bin", "oras"]);
  });
});

// ---------------------------------------------------------------------------
// readPluginAnnotations
// ---------------------------------------------------------------------------

describe("readPluginAnnotations", () => {
  it("returns the plugin name → annotation value map", () => {
    using dir = makeTempDir();
    const file = path.join(dir.path, ".source-prep", "plugin-annotations.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ foo: "AAA=", bar: "BBB=" }));
    const log = vi.fn();

    expect(readPluginAnnotations(dir.path, log)).toEqual({ foo: "AAA=", bar: "BBB=" });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("2 plugin annotations"));
  });

  it("throws on invalid JSON", () => {
    using dir = makeTempDir();
    const file = path.join(dir.path, ".source-prep", "plugin-annotations.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ not json");

    expect(() => readPluginAnnotations(dir.path, vi.fn())).toThrow(
      /Failed to read plugin annotations/,
    );
  });

  it("throws when the content is not a JSON object", () => {
    using dir = makeTempDir();
    const file = path.join(dir.path, ".source-prep", "plugin-annotations.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "[]");

    expect(() => readPluginAnnotations(dir.path, vi.fn())).toThrow(/must be a JSON object/);
  });

  it("throws when an annotation value is not a string", () => {
    using dir = makeTempDir();
    const file = path.join(dir.path, ".source-prep", "plugin-annotations.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ foo: 42 }));

    expect(() => readPluginAnnotations(dir.path, vi.fn())).toThrow(/value for 'foo'/);
  });
});

// ---------------------------------------------------------------------------
// Image references
// ---------------------------------------------------------------------------

describe("sanitizeTag", () => {
  it("keeps valid tag characters", () => {
    expect(sanitizeTag("release-1.6_beta")).toBe("release-1.6_beta");
  });

  it("replaces invalid characters with dashes", () => {
    expect(sanitizeTag("feature/workspaces")).toBe("feature-workspaces");
  });

  it("strips a leading dot or dash", () => {
    expect(sanitizeTag(".hidden-branch")).toBe("hidden-branch");
  });

  it("falls back to 'unknown' when nothing remains", () => {
    expect(sanitizeTag("///")).toBe("unknown");
  });
});

describe("buildImageRef", () => {
  it("composes registry, sanitized branch, and workspace name", () => {
    expect(buildImageRef("quay.io/rhdh/prepared-sources", "main", "topology")).toBe(
      "quay.io/rhdh/prepared-sources:main--topology",
    );
    expect(buildImageRef("reg", "feat/x", "ws")).toBe("reg:feat-x--ws");
  });
});

// ---------------------------------------------------------------------------
// oras bootstrap
// ---------------------------------------------------------------------------

describe("findOrasOnPath", () => {
  it("returns the first executable oras on PATH", () => {
    using dir = makeTempDir();
    const orasPath = path.join(dir.path, "oras");
    fs.writeFileSync(orasPath, "binary");
    fs.chmodSync(orasPath, 0o755);
    vi.stubEnv("PATH", path.join(dir.path, "missing-dir") + path.delimiter + dir.path);

    expect(findOrasOnPath()).toBe(orasPath);
  });

  it("returns null when oras is not on PATH", () => {
    using dir = makeTempDir();
    vi.stubEnv("PATH", dir.path);

    expect(findOrasOnPath()).toBeNull();
  });

  it("returns null when PATH is unset", () => {
    const original = process.env.PATH;
    delete process.env.PATH;
    try {
      expect(findOrasOnPath()).toBeNull();
    } finally {
      if (original !== undefined) process.env.PATH = original;
    }
  });
});

describe("orasAssetSuffix", () => {
  it("maps supported platforms and architectures", () => {
    expect(orasAssetSuffix("linux", "x64")).toBe("linux_amd64");
    expect(orasAssetSuffix("darwin", "arm64")).toBe("darwin_arm64");
  });

  it("returns null for unsupported platforms", () => {
    expect(orasAssetSuffix("win32", "x64")).toBeNull();
  });

  it("returns null for unsupported architectures", () => {
    expect(orasAssetSuffix("linux", "ia32")).toBeNull();
  });
});

describe("defaultDownloadOras", () => {
  it("downloads and extracts the oras release", async () => {
    mockFetch({
      "https://github.com/oras-project/oras/releases/download/v1.2.2/oras_1.2.2_linux_amd64.tar.gz":
        { body: "fake-archive", status: 200, ok: true },
    });
    using dir = makeTempDir();
    spawnMock.mockImplementation((file, args) => {
      if (file === "tar") {
        const installDir = args?.at(-2);
        if (installDir !== undefined) {
          fs.writeFileSync(path.join(installDir, "oras"), "fake oras binary");
        }
      }
      return spawnResult(0);
    });

    const bin = await defaultDownloadOras(dir.path, "linux", "x64");

    expect(bin).toBe(path.join(dir.path, "oras"));
    expect(fs.existsSync(path.join(dir.path, "oras.tar.gz"))).toBe(true);
    expect((fs.statSync(bin).mode & 0o755) === 0o755).toBe(true);
  });

  it("throws when the download fails", async () => {
    mockFetch({
      "https://github.com/oras-project/oras/releases/download/v1.2.2/oras_1.2.2_linux_amd64.tar.gz":
        { body: null, status: 404, ok: false },
    });
    using dir = makeTempDir();

    await expect(defaultDownloadOras(dir.path, "linux", "x64")).rejects.toThrow(
      /Failed to download oras/,
    );
  });

  it("throws on unsupported platforms", async () => {
    using dir = makeTempDir();

    await expect(defaultDownloadOras(dir.path, "win32", "x64")).rejects.toThrow(
      /Cannot bootstrap oras/,
    );
  });

  it("throws a clear error when tar extraction fails", async () => {
    mockFetch({
      "https://github.com/oras-project/oras/releases/download/v1.2.2/oras_1.2.2_linux_amd64.tar.gz":
        { body: "fake-archive", status: 200, ok: true },
    });
    using dir = makeTempDir();
    spawnMock.mockImplementation(() => spawnResult(1, "", "tar: archive is corrupt\n"));

    await expect(defaultDownloadOras(dir.path, "linux", "x64")).rejects.toThrow(
      /Failed to extract oras[\s\S]*archive is corrupt/,
    );
  });
});

describe("ensureOras", () => {
  it("returns the PATH binary without downloading", async () => {
    using dir = makeTempDir();
    const orasPath = path.join(dir.path, "oras");
    fs.writeFileSync(orasPath, "binary");
    fs.chmodSync(orasPath, 0o755);
    vi.stubEnv("PATH", dir.path);
    const downloadOras = vi.fn();

    await expect(ensureOras({ downloadOras })).resolves.toBe(orasPath);
    expect(downloadOras).not.toHaveBeenCalled();
  });

  it("returns a cached binary from the install directory", async () => {
    using cache = makeTempDir();
    const cached = path.join(cache.path, "oras");
    fs.writeFileSync(cached, "binary");
    fs.chmodSync(cached, 0o755);
    vi.stubEnv("PATH", "");
    const downloadOras = vi.fn();

    await expect(ensureOras({ downloadOras }, cache.path)).resolves.toBe(cached);
    expect(downloadOras).not.toHaveBeenCalled();
  });

  it("downloads into the install directory when nothing is cached", async () => {
    using cache = makeTempDir();
    vi.stubEnv("PATH", "");
    const downloadOras = vi.fn(async (installDir: string) => path.join(installDir, "oras"));

    await expect(ensureOras({ downloadOras }, cache.path)).resolves.toBe(
      path.join(cache.path, "oras"),
    );
    expect(downloadOras).toHaveBeenCalledWith(cache.path);
  });
});

describe("runWithDeps", () => {
  it("bootstraps oras through the injected dependency", async () => {
    using fixture = loadFixture(import.meta.dirname, PUSH_FIXTURE);
    setUpPushEnv(PUSH_FIXTURE, { seedCache: false });
    const downloadOras = vi.fn(async (installDir: string) => path.join(installDir, "oras"));
    spawnMock.mockImplementation(() => spawnResult(0));

    await runWithDeps(fixture.ctx, { downloadOras });

    expect(downloadOras).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });
});
