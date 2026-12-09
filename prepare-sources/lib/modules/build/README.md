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

Build outputs such as `dist/` and `dist-types/` stay in place.

## Timeouts and progress

Each command is bounded by a timeout, 60 minutes by default, configurable with
`PREPARE_SOURCES_BUILD_TIMEOUT_MINUTES`. On timeout the command is terminated
and reported like any other failure. While a command runs, the module logs a
heartbeat every minute — configurable with `PREPARE_SOURCES_BUILD_HEARTBEAT_MS` —
with the elapsed time and current log size, so CI job logs show progress even
when the job is killed before the module can report.

## Logs

Command output is captured to a log file outside the workspace rather than
streamed. On success, only the commands and heartbeats are logged, and the
temporary log directory is removed, ignoring a directory that already
disappeared. On the first failure, the module stops, prints the failed
command's output when it can be recovered, and reports the exit status or
terminating signal along with the path to its retained log. The original
failure is never masked by problems reading the log back.
