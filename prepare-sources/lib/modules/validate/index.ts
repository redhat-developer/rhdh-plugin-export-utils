import fs from "node:fs";
import path from "node:path";

import type { ModuleContext } from "../../pipeline.ts";
import type { ParsedLockfile } from "../../yarn-lock-helpers.ts";
import { isRecord } from "../../misc-utils.ts";
import { compareYarnLockEquivalence, parseLockfile } from "./comparator.ts";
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

function readLockfile(filePath: string): ParsedLockfile {
  try {
    return parseLockfile(fs.readFileSync(filePath, "utf8"));
  } catch (cause) {
    throw new Error(`Failed to parse '${filePath}': invalid lockfile`, { cause });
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

function compareReferenceAndFresh(
  referenceDir: string,
  freshDir: string,
  pluginRel: string,
): string[] {
  const errors: string[] = [];

  // Each file check runs only when the file exists on both sides.
  const referenceLock = path.join(referenceDir, "yarn.lock");
  const freshLock = path.join(freshDir, "yarn.lock");
  if (fs.existsSync(referenceLock) && fs.existsSync(freshLock)) {
    errors.push(
      ...compareYarnLockEquivalence(readLockfile(referenceLock), readLockfile(freshLock)),
    );
  }

  const referencePackageJson = path.join(referenceDir, "package.json");
  const freshPackageJson = path.join(freshDir, "package.json");
  if (fs.existsSync(referencePackageJson) && fs.existsSync(freshPackageJson)) {
    errors.push(...comparePackageJsonFiles(referencePackageJson, freshPackageJson, pluginRel));
  }

  return errors;
}

/**
 * Validates that source preparation did not introduce dependency drift.
 *
 * Compares each plugin's initial-export reference (`dist-dynamic.initial-export/`)
 * against the freshly re-exported `dist-dynamic/`: lockfile structural
 * equivalence and `package.json` equality minus top-level `resolutions` —
 * exactly the comparisons the legacy validation effectively performed.
 * Aggregates drift across all plugins into a single failure; deletes the
 * references only after every plugin passes.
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
      pluginErrors.push(...compareReferenceAndFresh(reference, freshDir, pluginRel));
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
