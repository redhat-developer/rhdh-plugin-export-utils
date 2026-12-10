import type { ModuleContext, PipelineModule } from "./pipeline.ts";
import { run as seedFrontendLockfiles } from "./modules/seed-frontend-lockfiles/index.ts";
import { run as hermeticPrep } from "./modules/hermetic-prep/index.ts";
import { run as injectBuildTools } from "./modules/inject-build-tools/index.ts";
import { run as makeSelfContained } from "./modules/make-self-contained/index.ts";
import { run as generateManifests } from "./modules/generate-manifests/index.ts";
import { run as pluginRemoval } from "./modules/plugin-removal/index.ts";
import { run as fileCleanup } from "./modules/file-cleanup/index.ts";
import { run as protocolResolution } from "./modules/protocol-resolution/index.ts";
import { run as build } from "./modules/build/index.ts";
import { run as packageCleanup } from "./modules/package-cleanup/index.ts";
import { run as reExport } from "./modules/re-export/index.ts";
import { run as validate } from "./modules/validate/index.ts";
import { run as constructArtifact } from "./modules/construct-artifact/index.ts";

function notImplemented(ctx: ModuleContext): Promise<void> {
  ctx.log("not yet implemented");
  return Promise.resolve();
}

/** Order is the contract. Replace `notImplemented` with a real module import when implementing. */
export const MODULES: readonly PipelineModule[] = [
  { name: "seed-frontend-lockfiles", run: seedFrontendLockfiles },
  { name: "make-self-contained", run: makeSelfContained },
  { name: "generate-manifests", run: generateManifests },
  { name: "plugin-removal", run: pluginRemoval },
  { name: "file-cleanup", run: fileCleanup },
  { name: "protocol-resolution", run: protocolResolution },
  { name: "package-cleanup", run: packageCleanup },
  { name: "hermetic-prep", run: hermeticPrep },
  { name: "inject-build-tools", run: injectBuildTools },
  { name: "build", run: build },
  { name: "re-export", run: reExport },
  { name: "validate", run: validate },
  { name: "construct-artifact", run: constructArtifact },
];
