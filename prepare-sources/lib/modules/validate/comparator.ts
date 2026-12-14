import { parseSyml, stringifySyml } from "@yarnpkg/parsers";

import {
  packageNameFromDescriptor,
  splitDescriptorKey,
  type LockfileEntry,
  type ParsedLockfile,
} from "../../yarn-lock-helpers.ts";
import { canonicalize, lineDiff } from "./diff.ts";

/** A lockfile block indexed by resolved `name@version`. */
interface IndexedBlock {
  /** Original compound key — used when rendering diffs. */
  key: string;
  entry: LockfileEntry;
  /** Any descriptor of the key references `file:./embedded/` or `@workspace:`. */
  embedded: boolean;
}

interface IndexedLockfile {
  byNameVersion: Map<string, IndexedBlock>;
  specToNameVersion: Map<string, string>;
}

function isEmbeddedKey(key: string): boolean {
  return splitDescriptorKey(key).some(
    (descriptor) => descriptor.includes("file:./embedded/") || descriptor.includes("@workspace:"),
  );
}

/** Render a single block back to lockfile text — for diff output. */
function renderBlock(key: string, entry: LockfileEntry): string[] {
  return stringifySyml({ [key]: entry }).split("\n");
}

function bodyDiff(
  nameVersion: string,
  referenceKey: string,
  referenceEntry: LockfileEntry,
  freshKey: string,
  freshEntry: LockfileEntry,
): string[] {
  return [
    `--- old yarn.lock body for ${nameVersion}`,
    `+++ new yarn.lock body for ${nameVersion}`,
    ...lineDiff(renderBlock(referenceKey, referenceEntry), renderBlock(freshKey, freshEntry)),
  ];
}

/** Drop the two fields whose changes are allowed for embedded / `@workspace:` blocks. */
function stripChecksumAndResolution(entry: LockfileEntry): LockfileEntry {
  const rest: Record<string, unknown> = { ...entry };
  delete rest.checksum;
  delete rest.resolution;
  return rest;
}

/** Parse lockfile content — throws on malformed SYML. */
export function parseLockfile(content: string): ParsedLockfile {
  return parseSyml(content);
}

/**
 * Index a lockfile: resolved `name@version` → block and descriptor →
 * `name@version`. Later entries win, matching install-time key merges. Blocks
 * without a version are invisible to the comparison.
 */
function indexLockfile(lockfile: ParsedLockfile): IndexedLockfile {
  const byNameVersion = new Map<string, IndexedBlock>();
  const specToNameVersion = new Map<string, string>();

  for (const [key, entry] of Object.entries(lockfile)) {
    if (key === "__metadata") continue;
    const descriptors = splitDescriptorKey(key);
    const firstDescriptor = descriptors[0];
    /* v8 ignore next 2 -- defensive: keys always yield at least one descriptor */
    if (firstDescriptor === undefined) continue;
    /* v8 ignore next -- defensive: Yarn always writes a version */
    if (!entry.version) continue;
    /* v8 ignore next -- defensive: descriptors always carry a package name */
    const name = packageNameFromDescriptor(firstDescriptor) ?? firstDescriptor;
    const nameVersion = `${name}@${entry.version}`;
    byNameVersion.set(nameVersion, { key, entry, embedded: isEmbeddedKey(key) });
    for (const descriptor of descriptors) {
      specToNameVersion.set(descriptor, nameVersion);
    }
  }
  return { byNameVersion, specToNameVersion };
}

/** Differences of resolved `name@version` sets: `MISSING` / `EXTRA` lines. */
function findResolvedSetErrors(reference: IndexedLockfile, fresh: IndexedLockfile): string[] {
  const errors: string[] = [];
  for (const nameVersion of reference.byNameVersion.keys()) {
    if (!fresh.byNameVersion.has(nameVersion)) {
      errors.push(`MISSING in new lockfile: ${nameVersion}`);
    }
  }
  for (const nameVersion of fresh.byNameVersion.keys()) {
    if (!reference.byNameVersion.has(nameVersion)) {
      errors.push(`EXTRA in new lockfile: ${nameVersion}`);
    }
  }
  return errors;
}

/** Drift lines for every block whose body differs between the two lockfiles. */
function findBlockBodyErrors(reference: IndexedLockfile, fresh: IndexedLockfile): string[] {
  const errors: string[] = [];
  for (const [nameVersion, referenceBlock] of reference.byNameVersion) {
    const freshBlock = fresh.byNameVersion.get(nameVersion);
    /* v8 ignore next 2 -- defensive: resolved-set equality guarantees presence */
    if (freshBlock === undefined) continue;
    errors.push(...describeBlockDrift(nameVersion, referenceBlock, freshBlock));
  }
  return errors;
}

/** Drift lines for one block: empty when the two bodies are equivalent. */
function describeBlockDrift(
  nameVersion: string,
  referenceBlock: IndexedBlock,
  freshBlock: IndexedBlock,
): string[] {
  const embedded = referenceBlock.embedded || freshBlock.embedded;
  const referenceEntry = embedded
    ? stripChecksumAndResolution(referenceBlock.entry)
    : referenceBlock.entry;
  const freshEntry = embedded ? stripChecksumAndResolution(freshBlock.entry) : freshBlock.entry;
  if (canonicalize(referenceEntry) === canonicalize(freshEntry)) return [];
  return [
    embedded
      ? `BODY DRIFT (embedded/workspace) for ${nameVersion}`
      : `BODY DRIFT for ${nameVersion}`,
    ...bodyDiff(nameVersion, referenceBlock.key, referenceEntry, freshBlock.key, freshEntry),
  ];
}

/** Ownership errors: a descriptor present in both lockfiles must not move. */
function findDescriptorOwnershipErrors(
  reference: IndexedLockfile,
  fresh: IndexedLockfile,
): string[] {
  const errors: string[] = [];
  const descriptors = new Set([
    ...reference.specToNameVersion.keys(),
    ...fresh.specToNameVersion.keys(),
  ]);
  for (const descriptor of descriptors) {
    const referenceNameVersion = reference.specToNameVersion.get(descriptor);
    const freshNameVersion = fresh.specToNameVersion.get(descriptor);
    // One-sided descriptors are accepted — Yarn merges combined keys during install.
    if (referenceNameVersion === undefined || freshNameVersion === undefined) continue;
    if (referenceNameVersion !== freshNameVersion) {
      errors.push(`SPECIFIER MOVED: ${descriptor}: ${referenceNameVersion} → ${freshNameVersion}`);
    }
  }
  return errors;
}

/**
 * Structural equivalence check between the reference (initial export) and the
 * fresh (re-exported) parsed lockfiles.
 *
 * Rules, in order — the first failing stage stops the comparison:
 *
 * 1. **Identical resolved sets.** Every `name@version` must exist in both
 *    lockfiles (`MISSING` / `EXTRA` otherwise).
 * 2. **Identical block bodies.** Full-entry comparison per `name@version`;
 *    embedded / `@workspace:` blocks are compared with their `checksum` and
 *    `resolution` fields removed.
 * 3. **Stable descriptor ownership.** A descriptor present in both lockfiles
 *    must resolve to the same `name@version`. One-sided descriptors are
 *    accepted — Yarn merges combined keys during install.
 *
 * @returns Error lines; empty when the lockfiles are equivalent.
 */
export function compareYarnLockEquivalence(
  reference: ParsedLockfile,
  fresh: ParsedLockfile,
): string[] {
  const referenceIndex = indexLockfile(reference);
  const freshIndex = indexLockfile(fresh);

  const resolvedSetErrors = findResolvedSetErrors(referenceIndex, freshIndex);
  if (resolvedSetErrors.length > 0) return resolvedSetErrors;

  const blockBodyErrors = findBlockBodyErrors(referenceIndex, freshIndex);
  if (blockBodyErrors.length > 0) return blockBodyErrors;

  return findDescriptorOwnershipErrors(referenceIndex, freshIndex);
}
