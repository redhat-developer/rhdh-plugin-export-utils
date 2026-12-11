/**
 * resolve-lock-drift.js
 *
 * Lock-drift fallback for the update-plugins-repo-refs discovery.
 *
 * The version-keyed candidate set is built from the gitHead values of
 * published npm versions. A dependency-lock-only fix (security or
 * Dependabot lock bumps) publishes no version, so it never enters the
 * candidate set and the workspace pointer stays pinned to a pre-fix
 * commit. This module selects the LAST COMMIT THAT TOUCHED THE
 * WORKSPACE'S OWN yarn.lock — the minimal, surgical pointer move —
 * instead of the shared branch tip.
 *
 * Zero runtime dependencies (Node >= 18: builtin fetch). All repository
 * access is unauthenticated and read-only:
 *   - git ls-remote / blobless shallow clone for the path history
 *   - raw.githubusercontent.com for file content
 *
 * Inputs (environment):
 *   INPUT_WORKSPACE       workspace record as JSON: { workspace, branch, repo,
 *                          flat, targetBackstageVersion, ... }
 *   INPUT_SELECTED_COMMIT version-keyed selection result (may be empty)
 *   INPUT_OVERLAY_REPO    overlay repository (owner/name)
 *   INPUT_LOCK_DRIFT_ONLY "true" to suppress non-drift selections
 *
 * Outputs ($GITHUB_OUTPUT):
 *   workspace-commit  the commit the pointer should move to
 *   drift-selected    "true" when the selection came from the drift path
 */

'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const RAW = 'https://raw.githubusercontent.com';
const PROBE_DEPTH = 500;

/** Sanitize a value for a workflow command annotation. */
function annotate(level, title, message) {
  const t = title.replace(/[%\r\n]/g, ' ');
  const m = message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  process.stdout.write(`::${level} title=${t}::${m}\n`);
}

/** Append a key/value pair to $GITHUB_OUTPUT. */
function setOutput(key, value) {
  const out = process.env.GITHUB_OUTPUT;
  if (!out) {
    return;
  }
  fs.appendFileSync(out, `${key}=${value}\n`);
}

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) {
    return null;
  }
  return res.text();
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/**
 * Resolve the probe branch: the same-named branch in the source
 * repository when it exists, else the repository default branch.
 */
function probeBranchFor(sourceUrl, branch) {
  const sameNamed = git(['ls-remote', sourceUrl, `refs/heads/${branch}`]);
  if (sameNamed) {
    return branch;
  }
  const symref = git(['ls-remote', '--symref', sourceUrl, 'HEAD']);
  const headInfo = symref
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith('ref: '));
  if (!headInfo) {
    return null;
  }
  const m = /^ref:\s+refs\/heads\/(\S+)/.exec(headInfo);
  return m ? m[1] : null;
}

/**
 * Find the last commit that touched lockPath on probeBranch, using a
 * blobless shallow clone (commit and tree objects only).
 *
 * --full-history is essential: default history simplification skips
 * changes that entered through merge commits, which can report a
 * "last touch" that is older than what the pin already contains
 * (observed live on the scorecard workspace).
 *
 * A candidate that is an ANCESTOR of the baseline is never proposed:
 * the baseline already contains its lock state, so proposing it would
 * be a pointer downgrade. The shared create-pr regression guard would
 * refuse it downstream anyway; this keeps the decision honest here.
 *
 * Returns the commit SHA, or null when it cannot be determined or is
 * not more recent than the baseline.
 */
function lastLockCommit(sourceUrl, probeBranch, lockPath, baselineRef, wsName) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-drift-'));
  try {
    git(['clone', '--quiet', '--filter=blob:none', '--no-checkout',
      '--single-branch', '--branch', probeBranch, `--depth=${PROBE_DEPTH}`,
      sourceUrl, dir]);
    const commit = git(['log', '--full-history', '--format=%H', '-1', '--', lockPath], dir);
    if (!commit) {
      return null;
    }
    if (baselineRef && commit !== baselineRef) {
      const baselineKnown = (() => {
        try {
          git(['cat-file', '-e', `${baselineRef}^{commit}`], dir);
          return true;
        } catch {
          return false;
        }
      })();
      if (baselineKnown) {
        try {
          // Exit code 0: commit is an ancestor of the baseline.
          execFileSync('git', ['merge-base', '--is-ancestor', commit, baselineRef], { cwd: dir });
          annotate('notice', 'Dependency-lock drift ignored',
            `${wsName}: the last lock-changing commit ${commit.slice(0, 10)} is already `
            + `contained in the current baseline ${baselineRef.slice(0, 10)}; nothing newer to take.`);
          return null;
        } catch {
          // Not an ancestor: the candidate is genuinely more recent.
        }
      }
    }
    return commit;
  } catch (err) {
    annotate('warning', 'Dependency-lock drift probe failed',
      `could not clone ${sourceUrl}@${probeBranch} (depth ${PROBE_DEPTH}): ${err.message}`);
    return null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The backstage line guard. The candidate's major.minor line must equal
 * the branch target's line. The pin's label is deliberately NOT trusted
 * (it can be a stale main-lineage label on a release branch).
 */
function lineOf(version) {
  return version ? version.split('.').slice(0, 2).join('.') : null;
}

async function main() {
  const workspace = JSON.parse(process.env.INPUT_WORKSPACE);
  const selected = (process.env.INPUT_SELECTED_COMMIT || '').trim();
  const overlayRepo = (process.env.INPUT_OVERLAY_REPO || '').trim();
  const lockDriftOnly = process.env.INPUT_LOCK_DRIFT_ONLY === 'true';

  const wsName = workspace.workspace;
  const repository = workspace.repo;
  const wsBranch = workspace.branch;
  const flat = workspace.flat === true || workspace.flat === 'true';
  const targetBs = workspace.targetBackstageVersion || '';

  let commit = selected;
  let driftSelected = 'false';

  if (!wsName || !repository || !wsBranch) {
    setOutput('workspace-commit', commit);
    setOutput('drift-selected', driftSelected);
    return;
  }

  const lockPath = flat ? 'yarn.lock' : `workspaces/${wsName}/yarn.lock`;
  const bsPath = flat ? 'backstage.json' : `workspaces/${wsName}/backstage.json`;
  const sourceUrl = `https://github.com/${repository}.git`;

  // 1. The current pin: the authoritative "what we ship today".
  const sourceJsonText = await fetchText(`${RAW}/${overlayRepo}/${wsBranch}/workspaces/${wsName}/source.json`);
  const pinnedRef = sourceJsonText ? JSON.parse(sourceJsonText)['repo-ref'] : null;

  const baselineRef = selected || pinnedRef;
  if (pinnedRef) {
    // 2. The workspace's own last lock-touch.
    const probeBranch = probeBranchFor(sourceUrl, wsBranch);
    const lockCommit = probeBranch
      ? lastLockCommit(sourceUrl, probeBranch, lockPath, baselineRef, wsName)
      : null;

    // 3. No-drift gates.
    if (!lockCommit) {
      annotate('warning', 'Dependency-lock drift probe failed',
        `${wsName}: no commit touching ${lockPath} found on ${probeBranch || 'the source branch'} within depth ${PROBE_DEPTH}`);
    } else if (lockCommit === baselineRef) {
      // The baseline already IS the last lock-touch: nothing newer to take.
    } else {
      const oldLock = await fetchText(`${RAW}/${repository}/${baselineRef}/${lockPath}`);
      const newLock = await fetchText(`${RAW}/${repository}/${lockCommit}/${lockPath}`);
      if (oldLock !== null && newLock !== null && oldLock !== newLock) {
        // 4. Line guard, judged against the branch target.
        const candidateBsRaw = await fetchText(`${RAW}/${repository}/${lockCommit}/${bsPath}`);
        const candidateBs = candidateBsRaw
          ? (JSON.parse(candidateBsRaw).version || '')
          : '';
        const candidateLine = lineOf(candidateBs);
        const targetLine = lineOf(targetBs);
        if (!candidateBs || !targetBs || candidateLine === targetLine) {
          commit = lockCommit;
          driftSelected = 'true';
          annotate('notice', 'Dependency-lock drift',
            `${wsName}: selecting the last lock-changing commit ${lockCommit.slice(0, 10)} `
            + `(baseline ${baselineRef.slice(0, 10)}); the workspace lock changed without a `
            + `backstage line move (candidate ${candidateBs || '?'}, target ${targetBs || '?'}). `
            + `Diff: https://github.com/${repository}/compare/${baselineRef}...${lockCommit}`);
        } else {
          annotate('warning', 'Dependency-lock drift ignored',
            `${wsName}: the lock-changing commit is on a newer backstage line `
            + `(${candidateBs}) than the branch target (${targetBs}); left to compatibility-checked discovery.`);
        }
      }
    }
  } else {
    annotate('warning', 'lock-drift-only', `${wsName}: current pin unknown; leaving the selection untouched.`);
  }

  // 5. Suppression: in lock-drift-only mode a version-keyed selection
  //    resets to the pin, so create-pr-if-necessary sees sourceEqual and
  //    creates no PR. Only a drift-driven selection survives.
  if (lockDriftOnly && driftSelected !== 'true') {
    if (pinnedRef) {
      commit = pinnedRef;
      process.stdout.write(`lock-drift-only: no dependency-lock drift for ${wsName}; suppressing the version-keyed selection.\n`);
    }
  }

  setOutput('workspace-commit', commit);
  setOutput('drift-selected', driftSelected);
}

main().catch((err) => {
  annotate('error', 'Resolve lock drift', err.stack || String(err));
  process.exit(1);
});
