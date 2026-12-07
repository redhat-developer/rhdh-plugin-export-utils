import { describe } from "vite-plus/test";

import { testInputOutputExpectations } from "../../test-utils.ts";
import { run } from "./index.ts";

/**
 * Fixture catalog (each directory name is also the Vitest case title):
 *
 * - `removes-e2e-test-from-backstage-and-keeps-live-workspace-paths`: the Backstage-only
 *   `e2e-test` deletion applies across dependency sections; existing directories and globs
 *   survive (overlay identity comes from the fixture's `overlay-name` file)
 * - `cleans-nested-lockfiles-and-preserves-e2e-test-outside-backstage`: the overlay name,
 *   not the manifest name, selects the exception; dist-dynamic output is untouched.
 * - `strips-patches-while-preserving-npm-pins-and-aliases`: parent-qualified overrides
 *   keep their underlying package and range.
 * - `leaves-unaffected-manifests-and-lockfiles-unchanged`: no-op inputs stay byte-identical.
 * - `fails-when-the-root-yarn-lock-is-missing`: the root lockfile is required.
 * - `rejects-patch-resolutions-with-a-malformed-source-descriptor`: invalid Yarn descriptor.
 * - `rejects-patch-resolutions-with-a-non-npm-source`: valid descriptor, unsupported protocol.
 */
describe("package-cleanup", () => {
  testInputOutputExpectations(import.meta.dirname, run);
});
