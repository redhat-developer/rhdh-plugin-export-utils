import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { isRecord } from "./misc-utils.ts";
import { readSourceFile } from "./source.ts";
import type { ModuleContext } from "./pipeline.ts";
import {
  createFakeSpawnSync,
  type FakeCommandsConfig,
  type TraceEntry,
} from "./testing/fake-commands.ts";

// ---------------------------------------------------------------------------
// Fetch mocking
// ---------------------------------------------------------------------------

export type MockFetchResponse = {
  body: unknown;
  status?: number;
  ok?: boolean;
};

function isMockFetchResponse(value: object): value is MockFetchResponse {
  return "body" in value;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Stub global `fetch` with a URL → response mapping.
 *
 * Values can be plain objects (treated as 200 OK JSON bodies) or
 * `MockFetchResponse` objects for control over status/ok.
 *
 * Unmocked URLs cause the returned `fetch` to throw, making tests fail fast
 * if unexpected network calls happen. Call `vi.restoreAllMocks()` (or rely on
 * the `afterEach` below) to restore the real `fetch`.
 */
export function mockFetch(
  mappings: Record<string, object>,
  options?: { unmockedBehavior?: "throw" | "empty" },
): void {
  const behavior = options?.unmockedBehavior ?? "throw";
  vi.stubGlobal("fetch", (input: string | URL | Request): Promise<Response> => {
    let url: string;
    if (typeof input === "string") {
      url = input;
    } else if (input instanceof URL) {
      url = input.href;
    } else {
      url = input.url;
    }
    if (url in mappings) {
      const raw = mappings[url];
      if (raw === undefined) {
        return Promise.reject(new Error(`unmocked fetch: ${url}`));
      }
      if (isMockFetchResponse(raw)) {
        return Promise.resolve(jsonResponse(raw.body, raw.status ?? 200));
      }
      return Promise.resolve(jsonResponse(raw));
    }
    if (behavior === "empty") {
      return Promise.resolve(jsonResponse(null, 404));
    }
    return Promise.reject(new Error(`unmocked fetch: ${url}`));
  });
}

/** Assertion helpers scoped to a single directory. */
export interface DirAssertions {
  readFile(relativePath: string): string;
  expectFile(relativePath: string, expected: string): void;
  expectNoFile(relativePath: string): void;
  listFiles(): string[];
  expectMatchesDir(expectedDir: string): void;
}

export interface ModuleFixture extends Disposable {
  ctx: ModuleContext;
  workspace: DirAssertions;
  overlay: DirAssertions;
  /**
   * Assert that workspace and overlay match the `output/workspace/` and
   * `output/overlay/` directories in the fixture (when present).
   */
  expectMatchesExpected(): void;
}

export interface TempDir extends Disposable {
  readonly path: string;
}

export function makeTempDir(): TempDir {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prepare-sources-"));
  return {
    path: dir,
    [Symbol.dispose]() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function listFilesRecursive(dir: string, base = ""): string[] {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(path.join(dir, entry.name), rel));
    } else {
      files.push(rel);
    }
  }
  return files.toSorted((a, b) => a.localeCompare(b));
}

function readAllFiles(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const file of listFilesRecursive(dir)) {
    result[file] = fs.readFileSync(path.join(dir, file), "utf8");
  }
  return result;
}

function dirAssertions(baseDir: string): DirAssertions {
  return {
    readFile(relativePath: string): string {
      return fs.readFileSync(path.join(baseDir, relativePath), "utf8");
    },
    expectFile(relativePath: string, expected: string): void {
      const fullPath = path.join(baseDir, relativePath);
      expect(fs.existsSync(fullPath), `expected ${relativePath} to exist`).toBe(true);
      expect(fs.readFileSync(fullPath, "utf8")).toBe(expected);
    },
    expectNoFile(relativePath: string): void {
      const fullPath = path.join(baseDir, relativePath);
      expect(fs.existsSync(fullPath), `expected ${relativePath} not to exist`).toBe(false);
    },
    listFiles(): string[] {
      return listFilesRecursive(baseDir);
    },
    expectMatchesDir(expectedDir: string): void {
      expect(readAllFiles(baseDir)).toEqual(readAllFiles(expectedDir));
    },
  };
}

/**
 * Load a test fixture from `__fixtures__/<name>/` relative to the test file.
 *
 * Convention — each subdirectory under `__fixtures__/` is a test case:
 *
 * ```
 * __fixtures__/<name>/
 * ├── overlay-name          → (optional) overlay workspace name, e.g. `backstage`
 * ├── root/                 → (optional) repo-root files, see below
 * ├── input/
 * │   ├── workspace/        → temp workspace (use plugins/, packages/, …)
 * │   ├── overlay/        → workspace overlay (plugins-list.yaml, source.json)
 * │   └── overlay-root/   → (optional) overlay repo root (tier lists, …)
 * └── output/
 *     ├── workspace/        → asserted against workspace after run
 *     └── overlay/          → asserted against overlay after run
 * ```
 *
 * `source.json` lives in `input/overlay/` — same as in production.
 *
 * **Repo-root convention (`root/`):** When a `root/` directory exists at the
 * fixture level, the workspace is placed inside a `<temp>/workspaces/test/`
 * structure and the `root/` contents are copied to `<temp>/`. This simulates a
 * non-flat monorepo where the workspace is a subdirectory of the repo root.
 * `ctx.workspacePath` points to the nested workspace; modules that compute
 * `path.resolve(workspacePath, '../..')` reach the repo root naturally.
 *
 * `output/` is optional. For each side (workspace, overlay):
 * - If `output/<side>/` exists → assert it matches that directory.
 * - If `output/<side>/` is absent → assert no changes from `input/<side>/`.
 *
 * **Workspace layout:** Prefer realistic monorepo shapes under `input/workspace/`:
 * exportable plugins in `plugins/<name>/`, non-plugin packages in
 * `packages/<name>/`, infrastructure shells in `packages/app` (etc.). Match
 * `plugins-list.yaml` paths to that layout (`plugins/foo:` for Backstage-style
 * workspaces; `packages/foo:` for flat repos such as gitlab). Include
 * `dist-dynamic/` under a plugin when the scenario needs post-export state.
 * Avoid arbitrary nesting (e.g. `lib/foo/`) unless the test targets that edge case.
 *
 * **Overlay root:** When `input/overlay-root/` exists (parallel to `root/` for
 * the source repo), its contents are copied to a temp overlay repo root and
 * `input/overlay/` is placed at `workspaces/<fixture-name>/` (the fixture
 * directory name is the workspace name for tier-list entries like
 * `<fixture-name>/plugins/foo`). When the case title and the overlay workspace
 * identity must differ — e.g. a module whose behavior is selected by a specific
 * workspace name like `backstage` — put that name in `overlay-name`; the
 * overlay is then placed at `workspaces/<overlay-name>/` instead, and
 * `input/overlay-root/` becomes optional.
 *
 * @param testDir      Pass `import.meta.dirname` from your test file.
 * @param name         Fixture subdirectory name under the fixtures dir.
 * @param fixturesDir  Subdirectory name containing fixtures (default: `__fixtures__`).
 */
/**
 * Set up the overlay temp dir for a fixture, honoring optional
 * `input/overlay-root/` and `overlay-name` files (see `loadFixture`).
 */
function setUpOverlayDir(
  fixtureDir: string,
  name: string,
): { overlayDir: TempDir; overlayRootDir: TempDir | undefined } {
  const inputOverlay = path.join(fixtureDir, "input", "overlay");
  const inputOverlayRoot = path.join(fixtureDir, "input", "overlay-root");
  const overlayNameFile = path.join(fixtureDir, "overlay-name");
  const overlayName = fs.existsSync(overlayNameFile)
    ? fs.readFileSync(overlayNameFile, "utf8").trim()
    : undefined;

  if (overlayName === undefined && !fs.existsSync(inputOverlayRoot)) {
    const overlayDir = makeTempDir();
    if (fs.existsSync(inputOverlay)) fs.cpSync(inputOverlay, overlayDir.path, { recursive: true });
    return { overlayDir, overlayRootDir: undefined };
  }

  if (overlayName !== undefined && !/^[\w-][\w.-]*$/.test(overlayName)) {
    throw new Error(`invalid overlay-name in fixture ${name}: '${overlayName}'`);
  }
  const overlayRootDir = makeTempDir();
  if (fs.existsSync(inputOverlayRoot)) {
    fs.cpSync(inputOverlayRoot, overlayRootDir.path, { recursive: true });
  }
  // The overlay lives inside the root temp dir; disposal of the root cleans it.
  const overlayPath = path.join(overlayRootDir.path, "workspaces", overlayName ?? name);
  fs.mkdirSync(overlayPath, { recursive: true });
  if (fs.existsSync(inputOverlay)) fs.cpSync(inputOverlay, overlayPath, { recursive: true });
  return { overlayDir: { path: overlayPath, [Symbol.dispose]() {} }, overlayRootDir };
}

export function loadFixture(
  testDir: string,
  name: string,
  fixturesDir = "__fixtures__",
): ModuleFixture {
  const fixtureDir = path.join(testDir, fixturesDir, name);
  if (!fs.existsSync(fixtureDir)) {
    throw new Error(`fixture not found: '${fixtureDir}'`);
  }

  const workspaceDir = makeTempDir();
  let workspacePath = workspaceDir.path;
  let repoRootDir: TempDir | undefined;

  const inputWorkspace = path.join(fixtureDir, "input", "workspace");
  if (fs.existsSync(inputWorkspace))
    fs.cpSync(inputWorkspace, workspaceDir.path, { recursive: true });

  // Fixtures must not commit symlinks: a repo consumed as a GitHub Action
  // fails to extract when its tarball contains one. `input/symlinks.json`
  // declares them as `{ path, target }` pairs relative to the workspace root
  // and they are created here, in the temp copy.
  const symlinkFile = path.join(fixtureDir, "input", "symlinks.json");
  if (fs.existsSync(symlinkFile)) {
    const symlinks: { path: string; target: string }[] = JSON.parse(
      fs.readFileSync(symlinkFile, "utf8"),
    );
    for (const { path: relPath, target } of symlinks) {
      const linkPath = path.join(workspaceDir.path, relPath);
      fs.mkdirSync(path.dirname(linkPath), { recursive: true });
      fs.symlinkSync(target, linkPath, "file");
    }
  }

  const { overlayDir, overlayRootDir } = setUpOverlayDir(fixtureDir, name);

  const fixtureRootDir = path.join(fixtureDir, "root");
  if (fs.existsSync(fixtureRootDir)) {
    repoRootDir = makeTempDir();
    const wsSubdir = path.join(repoRootDir.path, "workspaces", "test");
    fs.mkdirSync(path.dirname(wsSubdir), { recursive: true });
    fs.renameSync(workspaceDir.path, wsSubdir);
    fs.cpSync(fixtureRootDir, repoRootDir.path, { recursive: true });
    workspacePath = wsSubdir;
  }

  const sourcePath = path.join(overlayDir.path, "source.json");
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`fixture ${name} is missing input/overlay/source.json`);
  }
  const source = readSourceFile(sourcePath);
  const overlayRepoRoot = overlayRootDir?.path ?? path.resolve(overlayDir.path, "../..");

  const ctx: ModuleContext = {
    workspacePath,
    overlayPath: overlayDir.path,
    overlayRepoRoot,
    source,
    log: vi.fn(),
  };

  const workspace = dirAssertions(workspacePath);
  const overlay = dirAssertions(overlayDir.path);

  return {
    ctx,
    workspace,
    overlay,
    expectMatchesExpected(): void {
      const outputDir = path.join(fixtureDir, "output");
      const expectedWorkspace = path.join(outputDir, "workspace");
      if (fs.existsSync(expectedWorkspace)) {
        workspace.expectMatchesDir(expectedWorkspace);
      } else if (fs.existsSync(inputWorkspace)) {
        workspace.expectMatchesDir(inputWorkspace);
      }

      const expectedOverlay = path.join(outputDir, "overlay");
      const inputOverlay = path.join(fixtureDir, "input", "overlay");
      if (fs.existsSync(expectedOverlay)) {
        overlay.expectMatchesDir(expectedOverlay);
      } else if (fs.existsSync(inputOverlay)) {
        overlay.expectMatchesDir(inputOverlay);
      }
    },
    [Symbol.dispose]() {
      workspaceDir[Symbol.dispose]();
      repoRootDir?.[Symbol.dispose]();
      overlayRootDir?.[Symbol.dispose]();
      overlayDir[Symbol.dispose]();
    },
  };
}

/**
 * Auto-generate test cases from all `__fixtures__/<name>/` directories.
 *
 * Each fixture becomes a distinct `it()` test case named after the directory.
 * - If `output/` exists → runs the module and asserts output matches.
 * - If `output/` is absent → runs and asserts no changes to input.
 * - If an `error` file exists → asserts the module rejects with that message;
 *   also compares the resulting trees if the fixture supplies `output/`.
 *
 * Use this as the standard test body for a module. For cases needing extra
 * assertions (e.g. checking log calls), add explicit tests alongside using
 * `loadFixture` directly.
 *
 * @param testDir  Pass `import.meta.dirname` from your test file.
 * @param run      The module's `run` function.
 * @param options  Optional hooks:
 *   - `setup(fixture, fixtureDir)` — called before each fixture's module run.
 *     Use for per-fixture mocking (e.g. `mockFetch` from network response
 *     fixture files). Cleanup is handled by `afterEach` / `vi.restoreAllMocks`.
 */
export function testInputOutputExpectations(
  testDir: string,
  run: (ctx: ModuleContext) => Promise<void>,
  options?: { setup?: (fixture: ModuleFixture, fixtureDir: string) => void },
): void {
  const fixturesDir = path.join(testDir, "__fixtures__");
  if (!fs.existsSync(fixturesDir)) {
    throw new Error(`__fixtures__/ not found at '${fixturesDir}'`);
  }

  const fixtures = fs
    .readdirSync(fixturesDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .toSorted();

  describe("fixtures", () => {
    for (const name of fixtures) {
      it(name, async () => {
        const fixtureDir = path.join(fixturesDir, name);
        using fixture = loadFixture(testDir, name);
        options?.setup?.(fixture, fixtureDir);
        const errorFile = path.join(fixtureDir, "error");

        if (fs.existsSync(errorFile)) {
          const raw = fs.readFileSync(errorFile, "utf8").trim();
          const expected =
            raw.startsWith("/") && raw.endsWith("/") ? new RegExp(raw.slice(1, -1)) : raw;
          await expect(run(fixture.ctx)).rejects.toThrow(expected);
          if (!fs.existsSync(path.join(fixtureDir, "output"))) return;
        } else {
          await run(fixture.ctx);
        }
        fixture.expectMatchesExpected();
      });
    }
  });
}

// ---------------------------------------------------------------------------
// External command harness
// ---------------------------------------------------------------------------

/**
 * Intercept the external commands a module spawns and record every
 * invocation.
 *
 * Requires the test file to mock `node:child_process` with a `vi.fn()` in
 * place of `spawnSync` (hoisted per test file):
 *
 * ```ts
 * vi.mock("node:child_process", async (importOriginal) => {
 *   const actual = await importOriginal<typeof import("node:child_process")>();
 *   return { ...actual, spawnSync: vi.fn() };
 * });
 * ```
 *
 * This function programs that mock with the typed, in-process fakes from
 * `lib/testing/fake-commands.ts` (`yarn`, `skopeo`, `podman`, and the shared
 * export script), so no real command runs. Invocations are recorded as
 * `{ tool, args, cwd }` entries — plus the export script's `INPUTS_*`
 * environment — to an in-memory trace.
 *
 * When `fixtureDir` is given, the trace is compared against the fixture's
 * `expected-commands.json` after the test, and a `commands-config.json` at
 * the fixture root (outside the compared trees) configures failure modes via
 * {@link FakeCommandsConfig}.
 */
export function setUpCommandHarness(fixture: ModuleFixture, fixtureDir?: string): void {
  const configPath =
    fixtureDir === undefined ? undefined : path.join(fixtureDir, "commands-config.json");
  const rawConfig: unknown =
    configPath !== undefined && fs.existsSync(configPath)
      ? JSON.parse(fs.readFileSync(configPath, "utf8"))
      : {};
  const raw = isRecord(rawConfig) ? rawConfig : {};
  const missing = Array.isArray(raw.missingAnnotation) ? raw.missingAnnotation : [];
  const commands: FakeCommandsConfig = {
    ...(typeof raw.failYarn === "string" ? { failYarn: raw.failYarn } : {}),
    ...(typeof raw.failExport === "string" ? { failExport: raw.failExport } : {}),
    ...(typeof raw.skipExport === "string" ? { skipExport: raw.skipExport } : {}),
    missingAnnotation: missing.filter((value): value is string => typeof value === "string"),
    ...(raw.failPodman === true ? { failPodman: true } : {}),
    ...(raw.noSkopeo === true ? { noSkopeo: true } : {}),
    ...(raw.mutateLockfileOnFocus === true ? { mutateLockfileOnFocus: true } : {}),
    ...(typeof raw.gitBranch === "string" ? { gitBranch: raw.gitBranch } : {}),
    ...(raw.failOras === true ? { failOras: true } : {}),
  };
  const trace: TraceEntry[] = [];

  vi.mocked(spawnSync).mockReset();
  vi.mocked(spawnSync).mockImplementation(
    createFakeSpawnSync({ workspacePath: fixture.ctx.workspacePath, commands, trace }),
  );

  onTestFinished(() => {
    try {
      if (fixtureDir !== undefined) {
        const expectedPath = path.join(fixtureDir, "expected-commands.json");
        const expected: unknown = JSON.parse(fs.readFileSync(expectedPath, "utf8"));
        expect(trace, "external command invocations in order").toEqual(expected);
      }
    } finally {
      vi.mocked(spawnSync).mockReset();
    }
  });
}
