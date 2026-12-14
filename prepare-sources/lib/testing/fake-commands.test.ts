import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { makeTempDir } from "../test-utils.ts";
import { createFakeSpawnSync, type FakeCommandsConfig, type TraceEntry } from "./fake-commands.ts";

const EXPORT_SCRIPT = path.join("fake", "export-dynamic", "export-dynamic.sh");

function makeFake(commands: FakeCommandsConfig = {}): {
  fake: ReturnType<typeof createFakeSpawnSync>;
  trace: TraceEntry[];
} {
  const trace: TraceEntry[] = [];
  const fake = createFakeSpawnSync({ workspacePath: "/ws", commands, trace });
  return { fake, trace };
}

describe("fake-commands", () => {
  it("applies defaults for missing args, options, cwd, and env", () => {
    const { fake, trace } = makeFake();
    const result = fake("yarn");
    expect(result.status).toBe(0);
    expect(trace).toEqual([{ tool: "yarn", args: [], cwd: "." }]);
  });

  it("throws for commands without a fake", () => {
    const { fake } = makeFake();
    expect(() => fake("curl", ["--version"])).toThrow("fake-commands: no fake for command 'curl'");
  });

  it("handles skopeo invocations without arguments", () => {
    const { fake } = makeFake();
    expect(fake("skopeo").status).toBe(0);
  });

  it("omits packages without a name from the workspaces list", () => {
    using tmp = makeTempDir();
    fs.mkdirSync(path.join(tmp.path, "packages", "odd"), { recursive: true });
    fs.mkdirSync(path.join(tmp.path, "packages", "weird"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp.path, "packages", "odd", "package.json"),
      JSON.stringify({ version: "1.0.0" }),
    );
    fs.writeFileSync(path.join(tmp.path, "packages", "weird", "package.json"), '"not-an-object"');
    fs.writeFileSync(path.join(tmp.path, "package.json"), JSON.stringify({ name: "root" }));
    const { fake } = makeFake();
    const result = fake("yarn", ["workspaces", "list", "--json"], { cwd: tmp.path });
    expect(result.stdout.split("\n").filter(Boolean)).toEqual([
      JSON.stringify({ name: "root", location: "." }),
    ]);
  });

  it("exports plugins without a backstage role and rejects malformed packages", () => {
    using tmp = makeTempDir();
    fs.mkdirSync(path.join(tmp.path, "plugins", "roleless"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp.path, "plugins", "roleless", "package.json"),
      JSON.stringify({ name: "@fixtures/roleless", version: "1.0.0" }),
    );
    const pluginsFile = path.join(tmp.path, "plugins-list.yaml");
    fs.writeFileSync(pluginsFile, "plugins/roleless:\n");
    const published = path.join(tmp.path, "published.txt");
    const script = path.join(tmp.path, EXPORT_SCRIPT);
    const env = {
      INPUTS_PLUGINS_FILE: pluginsFile,
      INPUTS_IMAGE_REPOSITORY_PREFIX: "localhost/rhdh",
      INPUTS_IMAGE_TAG_PREFIX: "",
      PUBLISHED_EXPORTS_OUTPUT: published,
    };

    const { fake } = makeFake();
    expect(fake(script, [], { cwd: tmp.path, env }).status).toBe(0);
    expect(
      fs.existsSync(path.join(tmp.path, "plugins", "roleless", "dist-dynamic", "yarn.lock")),
    ).toBe(false);
    expect(fs.readFileSync(published, "utf8")).toBe("localhost/rhdh/fixtures-roleless:1.0.0\n");

    fs.mkdirSync(path.join(tmp.path, "plugins", "broken"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp.path, "plugins", "broken", "package.json"),
      JSON.stringify({ name: "broken" }),
    );
    fs.writeFileSync(pluginsFile, "plugins/broken:\n");
    expect(() => fake(script, [], { cwd: tmp.path, env })).toThrow(/Invalid fixture package\.json/);
  });

  it("treats a colon-less line as the whole path, like the script's sed", () => {
    using tmp = makeTempDir();
    fs.mkdirSync(path.join(tmp.path, "plugins", "roleless"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp.path, "plugins", "roleless", "package.json"),
      JSON.stringify({ name: "@fixtures/roleless", version: "1.0.0" }),
    );
    const pluginsFile = path.join(tmp.path, "plugins-list.yaml");
    fs.writeFileSync(pluginsFile, "plugins/roleless\n");
    const published = path.join(tmp.path, "published.txt");
    const { fake } = makeFake();
    const result = fake(path.join(tmp.path, EXPORT_SCRIPT), [], {
      cwd: tmp.path,
      env: {
        INPUTS_PLUGINS_FILE: pluginsFile,
        INPUTS_IMAGE_REPOSITORY_PREFIX: "localhost/rhdh",
        INPUTS_IMAGE_TAG_PREFIX: "",
        PUBLISHED_EXPORTS_OUTPUT: published,
      },
    });
    // The whole line lands in args as a stray CLI argument, which the real
    // CLI ignores — the export still succeeds and publishes the tag.
    expect(result.status).toBe(0);
    expect(fs.readFileSync(published, "utf8")).toBe("localhost/rhdh/fixtures-roleless:1.0.0\n");
  });

  it("silently skips plugins whose folder is missing, like the script", () => {
    using tmp = makeTempDir();
    const pluginsFile = path.join(tmp.path, "plugins-list.yaml");
    fs.writeFileSync(pluginsFile, "plugins/missing:\n");
    const published = path.join(tmp.path, "published.txt");
    const { fake } = makeFake();
    const result = fake(path.join(tmp.path, EXPORT_SCRIPT), [], {
      cwd: tmp.path,
      env: {
        INPUTS_PLUGINS_FILE: pluginsFile,
        INPUTS_IMAGE_REPOSITORY_PREFIX: "localhost/rhdh",
        INPUTS_IMAGE_TAG_PREFIX: "",
        PUBLISHED_EXPORTS_OUTPUT: published,
      },
    });
    expect(result.status).toBe(0);
    expect(fs.readFileSync(published, "utf8")).toBe("");
    expect(fs.existsSync(path.join(tmp.path, "plugins", "missing"))).toBe(false);
  });
});
