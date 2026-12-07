import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseDocument } from "yaml";
import { isRecord } from "../../misc-utils.ts";
import type { ModuleContext } from "../../pipeline.ts";

export async function run(ctx: ModuleContext): Promise<void> {
  const manifestPath = path.join(ctx.workspacePath, "package.json");
  const manifest: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
  const scripts = isRecord(manifest) && isRecord(manifest.scripts) ? manifest.scripts : undefined;
  const tsc = typeof scripts?.["tsc:full"] === "string" ? "tsc:full" : "tsc";
  const yarnrcPath = path.join(ctx.workspacePath, ".yarnrc.yml");
  const yarnPath = parseDocument(await readFile(yarnrcPath, "utf8")).get("yarnPath");
  if (typeof yarnPath !== "string" || !yarnPath.trim()) {
    throw new Error(`Expected a yarnPath in '${yarnrcPath}'`);
  }
  const yarn = path.resolve(ctx.workspacePath, yarnPath);
  const logDir = await mkdtemp(path.join(tmpdir(), "prepare-sources-build-"));
  const logPath = path.join(logDir, "yarn.log");

  async function runYarn(...args: string[]): Promise<void> {
    const command = `yarn ${args.join(" ")}`;
    ctx.log(`running ${command}`);

    // Capture both streams on disk so lengthy builds don't hit a child-process buffer limit.
    const logFile = await open(logPath, "w");
    try {
      const child = spawn(process.execPath, [yarn, ...args], {
        cwd: ctx.workspacePath,
        stdio: ["ignore", logFile.fd, logFile.fd],
      });
      const [code, signal] = await once(child, "close");
      if (code !== 0) {
        throw new Error(signal ? `terminated by ${signal}` : `exited with code ${code}`);
      }
    } catch (cause) {
      const output = (await readFile(logPath, "utf8")).trimEnd();
      if (output) ctx.log(output);
      throw new Error(`${command} failed in '${ctx.workspacePath}'. Log file: ${logPath}`, {
        cause,
      });
    } finally {
      await logFile.close();
    }
  }

  await runYarn("install", "--no-immutable");
  await runYarn(tsc);
  await runYarn("build:all");
  await rm(logDir, { recursive: true });
}
