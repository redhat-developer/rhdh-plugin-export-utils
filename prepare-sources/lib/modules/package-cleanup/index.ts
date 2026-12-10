import fs from "node:fs";
import path from "node:path";
import { structUtils } from "@yarnpkg/core";
import { parseResolution, parseSyml, stringifySyml } from "@yarnpkg/parsers";
import { writeJsonFile } from "../../fs-utils.ts";
import type { ModuleContext } from "../../pipeline.ts";
import { splitDescriptorKey } from "../../yarn-lock-helpers.ts";
import { DEP_SECTIONS } from "../protocol-resolution/constants.ts";
import { findPackageJsonFiles } from "../protocol-resolution/utils.ts";

function unpatch(key: string, value: string): string {
  const { source } = structUtils.parseRange(value);
  const descriptor = source && structUtils.tryParseDescriptor(source, true);
  if (!descriptor || !descriptor.range.startsWith("npm:")) {
    throw new Error(`Cannot preserve npm resolution for ${key}: ${value}`);
  }
  const name = structUtils.stringifyIdent(descriptor);
  return parseResolution(key).descriptor.fullName === name
    ? descriptor.range
    : `npm:${name}@${descriptor.range.slice(4)}`;
}

export async function run(ctx: ModuleContext): Promise<void> {
  const root = path.resolve(ctx.workspacePath);
  const rootLock = path.join(root, "yarn.lock");
  if (!fs.existsSync(rootLock)) throw new Error("yarn.lock not found at workspace root");

  // The Yarn dependency patch stripping below (unwrap, `@patch:` lockfile blocks and
  // `.yarn/patches/` removal) runs for the backstage workspace only, mirroring
  // sync-midstream.sh's backstage-only `--remove-patches`. TODO: drop it once parity
  // with downstream is no longer required — it exists as a workaround for a Konflux /
  // Hermeto bug (RHIDP-8489: Hermeto rejected Yarn v4 patch locators), which is fixed
  // upstream (Hermeto 0.43.0) and rolled out to Konflux build images since early 2026.
  // `isBackstage` also extends the infrastructure deletion list with `e2e-test`.
  const isBackstage = path.basename(ctx.overlayPath) === "backstage";
  const targets = new Set(["app", "app-next", "app-legacy", "backend"]);
  if (isBackstage) targets.add("e2e-test");
  const missingPaths = new Set(
    [...targets]
      .map((name) => `packages/${name}`)
      .filter((p) => !fs.existsSync(path.join(root, p))),
  );

  const locks = new Set([rootLock]);
  for (const file of findPackageJsonFiles(root)) {
    let dir = path.dirname(file);
    while (dir !== root && !fs.existsSync(path.join(dir, "yarn.lock"))) dir = path.dirname(dir);
    locks.add(path.join(dir, "yarn.lock"));

    const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
    let changed = false;
    for (const section of DEP_SECTIONS) {
      for (const [key, value] of Object.entries(pkg[section] ?? {})) {
        if (targets.has(key)) {
          delete pkg[section][key];
          changed = true;
        } else if (isBackstage && typeof value === "string" && value.startsWith("patch:")) {
          pkg[section][key] = unpatch(key, value);
          changed = true;
        }
      }
    }
    if (file === path.join(root, "package.json")) {
      const list: string[] | undefined = Array.isArray(pkg.workspaces)
        ? pkg.workspaces
        : pkg.workspaces?.packages;
      if (list) {
        const kept = list.filter(
          (p) => !missingPaths.has(p.replace(/^\.\//, "").replace(/\/$/, "")),
        );
        if (kept.length !== list.length) {
          if (Array.isArray(pkg.workspaces)) pkg.workspaces = kept;
          else pkg.workspaces.packages = kept;
          changed = true;
        }
      }
    }
    if (changed) writeJsonFile(file, pkg);
  }

  for (const file of locks) {
    const lock = parseSyml(fs.readFileSync(file, "utf8"));
    let changed = false;
    for (const key of Object.keys(lock)) {
      if (key === "__metadata") continue;
      const remove = splitDescriptorKey(key).some((part) => {
        const descriptor = structUtils.parseDescriptor(part, true);
        return (
          targets.has(structUtils.stringifyIdent(descriptor)) ||
          (isBackstage && descriptor.range.startsWith("patch:"))
        );
      });
      if (remove) {
        delete lock[key];
        changed = true;
      }
    }
    if (changed) fs.writeFileSync(file, stringifySyml(lock));
  }
  if (isBackstage) {
    fs.rmSync(path.join(root, ".yarn/patches"), { recursive: true, force: true });
  }
  ctx.log(`cleaned infrastructure references${isBackstage ? " and Yarn dependency patches" : ""}`);
}
