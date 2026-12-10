import { describe } from "vite-plus/test";

import { testInputOutputExpectations } from "../../test-utils.ts";
import { run } from "./index.ts";

/**
 * Fixture catalog. Directory names are the Vitest case titles and every one ends with
 * its overlay identity — `-in-backstage` or `-outside-backstage`. The in-backstage
 * fixtures declare the identity in an `overlay-name` file, because the overlay directory
 * name — not the case title — must select the backstage-specific rules (`e2e-test`
 * deletion and patch stripping); outside backstage is the default and needs no
 * declaration.
 *
 * In backstage:
 *
 * - `removes-e2e-test-from-backstage-and-keeps-live-workspace-paths`: the Backstage-only
 *   `e2e-test` deletion applies across dependency sections; existing directories and globs
 *   survive.
 * - `strips-patches-while-preserving-npm-pins-and-aliases-in-backstage`: parent-qualified
 *   overrides keep their underlying package and range.
 * - `unwraps-patch-references-in-every-dependency-section-in-backstage`: patched
 *   `dependencies` and `devDependencies` are unwrapped like `resolutions`, so deleting
 *   `.yarn/patches/` leaves no dangling patch file references.
 * - `rejects-patch-resolutions-with-a-malformed-source-descriptor-in-backstage`: invalid
 *   Yarn descriptor.
 * - `rejects-patch-resolutions-with-a-non-npm-source-in-backstage`: valid descriptor,
 *   unsupported protocol.
 *
 * Outside backstage:
 *
 * - `cleans-nested-lockfiles-and-preserves-e2e-test-and-patches-outside-backstage`: the
 *   overlay name, not the manifest name, selects the exceptions; patch resolutions,
 *   `@patch:` blocks and dist-dynamic output stay untouched outside Backstage.
 * - `preserves-patch-references-and-files-outside-backstage`: no patch value, lockfile
 *   block or `.yarn/patches/` file is touched in a non-Backstage workspace.
 * - `leaves-unaffected-manifests-and-lockfiles-unchanged-outside-backstage`: no-op inputs
 *   stay byte-identical.
 * - `fails-when-the-root-yarn-lock-is-missing-outside-backstage`: the root lockfile is
 *   required.
 */
describe("package-cleanup", () => {
  testInputOutputExpectations(import.meta.dirname, run);
});
