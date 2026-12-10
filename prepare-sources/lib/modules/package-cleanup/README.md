# package-cleanup

Runs after `protocol-resolution`, before `hermetic-prep`. The source directories have already been scrubbed; this step cleans references, not package directories.

## Inputs and outputs

- In source `package.json` files, remove `app`, `app-next`, `app-legacy` and `backend` by exact name from `dependencies`, `devDependencies`, `peerDependencies`, `optionalDependencies` and `resolutions`. Only the `backstage` overlay also removes `e2e-test`.
- In the root `workspaces` array (or `workspaces.packages`), remove explicit `packages/<target>` paths only when absent on disk. Keep wildcard patterns, live directories, unrelated missing paths and `packages/type-shims`.
- Read the root `yarn.lock` and any nearer lockfile owning a discovered manifest. Remove infrastructure blocks; in the `backstage` overlay only, also remove `patch:` descriptor blocks. Keep plain npm blocks, including their original checksums. Build outputs such as `dist-dynamic` are not source inputs. Unchanged files are not rewritten.
- In the `backstage` overlay only, unwrap `patch:` values in every dependency section (`resolutions`, `dependencies`, `devDependencies`, …) — e.g. `patch:got@npm%3A11.8.2#./fix.patch` becomes `npm:11.8.2` — and remove that workspace's `.yarn/patches/` directory if present. The unwrap and the directory removal share the same scope, so no surviving dependency points at a deleted patch file. Every other workspace keeps its patch values, `@patch:` blocks and patch files untouched. This does not delete overlay patches.

## Differences from sync-midstream.sh

The package names and the `backstage` exception for `e2e-test` follow the catalog script's `--delete` invocations. RHIDP-15839 additionally calls for pruning explicit workspace memberships. Type-shim generation belongs to `protocol-resolution` and is not repeated here.

Legacy `--remove-patches` runs only for `backstage`, scans only `resolutions`, and deletes the whole manifest resolution. It originated as a workaround for a Hermeto bug that rejected Yarn v4 patch locators in Konflux builds (RHIDP-8489); the bug was later fixed upstream (hermetoproject/hermeto#1085). RHIDP-15839 suggested considering unconditional removal; with the original blocker gone, this module keeps the legacy `backstage` scope so other workspaces build exactly what upstream builds. Within `backstage` it deviates from legacy only by scanning every dependency section and preserving the underlying npm pin instead of deleting the resolution entry — including npm aliases. A patch resolution without an identifiable npm source is rejected rather than silently losing the pin. As in the sync script, `backstage` patch lockfile blocks (including Yarn-generated compatibility patch blocks) are discarded before the build's Yarn install; patched checksums are never reused for unpatched packages.

## Tests

`__fixtures__/` contains before/after workspace trees discovered by the shared test harness; the fixture directory names are the test case titles and each ends with its overlay identity (`-in-backstage` or `-outside-backstage`). The in-backstage fixtures declare the identity in an `overlay-name` file, because the overlay directory name — not the test title — selects the backstage-specific rules (`e2e-test` deletion and patch stripping); outside backstage is the default and needs no declaration.
