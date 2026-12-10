# validate

Validates that source preparation did not introduce dependency drift: every
plugin's initial-export output — set aside as `dist-dynamic.initial-export/`
before the second export — is compared against the freshly re-exported
`dist-dynamic/`.

**Pipeline position:** runs after the transformed workspace has been exported a
second time, before the prepared sources are bundled. See `modules.ts` for the
current ordering.

## Problem

The transformation between the two exports rewrites dependency specifiers and
lockfile entries so the workspace builds without the original monorepo. If
that transformation is lossy, the re-exported plugin ships different dependency
versions than the initial export — silent version drift. This module proves
the two exports are equivalent and fails the pipeline otherwise.

## What the module does

For every `dist-dynamic.initial-export/` directory under the workspace (paths
inside `node_modules/` are ignored):

1. **Lockfile equivalence** — `yarn.lock` is compared structurally: identical
   sets of resolved `name@version` entries, identical block bodies
   (embedded / `@workspace:` blocks tolerate checksum and resolution-hash
   changes), and no descriptor may resolve to a different version than before.
   Descriptors present on only one side are accepted when the resolved sets
   match — Yarn merges combined keys during install.
2. **`package.json` equality** — compared with the top-level `resolutions`
   field removed (a build-time pinning artifact of the first export).
3. **Remaining files** — the two directories must not differ in any other
   file, except under `embedded/` (repacking embedded packages changes
   checksums).

A plugin whose fresh `dist-dynamic/` is missing fails. Plugins without a
reference directory are not validated. When every plugin passes, all reference
directories are deleted; when any fails, they are all kept for inspection and
the module throws one aggregated report listing every drift line.

## Inputs and outputs

| Input                     | Location                                 |
| ------------------------- | ---------------------------------------- |
| Initial-export references | `plugins/*/dist-dynamic.initial-export/` |
| Re-exported output        | `plugins/*/dist-dynamic/`                |

| Output                        | Location                                                           |
| ----------------------------- | ------------------------------------------------------------------ |
| Reference directories removed | `plugins/*/dist-dynamic.initial-export/` (deleted on full success) |
| Drift report                  | Thrown error message (references kept on failure)                  |

## Non-obvious behavior

**Compared files may be absent.** Each of the two file checks runs only when
the file exists on both sides, and a missing `yarn.lock` or `package.json` is
also invisible to the remaining-files check. This mirrors the established
validation semantics — in a healthy pipeline both exports always produce both
files.

**Substring filters.** A remaining-file difference is ignored when its path
mentions `yarn.lock`, `package.json`, or `embedded` — anywhere in the path,
not only as the file name. One-sided directories are reported once, without
recursing into their contents.

**Lockfile parsing.** Lockfiles are parsed with the shared `@yarnpkg/parsers`
helpers; block bodies are compared as full parsed entries — every field,
including ones this package does not model — so drift in rare fields is still
caught. Key order and formatting are irrelevant. Descriptors whose entries
carry no version are invisible to the comparison.

**No partial cleanup.** Reference directories are deleted only after every
plugin passed; a single failure keeps them all. A pre-existing reference is
never assumed stale — the module validates whatever it finds.

## Error conditions

| Condition                                        | Behavior                      |
| ------------------------------------------------ | ----------------------------- |
| No reference directories                         | No-op (logged)                |
| Reference without fresh `dist-dynamic/`          | Throw (aggregated)            |
| Lockfile / `package.json` / remaining-file drift | Throw (aggregated, refs kept) |
| Unparseable `package.json` or lockfile           | Throw with the file path      |

## Tests

Fixture-based tests under `__fixtures__/`: pass fixtures assert the workspace
state after the run (references deleted, everything else untouched); fail
fixtures carry an `error` file with the expected report line. `diff.ts` has
focused unit tests for canonical serialization and line diffing. One explicit
test asserts references survive a failed validation.
