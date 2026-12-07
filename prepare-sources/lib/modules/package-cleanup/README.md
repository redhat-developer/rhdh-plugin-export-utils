# package-cleanup

Runs after `protocol-resolution`, before `hermetic-prep`. The source directories have already been scrubbed; this step cleans references, not package directories.

## Inputs and outputs

- In source `package.json` files, remove `app`, `app-next`, `app-legacy` and `backend` by exact name from `dependencies`, `devDependencies`, `peerDependencies`, `optionalDependencies` and `resolutions`. Only the `backstage` overlay also removes `e2e-test`.
- In the root `workspaces` array (or `workspaces.packages`), remove explicit `packages/<target>` paths only when absent on disk. Keep wildcard patterns, live directories, unrelated missing paths and `packages/type-shims`.
- Read the root `yarn.lock` and any nearer lockfile owning a discovered manifest. Remove infrastructure and `patch:` descriptor blocks. Keep plain npm blocks, including their original checksums. Build outputs such as `dist-dynamic` are not source inputs. Unchanged files are not rewritten.
- In all workspaces, unwrap `resolutions` values such as `patch:got@npm%3A11.8.2#./fix.patch` to `npm:11.8.2` and remove the workspace's `.yarn/patches/` directory if present. This does not delete overlay patches.

## Differences from sync-midstream.sh

The package names and the `backstage` exception for `e2e-test` follow the catalog script's `--delete` invocations. RHIDP-15839 additionally calls for pruning explicit workspace memberships. Type-shim generation belongs to `protocol-resolution` and is not repeated here.

Legacy `--remove-patches` runs only for `backstage` and deletes the whole manifest resolution. This module strips patches in every workspace **without dropping the npm override**. It retains the selector and the underlying package, including npm aliases. A patch resolution without an identifiable npm source is rejected rather than silently losing the pin. As in the sync script, patch lockfile blocks (including Yarn-generated compatibility patch blocks) are discarded before the build's Yarn install; patched checksums are never reused for unpatched packages.

## Tests

`__fixtures__/` contains before/after workspace trees discovered by the shared test harness; the fixture directory names are the test case titles. The Backstage fixture declares its overlay identity in an `overlay-name` file, because the overlay directory name — not the test title — selects the `e2e-test` deletion rule.
