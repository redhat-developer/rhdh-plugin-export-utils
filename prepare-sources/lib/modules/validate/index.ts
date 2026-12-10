import fs from "node:fs";
import path from "node:path";

import type { ModuleContext } from "../../pipeline.ts";
import { isRecord } from "../../misc-utils.ts";
import { compareYarnLockEquivalence } from "./comparator.ts";
import { lineDiff, prettyCanonical } from "./diff.ts";

const REFERENCE_DIR_NAME = "dist-dynamic.initial-export";
const FRESH_DIR_NAME = "dist-dynamic";

/** Find every initial-export reference directory, ignoring `node_modules` paths. */
export function findInitialExportReferences(workspacePath: string): string[] {
  const pattern = path.join(workspacePath, "**", REFERENCE_DIR_NAME);
  return fs
    .globSync(pattern)
    .filter(
      (candidate) =>
        fs.statSync(candidate).isDirectory() && !candidate.split(path.sep).includes("node_modules"),
    )
    .toSorted((a, b) => a.localeCompare(b));
}

function readJsonObject(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (cause) {
    throw new Error(`Failed to parse '${filePath}': invalid JSON`, { cause });
  }
}

/** Remove the top-level `resolutions` pinning artifact before comparing. */
function stripTopLevelResolutions(value: unknown): unknown {
  /* v8 ignore next -- defensive: package.json is always a JSON object */
  if (!isRecord(value)) return value;
  const { resolutions: _dropped, ...rest } = value;
  return rest;
}

function comparePackageJsonFiles(
  referencePath: string,
  freshPath: string,
  pluginRel: string,
): string[] {
  const referenceCanonical = prettyCanonical(
    stripTopLevelResolutions(readJsonObject(referencePath)),
  );
  const freshCanonical = prettyCanonical(stripTopLevelResolutions(readJsonObject(freshPath)));
  if (referenceCanonical === freshCanonical) return [];
  return [
    `package.json has unexpected changes for ${pluginRel}`,
    ...lineDiff(referenceCanonical.split("\n"), freshCanonical.split("\n")).slice(0, 20),
  ];
}

/** Directories compared as flat maps: relative path → content / subdirectory set. */
interface DirContents {
  files: Map<string, Buffer>;
  dirs: Set<string>;
}

function readDirContents(dir: string): DirContents {
  const files = new Map<string, Buffer>();
  const dirs = new Set<string>();
  const walk = (current: string, rel: string): void => {
    const entries = fs
      .readdirSync(current, { withFileTypes: true })
      .toSorted((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const entryRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        dirs.add(entryRel);
        walk(path.join(current, entry.name), entryRel);
      } else {
        files.set(entryRel, fs.readFileSync(path.join(current, entry.name)));
      }
    }
  };
  walk(dir, "");
  return { files, dirs };
}

function workspaceRelative(dir: string, workspacePath: string): string {
  return path.relative(workspacePath, dir).split(path.sep).join("/");
}

/** Render an `Only in <dir>: <name>` difference line, using workspace-relative paths. */
function onlyInLine(ownerDir: string, rel: string, workspacePath: string): string {
  const parent = path.posix.dirname(rel);
  const base = workspaceRelative(ownerDir, workspacePath);
  const dir = parent === "." ? base : `${base}/${parent}`;
  return `Only in ${dir}: ${path.posix.basename(rel)}`;
}

/** Set members of `one` that `other` does not contain. */
function missingFrom(one: Set<string>, other: Set<string>): Set<string> {
  const missing = new Set<string>();
  for (const value of one) {
    if (!other.has(value)) missing.add(value);
  }
  return missing;
}

/** Whether `rel` lies inside one of the given directories. */
function isUnder(dirs: Set<string>, rel: string): boolean {
  return [...dirs].some((dir) => rel.startsWith(`${dir}/`));
}

/** Lines for files present in the reference: missing on the fresh side or differing. */
function referenceSideLines(
  reference: DirContents,
  fresh: DirContents,
  referenceDir: string,
  freshDir: string,
  workspacePath: string,
  oneSidedDirs: Set<string>,
): string[] {
  const lines: string[] = [];
  const referenceBase = workspaceRelative(referenceDir, workspacePath);
  const freshBase = workspaceRelative(freshDir, workspacePath);

  for (const [rel, referenceContent] of [...reference.files.entries()].toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const freshContent = fresh.files.get(rel);
    if (freshContent === undefined) {
      // A file inside a one-sided directory is covered by the directory line.
      if (!isUnder(oneSidedDirs, rel)) lines.push(onlyInLine(referenceDir, rel, workspacePath));
    } else if (!referenceContent.equals(freshContent)) {
      lines.push(`Files ${referenceBase}/${rel} and ${freshBase}/${rel} differ`);
    }
  }
  return lines;
}

/** Lines for files only present on the fresh side. */
function freshSideLines(
  reference: DirContents,
  fresh: DirContents,
  freshDir: string,
  workspacePath: string,
  oneSidedDirs: Set<string>,
): string[] {
  const lines: string[] = [];
  for (const rel of [...fresh.files.keys()].toSorted((a, b) => a.localeCompare(b))) {
    // A file inside a one-sided directory is covered by the directory line.
    if (!reference.files.has(rel) && !isUnder(oneSidedDirs, rel)) {
      lines.push(onlyInLine(freshDir, rel, workspacePath));
    }
  }
  return lines;
}

/** One line per directory that exists on only one side, without recursing into it. */
function oneSidedDirLines(
  reference: DirContents,
  fresh: DirContents,
  referenceDir: string,
  freshDir: string,
  workspacePath: string,
  oneSidedDirs: Set<string>,
): string[] {
  const lines: string[] = [];
  for (const dir of [...oneSidedDirs].toSorted((a, b) => a.localeCompare(b))) {
    const ownerDir = reference.dirs.has(dir) ? referenceDir : freshDir;
    lines.push(onlyInLine(ownerDir, dir, workspacePath));
  }
  return lines;
}

/**
 * Compare every remaining file of the two directories. Differences are ignored
 * when their line mentions `yarn.lock`, `package.json`, or `embedded` —
 * substring matches anywhere in the line, mirroring the established filter.
 */
function compareOtherFiles(
  referenceDir: string,
  freshDir: string,
  workspacePath: string,
): string[] {
  const reference = readDirContents(referenceDir);
  const fresh = readDirContents(freshDir);
  const oneSidedDirs = new Set([
    ...missingFrom(reference.dirs, fresh.dirs),
    ...missingFrom(fresh.dirs, reference.dirs),
  ]);

  const lines = [
    ...referenceSideLines(reference, fresh, referenceDir, freshDir, workspacePath, oneSidedDirs),
    ...freshSideLines(reference, fresh, freshDir, workspacePath, oneSidedDirs),
    ...oneSidedDirLines(reference, fresh, referenceDir, freshDir, workspacePath, oneSidedDirs),
  ];

  return lines
    .filter(
      (line) =>
        !line.includes("yarn.lock") && !line.includes("package.json") && !line.includes("embedded"),
    )
    .map((line) => `Unexpected file change: ${line}`);
}

function compareReferenceAndFresh(
  referenceDir: string,
  freshDir: string,
  pluginRel: string,
  workspacePath: string,
): string[] {
  const errors: string[] = [];

  // Each file check runs only when the file exists on both sides.
  const referenceLock = path.join(referenceDir, "yarn.lock");
  const freshLock = path.join(freshDir, "yarn.lock");
  if (fs.existsSync(referenceLock) && fs.existsSync(freshLock)) {
    errors.push(
      ...compareYarnLockEquivalence(
        fs.readFileSync(referenceLock, "utf8"),
        fs.readFileSync(freshLock, "utf8"),
      ),
    );
  }

  const referencePackageJson = path.join(referenceDir, "package.json");
  const freshPackageJson = path.join(freshDir, "package.json");
  if (fs.existsSync(referencePackageJson) && fs.existsSync(freshPackageJson)) {
    errors.push(...comparePackageJsonFiles(referencePackageJson, freshPackageJson, pluginRel));
  }

  errors.push(...compareOtherFiles(referenceDir, freshDir, workspacePath));
  return errors;
}

/**
 * Validates that source preparation did not introduce dependency drift.
 *
 * Compares each plugin's initial-export reference (`dist-dynamic.initial-export/`)
 * against the freshly re-exported `dist-dynamic/`: lockfile structural
 * equivalence, `package.json` equality minus top-level `resolutions`, and
 * unchanged remaining files (embedded content excepted). Aggregates drift
 * across all plugins into a single failure; deletes the references only after
 * every plugin passes.
 */
// prettier-ignore
export async function run(ctx: ModuleContext): Promise<void> { // NOSONAR — async for pipeline interface consistency
  const references = findInitialExportReferences(ctx.workspacePath);
  if (references.length === 0) {
    ctx.log("no initial-export references found, nothing to validate");
    return;
  }

  const failures: string[] = [];
  let failedPlugins = 0;
  for (const reference of references) {
    const pluginDir = path.dirname(reference);
    const pluginRel = path.relative(ctx.workspacePath, pluginDir).split(path.sep).join("/");

    const pluginErrors: string[] = [];
    const freshDir = path.join(pluginDir, FRESH_DIR_NAME);
    if (fs.existsSync(freshDir)) {
      pluginErrors.push(...compareReferenceAndFresh(reference, freshDir, pluginRel, ctx.workspacePath));
    } else {
      pluginErrors.push(`dist-dynamic not created for ${path.basename(pluginDir)}`);
    }

    if (pluginErrors.length === 0) {
      ctx.log(`${pluginRel}: stable`);
    } else {
      failedPlugins++;
      failures.push(pluginRel, ...pluginErrors.map((line) => `  ${line}`));
    }
  }

  if (failures.length > 0) {
    throw new Error(
      `Dependency drift detected in ${failedPlugins} of ${references.length} plugin(s):\n${failures.join("\n")}`,
    );
  }

  for (const reference of references) {
    fs.rmSync(reference, { recursive: true });
  }
  ctx.log(
    `removed ${references.length} initial-export reference ${references.length === 1 ? "directory" : "directories"}`,
  );
}
