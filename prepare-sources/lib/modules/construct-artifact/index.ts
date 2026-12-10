import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isRecord } from "../../misc-utils.ts";
import type { ModuleContext } from "../../pipeline.ts";
import { buildArtifactTree } from "./artifact-tree.ts";
import { buildImageRef, ensureOras, type OrasDeps } from "./oras.ts";

/** Registry repository to push to, e.g. `quay.io/rhdh/prepared-sources`. */
const REGISTRY_ENV = "PREPARED_SOURCES_REGISTRY";

/** Overlay branch, used as the tag segment of the image reference. */
const BRANCH_ENV = "OVERLAY_BRANCH";

/** Overlay commit SHA recorded in the `org.rhdh.overlay-commit` annotation. */
const COMMIT_ENV = "OVERLAY_COMMIT";

/** Optional oras registry config file, passed as `--registry-config`. */
const AUTH_FILE_ENV = "REGISTRY_AUTH_FILE";

/** Per-plugin dynamic-packages annotations, written earlier in the pipeline. */
const PLUGIN_ANNOTATIONS_FILE = path.join(".source-prep", "plugin-annotations.json");

/** Injectable dependencies (oras bootstrap); tests use these to avoid network access. */
export type ConstructArtifactDeps = OrasDeps;

/** Read `.source-prep/plugin-annotations.json`: plugin name → annotation value. */
export function readPluginAnnotations(
  workspacePath: string,
  log: (message: string) => void,
): Record<string, string> {
  const filePath = path.join(workspacePath, PLUGIN_ANNOTATIONS_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (cause) {
    throw new Error(`Failed to read plugin annotations '${filePath}'`, { cause });
  }
  if (!isRecord(raw)) {
    throw new Error(`Plugin annotations '${filePath}' must be a JSON object`);
  }
  const annotations: Record<string, string> = {};
  for (const [plugin, value] of Object.entries(raw)) {
    if (typeof value !== "string") {
      throw new Error(`Plugin annotations '${filePath}': value for '${plugin}' must be a string`);
    }
    annotations[plugin] = value;
  }
  log(`loaded ${Object.keys(annotations).length} plugin annotations`);
  return annotations;
}

/** Run a git query in the overlay repository and return its trimmed stdout. */
function git(overlayRepoRoot: string, args: string[]): string {
  // prettier-ignore
  const result = spawnSync("git", args, { cwd: overlayRepoRoot, encoding: "utf8" }); // NOSONAR — git is required to read the overlay checkout state
  if (result.status !== 0) {
    /* v8 ignore next 2 -- callers always pass a subcommand */
    throw new Error(
      `git ${args[0] ?? ""} failed in overlay repository '${overlayRepoRoot}':\n${result.stderr}`.trimEnd(),
      { cause: result.error },
    );
  }
  return result.stdout.trim();
}

/**
 * Resolve the overlay branch: `OVERLAY_BRANCH` env override first, then the
 * overlay checkout's current branch.
 *
 * @throws When no override is set and the checkout is detached (no current
 *   branch) — the caller must set `OVERLAY_BRANCH`.
 */
export function resolveOverlayBranch(ctx: ModuleContext): string {
  const fromEnv = process.env[BRANCH_ENV]?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;

  const current = git(ctx.overlayRepoRoot, ["branch", "--show-current"]);
  if (current.length > 0) return current;

  throw new Error(
    `Could not determine the overlay branch for the artifact tag: the overlay checkout at '${ctx.overlayRepoRoot}' has no current branch. Set ${BRANCH_ENV}.`,
  );
}

/**
 * Resolve the overlay commit: `OVERLAY_COMMIT` env override first, then the
 * overlay checkout's `HEAD`.
 */
export function resolveOverlayCommit(ctx: ModuleContext): string {
  const fromEnv = process.env[COMMIT_ENV]?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
  return git(ctx.overlayRepoRoot, ["rev-parse", "HEAD"]);
}

function buildPushArgs(options: {
  imageRef: string;
  authFile: string | undefined;
  overlayCommit: string;
  sourceRef: string;
  pluginAnnotations: Record<string, string>;
}): string[] {
  const annotations: Array<[string, string]> = [
    ["org.rhdh.overlay-commit", options.overlayCommit],
    ["org.rhdh.source-ref", options.sourceRef],
    ...Object.entries(options.pluginAnnotations).map(([plugin, value]): [string, string] => [
      `io.backstage.dynamic-packages.${plugin}`,
      value,
    ]),
  ];

  const args = ["push", options.imageRef];
  if (options.authFile !== undefined) {
    args.push("--registry-config", options.authFile);
  }
  for (const [key, value] of annotations) {
    args.push("--annotation", `${key}=${value}`);
  }
  args.push("workspaces/", "overlay-repo/");
  return args;
}

/**
 * Bundle the prepared workspace into an OCI artifact and push it.
 *
 * Stages the declared artifact content (workspace source tree + filtered
 * plugins list) in a temporary directory, then pushes it with `oras push` as
 * two directory layers carrying manifest annotations:
 *
 * - `org.rhdh.overlay-commit` — overlay commit the sources were prepared from
 * - `org.rhdh.source-ref` — upstream ref from `source.json`
 * - `io.backstage.dynamic-packages.<plugin>` — per-plugin annotation values
 *
 * When `PREPARED_SOURCES_REGISTRY` is not set, the push is skipped with a
 * warning (the staged content is still validated).
 */
export async function run(ctx: ModuleContext): Promise<void> {
  return runWithDeps(ctx, {});
}

/** Testable entry point with injectable oras bootstrap. */
export async function runWithDeps(ctx: ModuleContext, deps: ConstructArtifactDeps): Promise<void> {
  const workspaceName = path.basename(ctx.overlayPath);
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "prepared-sources-artifact."));
  try {
    buildArtifactTree({
      workspacePath: ctx.workspacePath,
      overlayPath: ctx.overlayPath,
      workspaceName,
      destDir: stageDir,
      log: ctx.log,
    });

    const registry = process.env[REGISTRY_ENV]?.trim();
    if (registry === undefined || registry.length === 0) {
      ctx.log(`warning: ${REGISTRY_ENV} is not set — skipping OCI artifact push`);
      return;
    }

    const authFile = process.env[AUTH_FILE_ENV];
    if (authFile !== undefined && !fs.existsSync(authFile)) {
      throw new Error(`${AUTH_FILE_ENV} is set but the file does not exist: '${authFile}'`);
    }

    const pluginAnnotations = readPluginAnnotations(ctx.workspacePath, ctx.log);
    const branch = resolveOverlayBranch(ctx);
    const overlayCommit = resolveOverlayCommit(ctx);
    const imageRef = buildImageRef(registry, branch, workspaceName);

    const orasBin = await ensureOras(deps);
    const args = buildPushArgs({
      imageRef,
      authFile,
      overlayCommit,
      sourceRef: ctx.source["repo-ref"],
      pluginAnnotations,
    });

    ctx.log(`pushing ${imageRef}`);
    // prettier-ignore
    const push = spawnSync(orasBin, args, { cwd: stageDir, encoding: "utf8" }); // NOSONAR — oras is resolved from PATH or the official release download
    if (push.status !== 0) {
      // `push.error` is set when oras could not be executed at all; stdout and
      // stderr are empty strings in that case.
      throw new Error(
        `oras push failed for ${imageRef}:\n${push.stderr}\n${push.stdout}`.trimEnd(),
        {
          cause: push.error,
        },
      );
    }
    ctx.log(`pushed ${imageRef}`);
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}
