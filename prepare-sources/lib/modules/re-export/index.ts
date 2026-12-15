import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeJsonFile } from "../../fs-utils.ts";
import { isRecord } from "../../misc-utils.ts";
import type { ModuleContext } from "../../pipeline.ts";
import { run as seedFrontendLockfiles } from "../seed-frontend-lockfiles/index.ts";

const PLUGINS_LIST_FILE = "plugins-list.yaml";
const INITIAL_EXPORT_SUFFIX = ".initial-export";
const SOURCE_PREP_DIR = ".source-prep";
const ANNOTATION_KEY = "io.backstage.dynamic-packages";
const IMAGE_REPOSITORY_PREFIX = "localhost/rhdh";
const DEFAULT_CLI_PACKAGE = "@red-hat-developer-hub/cli";
const TEMP_PLUGINS_FILE = ".re-export.tmp.yaml";
const MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_EXPORT_SCRIPT = path.resolve(
  import.meta.dirname,
  "../../../../export-dynamic/export-dynamic.sh",
);

/** A parsed `plugins-list.yaml` entry: plugin path plus optional export args. */
export interface PluginsListEntry {
  /** Plugin folder path relative to the workspace root (text before the first `:`). */
  pluginPath: string;
  /** Optional export CLI arguments (text after the first `:`, spaces trimmed). */
  args: string;
}

/**
 * Parse `plugins-list.yaml` lines. The `:` separates the plugin folder path
 * from the optional export CLI arguments, so it may be omitted when there
 * are none. Comment and blank lines are skipped. No YAML-style `- ` marker
 * is stripped — a marker line resolves to a folder that does not exist and
 * is skipped by the caller, mirroring the shared export script.
 */
export function parsePluginsList(content: string): PluginsListEntry[] {
  const entries: PluginsListEntry[] = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colon = trimmed.indexOf(":");
    const pluginPath = colon === -1 ? trimmed : trimmed.slice(0, colon);
    const args = colon === -1 ? "" : trimmed.slice(colon + 1).trim();
    if (!pluginPath) continue;
    entries.push({ pluginPath, args });
  }
  return entries;
}

/** Find all `dist-dynamic/` directories under a workspace root. */
export function findDistDynamicDirs(workspacePath: string): string[] {
  return fs
    .globSync(path.join(workspacePath, "**", "dist-dynamic", ""))
    .filter((dir) => !dir.split(path.sep).includes("node_modules"))
    .toSorted((a, b) => a.localeCompare(b));
}

/** Extract the plugin name from an image tag (`…/plugin-name:version`). */
export function pluginNameFromTag(tag: string): string {
  const withoutPath = tag.slice(tag.lastIndexOf("/") + 1);
  const colon = withoutPath.indexOf(":");
  return colon === -1 ? withoutPath : withoutPath.slice(0, colon);
}

/** Read the `io.backstage.dynamic-packages` annotation from a raw manifest. */
export function readAnnotation(manifestJson: string): string | undefined {
  const raw: unknown = JSON.parse(manifestJson);
  if (!isRecord(raw)) return undefined;
  const annotations = raw.annotations;
  if (!isRecord(annotations)) return undefined;
  const value = annotations[ANNOTATION_KEY];
  return typeof value === "string" ? value : undefined;
}

/**
 * Read the `io.backstage.dynamic-packages` annotation from a locally built
 * image, mirroring the transport fallbacks of validate-plugin-payload.sh:
 * `skopeo containers-storage` first (blocked by unshare restrictions on some
 * GitHub-hosted runners), then `skopeo docker-daemon`, then the container
 * tool's own image inspect (Annotations, then Config.Labels).
 */
export function readDynamicPackagesAnnotation(tag: string, cwd: string): string | undefined {
  for (const transport of [`containers-storage:${tag}`, `docker-daemon:${tag}`]) {
    try {
      const annotation = readAnnotation(
        execCapture("skopeo", ["inspect", "--raw", transport], { cwd }),
      );
      if (annotation !== undefined && annotation !== "") return annotation;
    } catch {
      // transport unavailable or image not present there — try the next
    }
  }
  for (const template of [
    `{{index .Annotations "${ANNOTATION_KEY}"}}`,
    `{{index .Config.Labels "${ANNOTATION_KEY}"}}`,
  ]) {
    try {
      const annotation = execCapture("podman", ["image", "inspect", "--format", template, tag], {
        cwd,
      }).trim();
      if (annotation !== "" && annotation !== "<no value>") return annotation;
    } catch {
      // podman unavailable or image not present — try the next template
    }
  }
  return undefined;
}

/** Message of an unknown thrown value. */
export function errorMessage(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  return String(cause);
}

/** Read a JSON object file, rejecting anything that is not an object. */
export function readPackageJson(filePath: string): Record<string, unknown> {
  const raw: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!isRecord(raw)) {
    throw new Error(`Expected a JSON object in '${filePath}'`);
  }
  return raw;
}

/** Read the `name` field of a package.json, throwing when absent. */
export function readPackageName(packageJsonPath: string): string {
  const name = readPackageJson(packageJsonPath).name;
  if (typeof name !== "string" || name === "") {
    throw new Error(`Missing package name in '${packageJsonPath}'`);
  }
  return name;
}

/** Walk up from `startDir` until a `versions.json` file is found. */
export function findVersionsJson(startDir: string): string {
  let dir = path.resolve(startDir);
  let candidate = path.join(dir, "versions.json");
  while (!fs.existsSync(candidate)) {
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(`versions.json not found walking up from '${startDir}'`);
    }
    dir = parent;
    candidate = path.join(dir, "versions.json");
  }
  return candidate;
}

/** CLI package name and version from an overlays `versions.json`. */
export interface CliVersions {
  version: string;
  packageName: string;
}

/** Read the CLI version (and optional package) from a `versions.json` file. */
export function readCliVersions(versionsPath: string): CliVersions {
  const raw = readPackageJson(versionsPath);
  const version = raw.cli;
  if (typeof version !== "string" || version === "") {
    throw new Error(`Field "cli" must be a non-empty string in '${versionsPath}'`);
  }
  const cliPackage = raw.cliPackage;
  const packageName =
    typeof cliPackage === "string" && cliPackage !== "" ? cliPackage : DEFAULT_CLI_PACKAGE;
  return { version, packageName };
}

interface CommandOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Run a command and capture its stdout. Failures throw with the captured
 * output; a missing binary throws with a clear message naming the tool.
 */
/**
 * Parse `yarn workspaces list --json` output into a package name → location
 * map. Blank lines, non-JSON lines, the root entry (`location: "."`), and
 * malformed records are skipped.
 */
export function parseWorkspacesList(output: string): Map<string, string> {
  const packageDirs = new Map<string, string>();
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(record)) continue;
    const name = record.name;
    const location = record.location;
    if (typeof name !== "string" || typeof location !== "string") continue;
    if (location === ".") continue;
    packageDirs.set(name, location);
  }
  return packageDirs;
}

interface CommandOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Run a command and capture its stdout. Failures throw with the captured
 * output; a command that cannot be executed throws with the spawn error.
 */
function execCapture(file: string, args: readonly string[], options: CommandOptions): string {
  const result = spawnSync(file, args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
  });
  if (result.error !== undefined) {
    throw new Error(`Failed to execute '${file}': ${result.error.message}`, {
      cause: result.error,
    });
  }
  if (result.status !== 0) {
    const detail = [result.stderr, result.stdout].join("\n").trim();
    const command = [file, ...args].join(" ").trim();
    throw new Error(`Command '${command}' failed in '${options.cwd}':\n${detail}`.trimEnd(), {
      cause: new Error(`exit status ${String(result.status)}`),
    });
  }
  return result.stdout;
}

function execYarn(args: readonly string[], cwd: string, env: Record<string, string> = {}): string {
  return execCapture("yarn", args, { cwd, env });
}

function sha256(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve the export CLI invocation env: local binary first, npx fallback. */
function resolveCliEnv(ctx: ModuleContext): Record<string, string> {
  const localCli = path.join(ctx.workspacePath, "node_modules", ".bin", "rhdh-cli");
  if (isExecutable(localCli)) {
    return { INPUTS_CLI_CALLER: localCli };
  }
  const versions = readCliVersions(findVersionsJson(ctx.overlayPath));
  return { INPUTS_CLI_VERSION: versions.version, INPUTS_CLI_PACKAGE: versions.packageName };
}

/** Rename every `dist-dynamic/` to `dist-dynamic.initial-export/` in place. */
function renameInitialExports(workspacePath: string, log: (message: string) => void): void {
  for (const dir of findDistDynamicDirs(workspacePath)) {
    const target = `${dir}${INITIAL_EXPORT_SUFFIX}`;
    if (fs.existsSync(target)) {
      throw new Error(
        `'${path.relative(workspacePath, target)}' already exists — the initial export reference must not be overwritten`,
      );
    }
    fs.renameSync(dir, target);
    log(`renamed ${path.relative(workspacePath, dir)} to ${path.basename(target)}`);
  }
}

/** Merge a package's regular and dev dependency maps for traversal. */
function mergedDependencies(pkg: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(isRecord(pkg.dependencies) ? pkg.dependencies : {}),
    ...(isRecord(pkg.devDependencies) ? pkg.devDependencies : {}),
  };
}

/**
 * Directories of workspace packages transitively reachable from the plugin
 * package via `workspace:` dependencies — the focus set for scoped tsc.
 */
function focusedKeepDirs(
  ws: string,
  packageDirs: Map<string, string>,
  pluginName: string,
): Set<string> {
  const keepDirs = new Set<string>();
  const pending = [pluginName];
  while (pending.length > 0) {
    const batch = [...pending];
    pending.length = 0;
    for (const dep of batch) {
      const depDir = packageDirs.get(dep);
      if (depDir === undefined || keepDirs.has(depDir)) continue;
      keepDirs.add(depDir);
      const depPkg = readPackageJson(path.join(ws, depDir, "package.json"));
      for (const [name, range] of Object.entries(mergedDependencies(depPkg))) {
        if (typeof range === "string" && range.startsWith("workspace:")) pending.push(name);
      }
    }
  }
  return keepDirs;
}

/**
 * Run a scoped tsc pass limited to the focused packages: extend the root
 * tsconfig, exclude every other workspace package, and tolerate failures
 * (expected after focusing). The temporary tsconfig is always removed.
 */
function runScopedTsc(
  ctx: ModuleContext,
  pluginRelPath: string,
  ws: string,
  packageDirs: Map<string, string>,
  keepDirs: ReadonlySet<string>,
): void {
  const rootTsconfig = readPackageJson(path.join(ws, "tsconfig.json"));
  const rootExcludes = Array.isArray(rootTsconfig.exclude) ? rootTsconfig.exclude.map(String) : [];
  const tscExcludes = [...rootExcludes];
  for (const dir of packageDirs.values()) {
    if (!keepDirs.has(dir)) tscExcludes.push(dir);
  }

  const exportTsconfigPath = path.join(ws, "tsconfig.export.json");
  fs.writeFileSync(
    exportTsconfigPath,
    `${JSON.stringify({ extends: "./tsconfig.json", exclude: tscExcludes }, null, 2)}\n`,
  );
  try {
    execYarn(["tsc", "-p", "tsconfig.export.json"], ws, {
      NODE_OPTIONS: "--max-old-space-size=4096",
    });
  } catch (cause) {
    ctx.log(`${pluginRelPath}: scoped tsc reported errors (tolerated): ${errorMessage(cause)}`);
  } finally {
    fs.rmSync(exportTsconfigPath, { force: true });
  }
}

/**
 * Focused install for one plugin: prune `node_modules` to the plugin's
 * dependencies, verify the lockfile stayed stable, then run a scoped tsc
 * whose failures are tolerated (expected after focusing).
 */
function focusedInstall(ctx: ModuleContext, pluginRelPath: string): void {
  const ws = ctx.workspacePath;
  const rootName = readPackageName(path.join(ws, "package.json"));
  const pluginName = readPackageName(path.join(ws, pluginRelPath, "package.json"));
  const focusPackages = [rootName, pluginName];
  const typeShimsPath = path.join(ws, "packages", "type-shims", "package.json");
  if (fs.existsSync(typeShimsPath)) {
    focusPackages.push(readPackageName(typeShimsPath));
  }

  const lockfilePath = path.join(ws, "yarn.lock");
  const lockfileBefore = sha256(lockfilePath);
  execYarn(["workspaces", "focus", ...focusPackages], ws);
  if (sha256(lockfilePath) !== lockfileBefore) {
    throw new Error(
      `yarn workspaces focus modified yarn.lock for '${pluginRelPath}' — lockfile may be out of date`,
    );
  }

  const listOutput = execYarn(["workspaces", "list", "--json"], ws);
  const packageDirs = parseWorkspacesList(listOutput);

  runScopedTsc(ctx, pluginRelPath, ws, packageDirs, focusedKeepDirs(ws, packageDirs, pluginName));
}

/**
 * Invoke the shared export script for a single plugin and return the image
 * tags it published. The temp plugins file carries the entry in canonical
 * `path:args` form (the parser treats the `:` as optional, the script does
 * not) and lives in the overlay directory so the script's overlay-folder
 * resolution (dirname of `INPUTS_PLUGINS_FILE`) still points at the real
 * overlay.
 */
function runExportScript(
  ctx: ModuleContext,
  entry: PluginsListEntry,
  cliEnv: Record<string, string>,
  tempDir: string,
  invocation: number,
): string[] {
  const tempPluginsFile = path.join(ctx.overlayPath, TEMP_PLUGINS_FILE);
  const canonicalLine =
    entry.args === "" ? `${entry.pluginPath}:` : `${entry.pluginPath}: ${entry.args}`;
  fs.writeFileSync(tempPluginsFile, `${canonicalLine}\n`);
  try {
    const publishedFile = path.join(tempDir, `published-exports-${invocation}.txt`);
    execCapture(DEFAULT_EXPORT_SCRIPT, [], {
      cwd: ctx.workspacePath,
      env: {
        ...cliEnv,
        INPUTS_PLUGINS_FILE: tempPluginsFile,
        INPUTS_IMAGE_REPOSITORY_PREFIX: IMAGE_REPOSITORY_PREFIX,
        INPUTS_IMAGE_TAG_PREFIX: "",
        INPUTS_PUSH_CONTAINER_IMAGE: "false",
        INPUTS_CONTAINER_BUILD_TOOL: "podman",
        INPUTS_SCALPRUM_CONFIG_FILE_NAME: "scalprum-config.json",
        INPUTS_APP_CONFIG_FILE_NAME: "app-config.dynamic.yaml",
        INPUTS_SOURCE_OVERLAY_FOLDER_NAME: "overlay",
        INPUTS_SOURCE_PATCH_FILE_NAME: "patch",
        INPUTS_DESTINATION: "",
        INPUTS_LAST_PUBLISH_COMMIT: "",
        GITHUB_OUTPUT: path.join(tempDir, `github-output-${invocation}.txt`),
        FAILED_EXPORTS_OUTPUT: path.join(tempDir, `failed-exports-${invocation}.txt`),
        PUBLISHED_EXPORTS_OUTPUT: publishedFile,
      },
    });
    return fs
      .readFileSync(publishedFile, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } finally {
    fs.rmSync(tempPluginsFile, { force: true });
  }
}

/**
 * Re-exports the surviving dynamic plugins from the transformed workspace:
 * renames the initial export's `dist-dynamic/` directories to
 * `dist-dynamic.initial-export/` (the comparison baseline), runs a focused
 * install plus the shared export script per plugin, seeds frontend lockfiles
 * again, and extracts each plugin's `io.backstage.dynamic-packages`
 * annotation from the locally packaged image into
 * `.source-prep/plugin-annotations.json`.
 */
export async function run(ctx: ModuleContext): Promise<void> {
  const ws = ctx.workspacePath;
  const pluginsListPath = path.join(ctx.overlayPath, PLUGINS_LIST_FILE);
  if (!fs.existsSync(pluginsListPath)) {
    throw new Error(`${PLUGINS_LIST_FILE} not found in overlay path '${ctx.overlayPath}'`);
  }
  const entries = parsePluginsList(fs.readFileSync(pluginsListPath, "utf8")).filter((entry) => {
    if (fs.existsSync(path.join(ws, entry.pluginPath))) return true;
    ctx.log(`${entry.pluginPath}: folder missing, skipping`);
    return false;
  });
  if (entries.length === 0) {
    ctx.log("no plugins to re-export");
    return;
  }

  renameInitialExports(ws, ctx.log);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "prepare-sources-re-export-"));
  try {
    execYarn(["install", "--immutable"], ws);
    const cliEnv = resolveCliEnv(ctx);

    const failures: string[] = [];
    const imageTags: string[] = [];
    for (const [invocation, entry] of entries.entries()) {
      ctx.log(`${entry.pluginPath}: focused install`);
      focusedInstall(ctx, entry.pluginPath);
      ctx.log(`${entry.pluginPath}: exporting`);
      try {
        const tags = runExportScript(ctx, entry, cliEnv, tempDir, invocation);
        if (tags.length === 0) {
          failures.push(`${entry.pluginPath} (no image published)`);
          ctx.log(`${entry.pluginPath}: export published no image`);
        } else {
          imageTags.push(...tags);
          ctx.log(`${entry.pluginPath}: exported`);
        }
      } catch (cause) {
        failures.push(entry.pluginPath);
        ctx.log(`${entry.pluginPath}: export failed: ${errorMessage(cause)}`);
      }
    }
    if (failures.length > 0) {
      throw new Error(`export failed for: ${failures.join(", ")}`);
    }

    ctx.log("seeding frontend lockfiles");
    await seedFrontendLockfiles(ctx);

    // Duplicate plugins-list entries publish the same tag twice; inspect each
    // tag once (the image is removed after extraction).
    const annotations: Record<string, string> = {};
    for (const tag of new Set(imageTags)) {
      const pluginName = pluginNameFromTag(tag);
      const annotation = readDynamicPackagesAnnotation(tag, ws);
      if (annotation === undefined) {
        throw new Error(`No ${ANNOTATION_KEY} annotation for image ${tag}`);
      }
      annotations[pluginName] = annotation;
      ctx.log(`extracted ${ANNOTATION_KEY} for ${pluginName}`);
      // prettier-ignore
      const removal = spawnSync("podman", ["rmi", tag], { cwd: ws, env: { ...process.env }, stdio: "ignore" }); // NOSONAR — podman must be resolved from PATH
      if (removal.status !== 0) {
        ctx.log(`podman rmi failed for ${tag} (ignored)`);
      }
    }

    fs.mkdirSync(path.join(ws, SOURCE_PREP_DIR), { recursive: true });
    writeJsonFile(path.join(ws, SOURCE_PREP_DIR, "plugin-annotations.json"), annotations);
    ctx.log(
      `wrote ${SOURCE_PREP_DIR}/plugin-annotations.json (${Object.keys(annotations).length} plugin(s))`,
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
