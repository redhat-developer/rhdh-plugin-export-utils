import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { loadFixture, makeTempDir, testInputOutputExpectations } from "../../test-utils.ts";
import { run } from "./index.ts";

function setUpTestYarn(fixtureDir?: string): void {
  const sandbox = makeTempDir();
  const trace = path.join(sandbox.path, "actual-yarn-commands.jsonl");
  onTestFinished(() => {
    try {
      if (fixtureDir !== undefined) {
        const expected: unknown = JSON.parse(
          fs.readFileSync(path.join(fixtureDir, "expected-yarn-commands.json"), "utf8"),
        );
        const actual = fs
          .readFileSync(trace, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line): unknown => JSON.parse(line));
        expect(actual, "Yarn command arguments in invocation order").toEqual(expected);
      }
    } finally {
      vi.unstubAllEnvs();
      sandbox[Symbol.dispose]();
    }
  });
  fs.writeFileSync(trace, "");
  vi.stubEnv("TMPDIR", sandbox.path);
  vi.stubEnv("PATH", sandbox.path); // No system Yarn available.
  vi.stubEnv("BUILD_TEST_YARN", path.join(import.meta.dirname, "__fixtures__", "fake-yarn.cjs"));
  vi.stubEnv("BUILD_TEST_YARN_TRACE", trace);
}

describe("build", () => {
  testInputOutputExpectations(import.meta.dirname, run, {
    setup: (_, fixtureDir) => setUpTestYarn(fixtureDir),
  });

  describe("diagnostics outside the workspace", () => {
    beforeEach(() => setUpTestYarn());

    it("logs only commands and removes their temporary log on success", async () => {
      using fixture = loadFixture(
        import.meta.dirname,
        "installs-dependencies-and-prefers-tsc-full-before-the-workspace-wide-build",
      );
      const before = fs.readdirSync(tmpdir()).toSorted();
      await run(fixture.ctx);
      expect(vi.mocked(fixture.ctx.log).mock.calls).toEqual([
        ["running yarn install --no-immutable"],
        ["running yarn tsc:full"],
        ["running yarn build:all"],
      ]);
      expect(fs.readdirSync(tmpdir()).toSorted()).toEqual(before);
    });

    it("reports the exit status and the retained log containing only the failed command's output", async () => {
      using fixture = loadFixture(
        import.meta.dirname,
        "keeps-the-updated-lockfile-and-skips-the-build-when-type-checking-fails",
      );
      const before = new Set(fs.readdirSync(tmpdir()));
      const result = run(fixture.ctx);
      await expect(result).rejects.toMatchObject({ cause: { message: "exited with code 17" } });
      const retained = fs.readdirSync(tmpdir()).filter((entry) => !before.has(entry));
      expect(retained).toHaveLength(1);
      const log = path.join(tmpdir(), ...retained, "yarn.log");
      const output = "stdout from tsc\nstderr from tsc";
      expect(fs.readFileSync(log, "utf8")).toBe(`${output}\n`);
      expect(vi.mocked(fixture.ctx.log).mock.calls).toEqual([
        ["running yarn install --no-immutable"],
        ["running yarn tsc"],
        [output],
      ]);
      await expect(result).rejects.toThrow(
        `yarn tsc failed in '${fixture.ctx.workspacePath}'. Log file: ${log}`,
      );
    });

    it("identifies the missing pinned Yarn release in the command output", async () => {
      using fixture = loadFixture(
        import.meta.dirname,
        "fails-install-when-the-pinned-yarn-release-is-missing",
      );
      await expect(run(fixture.ctx)).rejects.toThrow();
      expect(fixture.ctx.log).toHaveBeenCalledWith(expect.stringContaining("yarn.cjs"));
    });

    it("reports the terminating signal instead of an exit code", async () => {
      using fixture = loadFixture(
        import.meta.dirname,
        "stops-before-type-checking-when-yarn-install-is-terminated-by-a-signal",
      );
      await expect(run(fixture.ctx)).rejects.toMatchObject({
        cause: { message: "terminated by SIGTERM" },
      });
    });

    it("keeps the exit status when the failed command's log cannot be read back", async () => {
      using fixture = loadFixture(
        import.meta.dirname,
        "keeps-the-failure-cause-when-yarn-deletes-the-command-log",
      );
      const result = run(fixture.ctx);
      await expect(result).rejects.toMatchObject({ cause: { message: "exited with code 17" } });
      expect(vi.mocked(fixture.ctx.log).mock.calls).toEqual([
        ["running yarn install --no-immutable"],
        ["running yarn tsc"],
      ]);
      await expect(result).rejects.toThrow(`yarn tsc failed in '${fixture.ctx.workspacePath}'`);
    });

    it("times out a hanging command, prints its log, and reports the timeout", async () => {
      using fixture = loadFixture(
        import.meta.dirname,
        "installs-dependencies-and-prefers-tsc-full-before-the-workspace-wide-build",
      );
      vi.stubEnv("BUILD_TEST_HANG_AT", "install --no-immutable");
      vi.stubEnv("BUILD_TEST_HANG_MS", "30000");
      vi.stubEnv("PREPARE_SOURCES_BUILD_TIMEOUT_MINUTES", "0.005");
      const result = run(fixture.ctx);
      await expect(result).rejects.toMatchObject({
        cause: { message: "timed out after 0.005 minutes" },
      });
      expect(fixture.ctx.log).toHaveBeenCalledWith(
        "stdout from install --no-immutable\nstderr from install --no-immutable",
      );
      await expect(result).rejects.toThrow("yarn install --no-immutable failed");
    });

    it("logs a heartbeat with elapsed time and log size while a command runs", async () => {
      using fixture = loadFixture(
        import.meta.dirname,
        "installs-dependencies-and-prefers-tsc-full-before-the-workspace-wide-build",
      );
      vi.stubEnv("BUILD_TEST_HANG_AT", "install --no-immutable");
      vi.stubEnv("BUILD_TEST_HANG_MS", "400");
      vi.stubEnv("PREPARE_SOURCES_BUILD_HEARTBEAT_MS", "50");
      await run(fixture.ctx);
      const heartbeats = vi
        .mocked(fixture.ctx.log)
        .mock.calls.map(([message]) => message)
        .filter((message) => message.startsWith("yarn install --no-immutable still running"));
      expect(heartbeats.length).toBeGreaterThan(0);
      for (const message of heartbeats) {
        expect(message).toMatch(
          /yarn install --no-immutable still running \(\d+s elapsed, log \d+ bytes\)/,
        );
      }
    });

    it("rejects an invalid timeout configuration", async () => {
      using fixture = loadFixture(
        import.meta.dirname,
        "installs-dependencies-and-prefers-tsc-full-before-the-workspace-wide-build",
      );
      vi.stubEnv("PREPARE_SOURCES_BUILD_TIMEOUT_MINUTES", "soon");
      await expect(run(fixture.ctx)).rejects.toThrow(
        "Invalid PREPARE_SOURCES_BUILD_TIMEOUT_MINUTES 'soon': expected a positive number",
      );
    });
  });
});
