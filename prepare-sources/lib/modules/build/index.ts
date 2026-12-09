import { spawn } from "node:child_process";
import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseDocument } from "yaml";
import { isRecord } from "../../misc-utils.ts";
import type { ModuleContext } from "../../pipeline.ts";

function readPositiveNumberEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid ${name} '${raw}': expected a positive number`);
  }
  return value;
}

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
  const timeoutMinutes = readPositiveNumberEnv("PREPARE_SOURCES_BUILD_TIMEOUT_MINUTES", 60);
  const heartbeatMilliseconds = readPositiveNumberEnv("PREPARE_SOURCES_BUILD_HEARTBEAT_MS", 60_000);
  const logDir = await mkdtemp(path.join(tmpdir(), "prepare-sources-build-"));
  const logPath = path.join(logDir, "yarn.log");

  async function runYarn(...args: string[]): Promise<void> {
    const command = `yarn ${args.join(" ")}`;
    ctx.log(`running ${command}`);

    // Capture both streams on disk so lengthy builds don't hit a child-process buffer limit.
    const logFile = await open(logPath, "w");
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMinutes * 60_000);
      // Relay progress while a command runs: a job-level kill in CI would otherwise
      // leave the log file unreadable, with only the "running" line in the job log.
      const startedAt = Date.now();
      const heartbeat = setInterval(() => {
        void logFile.stat().then(({ size }) => {
          const elapsed = Math.round((Date.now() - startedAt) / 1000);
          ctx.log(`${command} still running (${elapsed}s elapsed, log ${size} bytes)`);
        });
      }, heartbeatMilliseconds);
      try {
        const child = spawn(process.execPath, [yarn, ...args], {
          cwd: ctx.workspacePath,
          stdio: ["ignore", logFile.fd, logFile.fd],
          signal: controller.signal,
        });
        // Aborting also emits an 'error' event (AbortError) on the child; without a
        // listener it would crash the process. The close event reports the timeout,
        // so wait for it directly rather than through events.once(), which would
        // reject on that error event.
        child.once("error", () => {});
        const [code, signal] = await new Promise<[number | null, string | null]>((resolve) => {
          child.once("close", (exitCode, closeSignal) => resolve([exitCode, closeSignal]));
        });
        if (code !== 0) {
          if (controller.signal.aborted) {
            throw new Error(`timed out after ${timeoutMinutes} minutes`);
          }
          throw new Error(signal ? `terminated by ${signal}` : `exited with code ${code}`);
        }
      } finally {
        clearTimeout(timeout);
        clearInterval(heartbeat);
      }
    } catch (cause) {
      let output = "";
      try {
        output = (await readFile(logPath, "utf8")).trimEnd();
      } catch {
        // Best effort: the original failure is more important than recovering its log.
      }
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
  await rm(logDir, { recursive: true, force: true });
}
