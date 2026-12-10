import { describe, expect, it } from "vite-plus/test";

import { loadFixture, testInputOutputExpectations } from "../../test-utils.ts";
import { run } from "./index.ts";

/**
 * Fixture catalog (`__fixtures__/<name>/` — name doubles as the Vitest case title):
 *
 * Passing (assert `output/workspace/` = input minus deleted references):
 *
 * - `passes-when-identical` — reference and fresh output byte-identical
 * - `allows-embedded-checksum-and-resolution-changes` — embedded block
 *   checksum and resolution hash differ, everything else identical
 * - `allows-embedded-content-changes` — embedded plugin is repacked (embedded
 *   file content differs), everything else identical
 * - `allows-one-sided-specifiers` — combined-key merge: descriptors added and
 *   removed while resolved sets and bodies stay identical
 * - `ignores-resolutions-in-package-json` — `package.json` differs only in
 *   top-level `resolutions`
 * - `skips-check-when-lockfile-missing-on-one-side` — reference has no
 *   `yarn.lock`: check skipped and invisible to the remaining-files check
 * - `skips-check-when-package-json-missing-on-one-side` — same quirk for
 *   `package.json`
 * - `noop-when-no-references` — fresh output only, nothing to validate
 * - `ignores-references-inside-node-modules` — a reference under
 *   `node_modules/` is never discovered (and never deleted)
 *
 * Failing (`error` file holds the expected report line):
 *
 * - `throws-when-fresh-dist-dynamic-missing`
 * - `throws-on-missing-resolved-entry` — resolved set lost an entry
 * - `throws-on-extra-resolved-entry` — resolved set gained an entry
 * - `throws-on-body-drift` — non-embedded block body differs
 * - `throws-on-embedded-body-drift` — embedded block differs in its
 *   dependency range only (checksum/resolution identical)
 * - `throws-on-specifier-moved` — same descriptor resolves to a different
 *   version across lockfiles
 * - `throws-on-package-json-drift` — dependency range changed
 * - `throws-on-unexpected-file-change` — two plugins: the passing one proves
 *   per-plugin aggregation; the failing one has a drifted `assets/bundle.js`
 * - `throws-on-unexpected-added-file` — fresh-only nested file is rejected
 * - `throws-on-unexpected-removed-file` — reference-only file is rejected
 * - `throws-on-unexpected-added-directory` — fresh-only nested directory is
 *   rejected (reported once, not recursed)
 * - `throws-on-unexpected-removed-directory` — reference-only directory is
 *   rejected (reported once, not recursed)
 * - `throws-on-invalid-package-json` — unparseable JSON fails loudly
 */
describe("validate", () => {
  testInputOutputExpectations(import.meta.dirname, run);

  it("keeps initial-export references when validation fails", async () => {
    using fixture = loadFixture(import.meta.dirname, "throws-on-body-drift");
    await expect(run(fixture.ctx)).rejects.toThrow("BODY DRIFT");
    expect(
      fixture.workspace.listFiles().filter((file) => file.includes("dist-dynamic.initial-export")),
    ).not.toHaveLength(0);
  });
});
