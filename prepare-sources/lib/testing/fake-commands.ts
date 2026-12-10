import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SpawnSyncOptions, SpawnSyncReturns } from "node:child_process";
import { isRecord } from "../misc-utils.ts";

/** Per-fixture behavior configuration for the fake external commands. */
export interface FakeCommandsConfig {
  /** Fake `yarn` exits non-zero when its command matches this string. */
  failYarn?: string;
  /** Fake export script exits non-zero for plugins whose path starts with this. */
  failExport?: string;
  /** Fake export script silently skips this plugin path (exit 0, no tag). */
  skipExport?: string;
  /** Fake `skopeo` omits the annotation for these plugin names. */
  missingAnnotation?: string[];
  /** Fake `podman` exits non-zero. */
  failPodman?: boolean;
  /** Fake `skopeo` fails to spawn (the module must fail clearly, untraced). */
  noSkopeo?: boolean;
  /** Fake `yarn` appends to `yarn.lock` on `workspaces focus`. */
  mutateLockfileOnFocus?: boolean;
  /** Fake `git branch --show-current` prints this (default: detached checkout). */
  gitBranch?: string;
  /** Fake `oras` exits non-zero. */
  failOras?: boolean;
}

/** One recorded external command invocation, in fixture-assertable form. */
export interface TraceEntry {
  tool: string;
  args: string[];
  /** Command working directory, relative to the workspace root. */
  cwd: string;
  /** Export-script invocations only: the `INPUTS_*` environment they ran with. */
  env?: Record<string, string>;
}

/** Setup for {@link createFakeSpawnSync}. */
export interface FakeCommandSetup {
  /** Workspace root used to relativize recorded working directories. */
  workspacePath: string;
  /** Per-fixture failure-mode configuration (from `commands-config.json`). */
  commands: FakeCommandsConfig;
  /** Recorded invocations, compared against `expected-commands.json`. */
  trace: TraceEntry[];
}

interface FakeOutcome {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

const EXPORT_SCRIPT_SUFFIX = path.join("export-dynamic", "export-dynamic.sh");

const EXPORT_ENV_KEYS = [
  "INPUTS_IMAGE_REPOSITORY_PREFIX",
  "INPUTS_IMAGE_TAG_PREFIX",
  "INPUTS_PUSH_CONTAINER_IMAGE",
  "INPUTS_CONTAINER_BUILD_TOOL",
  "INPUTS_SCALPRUM_CONFIG_FILE_NAME",
  "INPUTS_APP_CONFIG_FILE_NAME",
  "INPUTS_SOURCE_OVERLAY_FOLDER_NAME",
  "INPUTS_SOURCE_PATCH_FILE_NAME",
  "INPUTS_DESTINATION",
  "INPUTS_LAST_PUBLISH_COMMIT",
  "INPUTS_CLI_CALLER",
  "INPUTS_CLI_VERSION",
  "INPUTS_CLI_PACKAGE",
] as const;

const SKIP_DIR_NAMES = new Set(["node_modules", ".yarn", ".git", "dist-dynamic"]);

function isExportScript(file: string): boolean {
  return file.endsWith(EXPORT_SCRIPT_SUFFIX);
}

/** Read an optional string from a spawn environment. */
function envString(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  return value ?? "";
}

/** Replace workspace-absolute paths with a stable placeholder. */
function normalizeEnvValue(workspacePath: string, value: string): string {
  return value.split(workspacePath).join("<workspace>");
}

/**
 * Replace the paths known to appear in command arguments with stable
 * placeholders, so `expected-commands.json` stays machine-independent.
 */
function normalizeArgValue(value: string): string {
  return value.split(os.tmpdir()).join("<tmp>");
}

/**
 * Record a working directory relative to the workspace root; directories
 * outside it (temp staging dirs, other checkouts) become `<external>`.
 */
function relativeCwd(workspacePath: string, cwd: string): string {
  const rel = path.relative(workspacePath, cwd);
  if (rel === "") return ".";
  if (rel.startsWith("..")) return "<external>";
  return rel.split(path.sep).join("/");
}

function toResult(outcome: FakeOutcome): SpawnSyncReturns<string> {
  const result: SpawnSyncReturns<string> = {
    pid: 0,
    output: [outcome.stdout, outcome.stderr],
    stdout: outcome.stdout,
    stderr: outcome.stderr,
    status: outcome.status,
    signal: null,
  };
  if (outcome.error !== undefined) {
    result.error = outcome.error;
  }
  return result;
}

/** Read the plugin package fields the export simulation needs. */
function readPluginPackage(pkgPath: string): { name: string; version: string; role: string } {
  const raw: unknown = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  if (!isRecord(raw) || typeof raw.name !== "string" || typeof raw.version !== "string") {
    throw new Error(`Invalid fixture package.json at '${pkgPath}'`);
  }
  const backstage = raw.backstage;
  const role = isRecord(backstage) && typeof backstage.role === "string" ? backstage.role : "";
  return { name: raw.name, version: raw.version, role };
}

/** Read a package name from a directory's package.json, if any. */
function packageJsonName(dir: string): string | undefined {
  const pkgPath = path.join(dir, "package.json");
  if (!fs.existsSync(pkgPath)) return undefined;
  const raw: unknown = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const name = isRecord(raw) ? raw.name : undefined;
  return typeof name === "string" ? name : undefined;
}

/** List child directories worth descending into for the workspaces list. */
function childDirs(dir: string, rel: string): { dir: string; rel: string }[] {
  const children: { dir: string; rel: string }[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (SKIP_DIR_NAMES.has(entry.name) || entry.name.endsWith(".initial-export")) continue;
    children.push({
      dir: path.join(dir, entry.name),
      rel: rel === "" ? entry.name : `${rel}/${entry.name}`,
    });
  }
  return children;
}

/** Derive `yarn workspaces list --json` output from a fixture tree. */
function findPackages(root: string): { name: string; location: string }[] {
  const results: { name: string; location: string }[] = [];
  const pending: { dir: string; rel: string }[] = [{ dir: root, rel: "" }];
  while (pending.length > 0) {
    const batch = [...pending];
    pending.length = 0;
    for (const item of batch) {
      const name = packageJsonName(item.dir);
      if (name !== undefined) {
        results.push({ name, location: item.rel === "" ? "." : item.rel });
      }
      pending.push(...childDirs(item.dir, item.rel));
    }
  }
  return results.toSorted((a, b) => a.location.localeCompare(b.location));
}

/** Capture the export-script environment a fixture asserts on. */
function captureExportEnv(workspacePath: string, env: NodeJS.ProcessEnv): Record<string, string> {
  const captured: Record<string, string> = {};
  for (const key of EXPORT_ENV_KEYS) {
    captured[key] = normalizeEnvValue(workspacePath, envString(env, key));
  }
  captured.INPUTS_PLUGINS_FILE_CONTENT = normalizeEnvValue(
    workspacePath,
    fs.readFileSync(envString(env, "INPUTS_PLUGINS_FILE"), "utf8"),
  );
  return captured;
}

function fakeYarn(setup: FakeCommandSetup, cwd: string, args: readonly string[]): FakeOutcome {
  const command = args.join(" ");
  if (command === setup.commands.failYarn) {
    return { status: 17, stdout: "", stderr: `fake yarn failure for: ${command}\n` };
  }
  if (setup.commands.mutateLockfileOnFocus === true && command.startsWith("workspaces focus")) {
    fs.appendFileSync(path.join(cwd, "yarn.lock"), "# mutated by fake yarn focus\n");
  }
  let stdout = "";
  if (command === "workspaces list --json") {
    for (const pkg of findPackages(cwd)) {
      stdout += `${JSON.stringify(pkg)}\n`;
    }
  }
  return { status: 0, stdout, stderr: "" };
}

function fakeSkopeo(setup: FakeCommandSetup, args: readonly string[]): FakeOutcome {
  const ref = args.at(-1) ?? "";
  const tag = ref.replace(/^containers-storage:/, "");
  const withoutPath = tag.slice(tag.lastIndexOf("/") + 1);
  const colon = withoutPath.indexOf(":");
  const name = colon === -1 ? withoutPath : withoutPath.slice(0, colon);
  const missing = setup.commands.missingAnnotation ?? [];
  const annotation = Buffer.from(JSON.stringify({ "fake-dynamic-packages": name })).toString(
    "base64",
  );
  const manifest = missing.includes(name)
    ? { annotations: {} }
    : { annotations: { "io.backstage.dynamic-packages": annotation } };
  return { status: 0, stdout: JSON.stringify(manifest), stderr: "" };
}

function fakePodman(setup: FakeCommandSetup): FakeOutcome {
  return { status: setup.commands.failPodman === true ? 1 : 0, stdout: "", stderr: "" };
}

/** Commit printed by `fakeGit` for `rev-parse HEAD` (fixed, fixture-stable). */
const FAKE_GIT_COMMIT = "0000000000000000000000000000000000000000";

function fakeGit(setup: FakeCommandSetup, args: readonly string[]): FakeOutcome {
  if (args[0] === "branch") {
    return { status: 0, stdout: setup.commands.gitBranch ?? "", stderr: "" };
  }
  return { status: 0, stdout: `${FAKE_GIT_COMMIT}\n`, stderr: "" };
}

function fakeOras(setup: FakeCommandSetup): FakeOutcome {
  return setup.commands.failOras === true
    ? { status: 17, stdout: "", stderr: "fake oras push failure\n" }
    : { status: 0, stdout: "", stderr: "" };
}

/**
 * Fake `tar` extraction of the oras release: extract the binary into the
 * requested install directory (a real file, like the export script's
 * dist-dynamic effects, so downstream chmod/push logic keeps working).
 */
function fakeTar(args: readonly string[]): FakeOutcome {
  const installDir = args.at(-2);
  /* v8 ignore next 2 -- the oras extraction always passes an install dir */
  if (installDir !== undefined) {
    fs.writeFileSync(path.join(installDir, "oras"), "fake oras binary");
  }
  return { status: 0, stdout: "", stderr: "" };
}

function fakeExportDynamic(
  setup: FakeCommandSetup,
  cwd: string,
  env: NodeJS.ProcessEnv,
): FakeOutcome {
  const pluginsContent = fs.readFileSync(envString(env, "INPUTS_PLUGINS_FILE"), "utf8").trim();
  const colon = pluginsContent.indexOf(":");
  // Sed-faithful: without a colon the whole line is both path and args (the
  // module normalizes the temp file, so this cannot normally happen).
  const pluginPath = colon === -1 ? pluginsContent : pluginsContent.slice(0, colon);

  // The script touches its output files before exporting anything.
  const publishedFile = envString(env, "PUBLISHED_EXPORTS_OUTPUT");
  fs.writeFileSync(publishedFile, "");

  const failExport = setup.commands.failExport;
  if (failExport !== undefined && pluginsContent.startsWith(failExport)) {
    return { status: 1, stdout: "", stderr: `fake export failure for: ${pluginPath}\n` };
  }
  if (setup.commands.skipExport === pluginPath) {
    return { status: 0, stdout: "", stderr: "" }; // Silent skip: no tag published.
  }
  if (!fs.existsSync(path.join(cwd, pluginPath))) {
    return { status: 0, stdout: "", stderr: "" }; // "Skip missing package folder".
  }

  const pkg = readPluginPackage(path.join(cwd, pluginPath, "package.json"));
  const repoName = pkg.name.replace(/^@/, "").replace(/[/@]/, "-");
  const tag = `${envString(env, "INPUTS_IMAGE_REPOSITORY_PREFIX")}/${repoName}:${envString(
    env,
    "INPUTS_IMAGE_TAG_PREFIX",
  )}${pkg.version}`;

  const dynamicPackageName = `${pkg.name}-dynamic`;
  const distDynamic = path.join(cwd, pluginPath, "dist-dynamic");
  fs.mkdirSync(distDynamic, { recursive: true });
  fs.writeFileSync(
    path.join(distDynamic, "package.json"),
    `${JSON.stringify({ name: dynamicPackageName, version: pkg.version }, null, 2)}\n`,
  );
  if (pkg.role.startsWith("backend")) {
    fs.writeFileSync(path.join(distDynamic, "yarn.lock"), `# fake lockfile for ${pkg.name}\n`);
  }
  fs.appendFileSync(publishedFile, `${tag}\n`);
  return { status: 0, stdout: "", stderr: "" };
}

/**
 * Create an in-process `spawnSync` fake for the external commands of the
 * re-export pipeline: `yarn`, `skopeo`, `podman`, and the shared
 * `export-dynamic.sh` script (matched by path suffix). Every invocation is
 * recorded to `setup.trace` in `expected-commands.json` form; failure modes
 * come from `setup.commands`. Effects (dist-dynamic creation, lockfile
 * mutation, published-exports output) use the real file system, so fixture
 * output trees stay meaningful.
 */
export function createFakeSpawnSync(
  setup: FakeCommandSetup,
): (
  file: string,
  args?: readonly string[],
  options?: SpawnSyncOptions,
) => SpawnSyncReturns<string> {
  return (file, args, options) => {
    const commandArgs = args ?? [];
    const commandOptions = options ?? {};
    // SpawnSyncOptions.cwd may be a URL; our callers only ever pass paths.
    const cwd = String(commandOptions.cwd ?? setup.workspacePath);
    const env = commandOptions.env ?? {};

    if (file === "skopeo" && setup.commands.noSkopeo === true) {
      // Simulate a spawn failure before execution: untraced, ENOENT-shaped.
      return toResult({
        status: null,
        stdout: "",
        stderr: "",
        error: new Error("spawnSync skopeo ENOENT"),
      });
    }

    const tool = isExportScript(file) ? "export-dynamic" : path.basename(file);
    const entry: TraceEntry = {
      tool,
      args: [...commandArgs].map(normalizeArgValue),
      cwd: relativeCwd(setup.workspacePath, cwd),
    };
    if (isExportScript(file)) {
      entry.env = captureExportEnv(setup.workspacePath, env);
    }
    setup.trace.push(entry);

    if (tool === "yarn") {
      return toResult(fakeYarn(setup, cwd, commandArgs));
    }
    if (tool === "skopeo") {
      return toResult(fakeSkopeo(setup, commandArgs));
    }
    if (tool === "podman") {
      return toResult(fakePodman(setup));
    }
    if (tool === "git") {
      return toResult(fakeGit(setup, commandArgs));
    }
    if (tool === "oras") {
      return toResult(fakeOras(setup));
    }
    if (tool === "tar") {
      return toResult(fakeTar(commandArgs));
    }
    if (isExportScript(file)) {
      return toResult(fakeExportDynamic(setup, cwd, env));
    }
    throw new Error(`fake-commands: no fake for command '${file}'`);
  };
}
