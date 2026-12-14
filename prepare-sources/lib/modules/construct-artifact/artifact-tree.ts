import fs from "node:fs";
import path from "node:path";

/**
 * Builds the artifact content tree on disk.
 *
 * The artifact layout mirrors the downstream repository structure so that a
 * consumer can extract it at the repository root with no path mapping:
 *
 * ```
 * <destDir>/
 * ├── workspaces/<workspaceName>/…                     (prepared source)
 * └── overlay-repo/workspaces/<workspaceName>/plugins-list.yaml
 * ```
 *
 * Content is declared explicitly — only the paths below are staged, everything
 * else in the workspace is ignored:
 *
 * - Root files: `package.json`, `yarn.lock`, `tsconfig.json`, `.yarnrc.yml`
 * - `.yarn/` (except `cache/` and `install-state.gz`) — the Yarn binary
 *   (`releases/`) and any Yarn plugins referenced by `.yarnrc.yml`
 * - `plugins/` and `packages/` source trees, minus build output and VCS data
 * - Inside any `dist-dynamic/`: only `package.json`, `yarn.lock`, and
 *   `embedded/<pkg>/package.json` (dynamic-plugin dependency metadata)
 *
 * Symlinks are rejected everywhere in the staged trees: following one could
 * copy runner-local files into the pushed artifact, and skipping one would
 * silently drop content.
 */

/** Name of the package manifest file staged at every level it appears. */
const PACKAGE_JSON_FILE = "package.json";

/** Files at the workspace root that are part of the artifact. */
const ROOT_FILES = [PACKAGE_JSON_FILE, "yarn.lock", "tsconfig.json", ".yarnrc.yml"] as const;

/**
 * Directory names never staged from `plugins/` and `packages/`, at any depth:
 * VCS data, inter-module metadata, install trees, and build output (which the
 * consumer regenerates).
 */
const EXCLUDED_DIR_NAMES = new Set([
  ".git",
  ".source-prep",
  "node_modules",
  "dist",
  "dist-types",
  "dist-scalprum",
]);

/** Files kept inside a `dist-dynamic/` directory. */
const DIST_DYNAMIC_FILES = new Set([PACKAGE_JSON_FILE, "yarn.lock"]);

/** Workspace package roots whose source trees are staged. */
const PACKAGE_ROOTS = ["plugins", "packages"] as const;

export interface BuildArtifactTreeParams {
  /** Prepared source workspace directory. */
  workspacePath: string;
  /** Overlay workspace directory containing the filtered `plugins-list.yaml`. */
  overlayPath: string;
  /** Workspace name used in the artifact's `workspaces/` and `overlay-repo/` paths. */
  workspaceName: string;
  /** Destination directory for the staged tree (created if needed). */
  destDir: string;
  log: (message: string) => void;
}

/** Number of files staged so far. */
interface CopyState {
  files: number;
}

function symlinkStagingError(src: string): Error {
  return new Error(
    `Symlink encountered while staging '${src}': the artifact content must be a real file tree`,
  );
}

/**
 * Reject a symlink entry from a directory listing. Dirents report the link's
 * own type, so the check never follows the target.
 */
function assertEntryNotSymlink(entry: fs.Dirent, src: string): void {
  if (entry.isSymbolicLink()) throw symlinkStagingError(src);
}

/** Reject a symlink at a known path, addressed by name rather than readdir. */
function assertPathNotSymlink(src: string): void {
  if (fs.lstatSync(src).isSymbolicLink()) throw symlinkStagingError(src);
}

/** Copy a file, creating parent directories as needed. */
function copyFile(src: string, dest: string, state: CopyState): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  state.files++;
}

/**
 * Copy a `dist-dynamic/` directory, keeping only the dynamic-plugin dependency
 * metadata: `package.json`, `yarn.lock`, and each embedded package's
 * `package.json`. Everything else (JS bundles, private `node_modules/`, embedded
 * JS source) is dropped — the consumer regenerates it.
 */
function copyDistDynamicPruned(srcDir: string, destDir: string, state: CopyState): void {
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    assertEntryNotSymlink(entry, src);
    if (entry.isFile() && DIST_DYNAMIC_FILES.has(entry.name)) {
      copyFile(src, dest, state);
    } else if (entry.isDirectory() && entry.name === "embedded") {
      copyEmbeddedMetadata(src, dest, state);
    }
  }
}

/** Copy `embedded/<pkg>/package.json` — one metadata file per embedded package. */
function copyEmbeddedMetadata(srcDir: string, destDir: string, state: CopyState): void {
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    assertEntryNotSymlink(entry, path.join(srcDir, entry.name));
    if (!entry.isDirectory()) continue;
    const pkgJson = path.join(srcDir, entry.name, PACKAGE_JSON_FILE);
    if (!fs.existsSync(pkgJson) || !fs.statSync(pkgJson).isFile()) continue;
    assertPathNotSymlink(pkgJson);
    copyFile(pkgJson, path.join(destDir, entry.name, PACKAGE_JSON_FILE), state);
  }
}

/**
 * Recursively copy a source tree, skipping excluded directories and pruning
 * `dist-dynamic/` directories to their dependency metadata.
 */
function copySourceTree(srcDir: string, destDir: string, state: CopyState): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    assertEntryNotSymlink(entry, src);
    if (entry.isDirectory()) {
      if (EXCLUDED_DIR_NAMES.has(entry.name)) continue;
      if (entry.name === "dist-dynamic") {
        copyDistDynamicPruned(src, dest, state);
      } else {
        copySourceTree(src, dest, state);
      }
    } else {
      copyFile(src, dest, state);
    }
  }
}

/** Copy `.yarn/` except the dependency cache and install state. */
function copyYarnDir(workspacePath: string, destDir: string, state: CopyState): void {
  const srcDir = path.join(workspacePath, ".yarn");
  if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) return;
  assertPathNotSymlink(srcDir);

  const walk = (src: string, dest: string): void => {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (entry.name === "cache" && entry.isDirectory()) continue;
      if (entry.isFile() && entry.name === "install-state.gz") continue;
      const entrySrc = path.join(src, entry.name);
      const entryDest = path.join(dest, entry.name);
      assertEntryNotSymlink(entry, entrySrc);
      if (entry.isDirectory()) {
        walk(entrySrc, entryDest);
      } else {
        copyFile(entrySrc, entryDest, state);
      }
    }
  };
  walk(srcDir, path.join(destDir, ".yarn"));
}

/**
 * Stage the artifact content tree for one workspace.
 *
 * @throws When the filtered `plugins-list.yaml` is missing from the overlay
 *   workspace — the artifact is unusable without it.
 */
export function buildArtifactTree(params: BuildArtifactTreeParams): void {
  const state: CopyState = { files: 0 };
  const stagedWorkspace = path.join(params.destDir, "workspaces", params.workspaceName);
  fs.mkdirSync(stagedWorkspace, { recursive: true });

  for (const name of ROOT_FILES) {
    const src = path.join(params.workspacePath, name);
    if (fs.existsSync(src)) {
      assertPathNotSymlink(src);
      copyFile(src, path.join(stagedWorkspace, name), state);
    }
  }

  copyYarnDir(params.workspacePath, stagedWorkspace, state);

  for (const root of PACKAGE_ROOTS) {
    const srcDir = path.join(params.workspacePath, root);
    if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) continue;
    assertPathNotSymlink(srcDir);
    copySourceTree(srcDir, path.join(stagedWorkspace, root), state);
  }

  const pluginsList = path.join(params.overlayPath, "plugins-list.yaml");
  if (!fs.existsSync(pluginsList)) {
    throw new Error(`Filtered plugins-list.yaml not found in overlay workspace: '${pluginsList}'`);
  }
  assertPathNotSymlink(pluginsList);
  const stagedOverlay = path.join(
    params.destDir,
    "overlay-repo",
    "workspaces",
    params.workspaceName,
  );
  copyFile(pluginsList, path.join(stagedOverlay, "plugins-list.yaml"), state);

  params.log(`staged ${state.files} files for artifact content`);
}
