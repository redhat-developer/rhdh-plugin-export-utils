import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** oras version bootstrapped when the binary is not on `PATH` (matches CI). */
const ORAS_VERSION = "1.2.2";

/** File mode for the downloaded oras binary (rwx------, owner-only). */
const EXECUTABLE_FILE_MODE = 0o700;

/** Node platform → oras release asset OS segment (unsupported → absent). */
const OS_NAMES: Partial<Record<NodeJS.Platform, string>> = {
  linux: "linux",
  darwin: "darwin",
};

/** Node arch → oras release asset architecture segment (unsupported → absent). */
const ARCHES: Record<string, string> = {
  x64: "amd64",
  arm64: "arm64",
};

/**
 * Injectable dependencies for obtaining the `oras` binary. Tests inject
 * `downloadOras` to avoid network access.
 */
export interface OrasDeps {
  downloadOras?: (installDir: string) => Promise<string>;
}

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
 * Map a Node platform/arch pair to the oras release asset suffix
 * (`linux_amd64`, `darwin_arm64`, …), or null when unsupported.
 */
export function orasAssetSuffix(platform: NodeJS.Platform, arch: string): string | null {
  const osName = OS_NAMES[platform];
  if (osName === undefined) return null;
  const normalizedArch = ARCHES[arch];
  return normalizedArch === undefined ? null : `${osName}_${normalizedArch}`;
}

/**
 * Download the `oras` release archive into `installDir` and extract the binary.
 *
 * Uses the system `tar` for extraction (the release is a `.tar.gz`). Returns
 * the extracted binary path.
 */
export async function defaultDownloadOras(
  installDir: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): Promise<string> {
  const suffix = orasAssetSuffix(platform, arch);
  if (suffix === null) {
    throw new Error(`Cannot bootstrap oras on ${platform}/${arch}`);
  }
  const url = `https://github.com/oras-project/oras/releases/download/v${ORAS_VERSION}/oras_${ORAS_VERSION}_${suffix}.tar.gz`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to download oras ${ORAS_VERSION} from ${url}: HTTP ${response.status}`);
  }
  fs.mkdirSync(installDir, { recursive: true });
  const archive = path.join(installDir, "oras.tar.gz");
  fs.writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
  // prettier-ignore
  const extract = spawnSync("tar", ["-xzf", archive, "-C", installDir, "oras"], { encoding: "utf8" }); // NOSONAR — extracts the downloaded oras release archive
  if (extract.status !== 0) {
    throw new Error(
      `Failed to extract oras ${ORAS_VERSION} into '${installDir}':\n${extract.stderr}`.trimEnd(),
      { cause: extract.error },
    );
  }
  const bin = path.join(installDir, "oras");
  fs.chmodSync(bin, EXECUTABLE_FILE_MODE);
  return bin;
}

/**
 * Resolve the `oras` binary: `PATH` first, then a shared `${TMPDIR}/bin/oras`
 * cache, then a fresh download into that cache.
 *
 * @returns The oras binary path (absolute).
 */
export async function ensureOras(
  deps: OrasDeps = {},
  cacheDir = path.join(os.tmpdir(), "bin"),
): Promise<string> {
  const onPath = findOrasOnPath();
  if (onPath !== null) return onPath;

  const cached = path.join(cacheDir, "oras");
  if (isExecutable(cached)) return cached;

  const downloadOras = deps.downloadOras ?? defaultDownloadOras;
  return downloadOras(cacheDir);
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
