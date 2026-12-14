# re-export

Re-exports the surviving dynamic plugins from the transformed workspace and
collects each plugin's `io.backstage.dynamic-packages` annotation for the
artifact construction stage.

**Pipeline position:** late in the pipeline — after the transformed workspace
has been built, before the comparison stage consumes its outputs.

## Problem

The workspace still contains the _initial_ export output (`dist-dynamic/`
directories produced right after source checkout). The transformations applied
since then (protocol resolution, package cleanup, hermetic preparation) changed
dependency declarations, so the plugins must be exported again to prove the
transformed workspace produces the same dynamic plugin dependencies — and to
attach authoritative dependency metadata to the prepared source artifact.

## What the module does

1. **Reference rename** — every `dist-dynamic/` directory found under the
   workspace (excluding `node_modules`) is renamed in place to
   `dist-dynamic.initial-export/`. This preserves the initial export as the
   comparison baseline and guarantees the re-export starts from clean
   directories.
2. **Entry classification** — `plugins-list.yaml` lines split at the first `:`
   into plugin path and optional export CLI arguments; the `:` may be omitted
   when there are no arguments. Entries whose folder does not exist are
   skipped (this is where YAML-style `- ` marker lines land — they are
   deliberately not stripped). Accepted entries are written to the temp
   plugins file in the canonical `path:args` form the shared export script
   parses.
3. **Root install** — `yarn install --immutable` at the workspace root.
4. **Per-plugin re-export** — for each valid entry, in list order:
   - _Focused install_: `yarn workspaces focus` on the root package, the
     plugin, and `packages/type-shims` when present. Fails if the focus run
     modifies `yarn.lock`. Then a scoped `yarn tsc` run against a generated
     `tsconfig.export.json` that excludes packages outside the focus set —
     tsc failures are tolerated (expected after focusing) and the temp
     tsconfig is always removed.
   - _Export_: the shared `export-dynamic.sh` is invoked once per plugin with
     a single-entry temp plugins file written inside the overlay directory
     (so the script's overlay-folder resolution still works; the real
     `plugins-list.yaml` is never touched). Images are packaged locally
     (`localhost/rhdh` prefix, never pushed) so their annotations can be read.
     An export that completes without publishing an image tag is recorded as
     a failure — silent skips cannot lose a plugin.
5. **Frontend seeding** — frontend plugins get their fresh
   `dist-dynamic/yarn.lock` seeded again (copied from the workspace lockfile
   and resolved), exactly as after the initial export.
6. **Annotation extraction** — for each distinct published image tag
   (duplicate list entries publish the same tag twice; each tag is inspected
   and removed once), `skopeo inspect --raw containers-storage:<tag>` provides
   the `io.backstage.dynamic-packages` value; results are consolidated into
   `.source-prep/plugin-annotations.json` and the local image is removed with
   `podman rmi` (best-effort).

## Inputs and outputs

| Input                                           | Location                                       |
| ----------------------------------------------- | ---------------------------------------------- |
| Workspace with initial-export `dist-dynamic/`   | `ctx.workspacePath`                            |
| Filtered `plugins-list.yaml`                    | `ctx.overlayPath/plugins-list.yaml`            |
| Local `rhdh-cli` binary (preferred CLI caller)  | `ctx.workspacePath/node_modules/.bin/rhdh-cli` |
| `versions.json` (fallback CLI version and name) | overlay repo root, found walking up            |
| `skopeo`, `podman` on `PATH`                    | runner environment                             |

| Output                                          | Location                                 |
| ----------------------------------------------- | ---------------------------------------- |
| Initial-export reference                        | `plugins/*/dist-dynamic.initial-export/` |
| Re-exported plugin output                       | `plugins/*/dist-dynamic/`                |
| Seeded frontend lockfiles                       | `plugins/*/dist-dynamic/yarn.lock`       |
| Plugin annotations (plugin name → base64 value) | `.source-prep/plugin-annotations.json`   |

The comparison stage reads the reference directories against the fresh
`dist-dynamic/` and removes them after a successful comparison. The artifact
construction stage reads `.source-prep/plugin-annotations.json` to set
per-plugin OCI manifest annotations.

## Non-obvious behavior

**Per-plugin export via the shared script.** The export runs through
`export-dynamic.sh` — the same script the overlay workflow used for the
initial export — invoked once per plugin with a single-entry plugins file and
the workspace-local `rhdh-cli` binary when executable (falling back to the
`versions.json` CLI version). This mirrors how the prepared sources are built
downstream and keeps orchestration identical between the initial export and
the re-export, so any later comparison flags real dependency drift only.

**Annotation naming.** `plugin-annotations.json` is keyed by image-repo plugin
name — the package name with the leading `@` scope stripped and the first `/`
replaced by `-` (e.g. `backstage-plugin-topology`). The names come from the
image tags the export script published, so they cannot diverge from the
images.

**Yarn resolution.** The module invokes bare `yarn` from `PATH`. Yarn ≥ 1.22
reads `yarnPath` from the nearest `.yarnrc.yml` (walking up) and re-executes
the pinned workspace release, so whichever Yarn the runner provides, the
pinned release is what runs.

**Not idempotent.** An existing `dist-dynamic.initial-export/` directory makes
the module throw: the reference must never be silently overwritten. The
pipeline runs once per CI job.

**No pruning.** `dist-dynamic/` keeps whatever the export produced; the
prepared source artifact is assembled from explicitly declared paths, so no
build output needs stripping here.

**Failure handling.** A failing plugin export does not stop the remaining
plugins — all are attempted, then one error lists every failure with its
reason. Seeding and annotation extraction are skipped entirely when any
export failed.

## Error conditions

| Condition                                      | Behavior                            |
| ---------------------------------------------- | ----------------------------------- |
| `plugins-list.yaml` missing                    | Throw                               |
| Entry folder missing (incl. `- ` marker lines) | Skipped (logged)                    |
| `dist-dynamic.initial-export/` already exists  | Throw                               |
| Root `yarn install --immutable` fails          | Throw with captured output          |
| Focused install modifies `yarn.lock`           | Throw                               |
| Scoped tsc reports errors                      | Tolerated (logged)                  |
| Export script fails for a plugin               | Recorded; throws after all plugins  |
| Export publishes no image tag                  | Recorded failure; throws at the end |
| A command cannot be executed (e.g. no skopeo)  | Throw with the spawn error          |
| Annotation missing after successful packaging  | Throw                               |
| `podman rmi` fails                             | Ignored (logged)                    |
| Duplicate plugins-list entries                 | Exported per entry; tag deduped     |
| Empty filtered plugins-list                    | No-op (logged)                      |

## Tests

Fixture-based I/O tests under `__fixtures__/`. External commands (`yarn`,
`skopeo`, `podman`, and the export script) are intercepted by an in-process
`spawnSync` mock via the shared command harness (see `setUpCommandHarness` in
`lib/test-utils.ts`): every invocation is recorded and compared against the
fixture's `expected-commands.json`, including the export script's `INPUTS_*`
environment and single-entry plugins file. Failure modes (failing yarn, export
script, podman, missing skopeo, lockfile mutation) are driven by each
fixture's `commands-config.json`, which sits outside the compared trees.
