import fs from "node:fs";
import path from "node:path";

/** True when `filePath` exists and is executable. */
function isExecutable(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** First `oras` executable found on `PATH`, or null. */
export function findOrasOnPath(): string | null {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, "oras");
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve the `oras` CLI from `PATH`.
 *
 * The caller is responsible for installing oras on the runner — GitHub-hosted
 * runners no longer ship it, so the workflow must provide it (for example via
 * the `oras-project/setup-oras` action).
 *
 * @throws When no executable `oras` is on `PATH`, with install guidance.
 */
export function ensureOras(): string {
  const onPath = findOrasOnPath();
  if (onPath !== null) return onPath;
  throw new Error(
    "oras CLI not found on PATH — install it on the runner (e.g. via the oras-project/setup-oras GitHub action) before running the pipeline",
  );
}

/**
 * Sanitize a string for use as an OCI tag segment: keep `[a-zA-Z0-9_.-]`,
 * replace anything else with `-`, and strip a leading `.` or `-` (invalid as
 * the first character of a tag).
 */
export function sanitizeTag(raw: string): string {
  const sanitized = raw.replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^[.-]+/, "");
  return sanitized.length > 0 ? sanitized : "unknown";
}

/**
 * Build the artifact image reference:
 * `<registry>:<sanitized-branch>--<sanitized-workspace>`.
 */
export function buildImageRef(registry: string, branch: string, workspaceName: string): string {
  return `${registry}:${sanitizeTag(branch)}--${sanitizeTag(workspaceName)}`;
}
