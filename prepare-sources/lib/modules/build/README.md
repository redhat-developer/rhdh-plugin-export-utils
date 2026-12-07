# build

Checks that the transformed workspace can install its dependencies, compile
TypeScript, and build before re-export.

## What the module does

The module uses the Yarn release pinned by `yarnPath` in the workspace's
`.yarnrc.yml`, not a global Yarn. From the workspace path, in order:

1. Runs `yarn install --no-immutable` so Yarn can update the lockfile.
2. Runs `yarn tsc:full` if the workspace's `package.json` declares that script;
   otherwise runs `yarn tsc`.
3. Runs `yarn build:all`. Yarn resolves the command; a root script declaration
   is not required and `yarn build` is not a fallback.

Build outputs such as `dist/` and `dist-types/` stay in place. On success,
only the commands are logged. On the first failure, the module stops, prints
the failed command's output, and reports the path to its retained log.
