import { describe, expect, it } from "vite-plus/test";

import { MODULES } from "./modules.ts";

describe("MODULES", () => {
  it("exposes the expected pipeline order", () => {
    expect(MODULES.map((m) => m.name)).toEqual([
      "seed-frontend-lockfiles",
      "make-self-contained",
      "generate-manifests",
      "plugin-removal",
      "file-cleanup",
      "protocol-resolution",
      "package-cleanup",
      "hermetic-prep",
      "inject-build-tools",
      "build",
      "re-export",
      "validate",
      "construct-artifact",
    ]);
  });
});
