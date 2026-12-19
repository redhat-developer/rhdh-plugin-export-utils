/**
 * lock-drift/resolve-lock-drift.js
 *
 * Lock-drift fallback for the update-plugins-repo-refs discovery.
 *
 * The version-keyed candidate set is built from the gitHead values of
 * published npm versions. A dependency-lock-only fix (security or
 * Dependabot lock bumps) publishes no version, so it never enters the
 * candidate set and the workspace pointer stays pinned to a pre-fix
 * commit. This module selects the LAST COMMIT THAT TOUCHED THE
 * WORKSPACE'S OWN yarn.lock — the minimal, surgical pointer move —
 * and outputs the backstage version read at that commit so the PR
 * metadata describes the drift commit, not the version-keyed
 * candidate.
 *
 * Zero runtime dependencies (Node >= 18). All repository access is
 * unauthenticated and read-only.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { annotate, fetchText, git, safeRepoId, safeGitRef, RAW } from './shared.js';

const PROBE_DEPTH = 1000;

/**
 * Resolve the probe branch: the same-named branch in the source
 * repository when it exists, else the repository default branch.
 */
function resolveProbeBranch(sourceUrl, namedBranch) {
  try {
    if (git(['ls-remote', sourceUrl, `refs/heads/${namedBranch}`])) {
      return namedBranch;
    }
    const symref = git(['ls-remote', '--symref', sourceUrl, 'HEAD']);
    const head = symref.split('\n').map((l) => l.trim()).find((l) => l.startsWith('ref: '));
    if (!head) {
      return null;
    }
    const match = /^ref:\s+refs\/heads\/(\S+)/.exec(head);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/**
 * Find the last commit that touched lockPath on probeBranch, using a
 * blobless shallow clone (--full-history so merge-carried changes are
 * not missed). A candidate that is an ancestor of the pin is never
 * proposed (anti-downgrade guard).
 *
 * Returns the commit SHA, or null.
 */
function findLastLockCommit(sourceUrl, probeBranch, lockPath, pinnedRef, wsName) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-drift-'));
  try {
    git(['clone', '--quiet', '--filter=blob:none', '--no-checkout',
      '--single-branch', '--branch', probeBranch, `--depth=${PROBE_DEPTH}`,
      sourceUrl, dir]);
    const commit = git(['log', '--full-history', '--format=%H', '-1', '--', lockPath], dir);
    if (!commit) {
      annotate('warning', 'Dependency-lock drift probe failed',
        `${wsName}: no commit touching ${lockPath} found on ${probeBranch} within depth ${PROBE_DEPTH}`);
      return null;
    }
    if (commit === pinnedRef) {
      return null;
    }
    // Verify the pinned ref is visible in the probe. If not, the depth
    // may not reach back far enough and the anti-downgrade check below
    // could produce a false positive.
    let pinVisible = false;
    try {
      git(['cat-file', '-e', `${pinnedRef}^{commit}`], dir);
      pinVisible = true;
    } catch {
      pinVisible = false;
    }
    if (!pinVisible) {
      annotate('warning', 'Dependency-lock drift probe incomplete',
        `${wsName}: the pinned ref ${pinnedRef.slice(0, 10)} is not reachable within the probe depth ` +
        `(the anti-downgrade guard may be inaccurate); proceeding but confidence is reduced.`);
    }
    try {
      // Exit code 0: the lock-touch commit is an ancestor of the pin —
      // the pin already contains its lock state. Nothing newer to take.
      if (pinVisible) {
        git(['merge-base', '--is-ancestor', commit, pinnedRef], dir);
        return null;
      }
    } catch {
      // Not an ancestor: the candidate is genuinely more recent.
    }
    return commit;
  } catch {
    return null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The backstage main.minor line. */
function backstageLine(version) {
  return version ? version.split('.').slice(0, 2).join('.') : null;
}

/**
 * Read the workspace YAML lock at a specific ref. Returns null on
 * any failure.
 */
async function lockAtRef(repository, ref, lockPath) {
  return fetchText(`${RAW}/${repository}/${ref}/${lockPath}`);
}

/**
 * Read the backstage.json version at a specific ref. Returns '' on
 * any failure.
 */
async function backstageAtRef(repository, ref, bsPath) {
  const text = await fetchText(`${RAW}/${repository}/${ref}/${bsPath}`);
  if (!text) {
    return '';
  }
  try {
    return JSON.parse(text).version || '';
  } catch {
    return '';
  }
}

/** Resolve the pointer for a single workspace. Returns the commit,
 * the drift flag, the backstage version read at the selected commit
 * (when drift fired), and the pinned ref (so the entry point does
 * not need to re-fetch it). */
async function resolveWorkspace(workspace, selectedCommit, overlayRepo, lockDriftOnly) {
  const wsName = workspace.workspace;
  const repository = safeRepoId(workspace.repo);
  const wsBranch = workspace.branch;
  const flat = workspace.flat === true || workspace.flat === 'true';
  const targetBs = workspace.targetBackstageVersion || '';

  if (!wsName || !repository || !wsBranch) {
    return { commit: selectedCommit, driftSelected: false, driftBackstage: '',
                 pinnedRef: null };
  }

  const lockPath = flat ? 'yarn.lock' : `workspaces/${wsName}/yarn.lock`;
  const bsPath = flat ? 'backstage.json' : `workspaces/${wsName}/backstage.json`;
  const sourceUrl = `https://github.com/${repository}.git`;

  const pinText = await fetchText(`${RAW}/${overlayRepo}/${wsBranch}/workspaces/${wsName}/source.json`);
  if (!pinText) {
    annotate('warning', 'lock-drift', `${wsName}: cannot read source.json; leaving selection untouched.`);
    return { commit: selectedCommit, driftSelected: false, driftBackstage: '',
                 pinnedRef: null };
  }
  const pinnedRef = safeGitRef(JSON.parse(pinText)['repo-ref'] || '');
  if (!pinnedRef) {
    return { commit: selectedCommit, driftSelected: false, driftBackstage: '',
                 pinnedRef: null };
  }

  // The backstage workspace (backstage/backstage) is pinned by the
  // release manifest injection, never by npm discovery. Its source
  // repo has no same-named branch (the probe would fall back to
  // master) and no root backstage.json, so neither the anti-downgrade
  // baseline nor the same-line guard can apply: drift resolution would
  // repoint it to an arbitrary master commit. Never resolve drift for
  // it — return the pin so lock-drift-only suppression still applies.
  if (repository === 'backstage/backstage') {
    process.stdout.write(
      `lock-drift: ${wsName} on ${wsBranch} is manifest-pinned (backstage/backstage); drift resolution skipped.\n`);
    return { commit: selectedCommit, driftSelected: false, driftBackstage: '',
                 pinnedRef };
  }

  // The drift baseline is ALWAYS the pinned ref — what the overlay
  // actually ships today. The version-keyed selection may point at a
  // main-lineage npm gitHead that has nothing to do with the release
  // branch's lock state; using it as the baseline produced PRs with
  // main-lineage metadata applied to release-branch commits.
  const probeBranch = resolveProbeBranch(sourceUrl, wsBranch);
  const lockCommit = probeBranch
    ? findLastLockCommit(sourceUrl, probeBranch, lockPath, pinnedRef, wsName)
    : null;

  if (!lockCommit) {
    return { commit: selectedCommit, driftSelected: false, driftBackstage: '',
                 pinnedRef };
  }

  const pinLock = await lockAtRef(repository, pinnedRef, lockPath);
  const candidateLock = await lockAtRef(repository, lockCommit, lockPath);
  if (pinLock === null || candidateLock === null || pinLock === candidateLock) {
    return { commit: selectedCommit, driftSelected: false, driftBackstage: '',
                 pinnedRef };
  }

  const candidateBs = await backstageAtRef(repository, lockCommit, bsPath);
  // Fail closed: a drift selection must be able to prove its backstage
  // line. A source without a readable backstage.json at the lock commit
  // cannot prove compatibility (observed: flat repos without a root
  // backstage.json), so the selection stays with version-keyed
  // discovery instead of bypassing the same-line guard.
  if (!candidateBs || !targetBs) {
    annotate('warning', 'Dependency-lock drift ignored',
      `${wsName}: cannot read a backstage version at the lock-changing commit (target ${targetBs || '?'}); ` +
      `left to compatibility-checked discovery.`);
    return { commit: selectedCommit, driftSelected: false, driftBackstage: '',
                 pinnedRef };
  }
  if (backstageLine(candidateBs) !== backstageLine(targetBs)) {
    annotate('warning', 'Dependency-lock drift ignored',
      `${wsName}: the lock-changing commit is on a newer backstage line ` +
      `(${candidateBs}) than the branch target (${targetBs}); left to compatibility-checked discovery.`);
    return { commit: selectedCommit, driftSelected: false, driftBackstage: '',
                 pinnedRef };
  }

  annotate('notice', 'Dependency-lock drift',
    `${wsName}: selecting the last lock-changing commit ${lockCommit.slice(0, 10)} ` +
    `(pin ${pinnedRef.slice(0, 10)}); the workspace lock changed without a backstage line move ` +
    `(candidate ${candidateBs || '?'}, target ${targetBs || '?'}). ` +
    `Diff: https://github.com/${repository}/compare/${pinnedRef}...${lockCommit}`);

  return { commit: lockCommit, driftSelected: true,
               driftBackstage: candidateBs, pinnedRef };
}

/**
 * In lock-drift-only mode, reset a non-drift selection to the pin so
 * create-pr-if-necessary sees sourceEqual and creates no PR. Only a
 * drift-driven selection survives. The pinnedRef comes from the
 * resolver result — no second fetch, no leak.
 */
function applySuppression(result, lockDriftOnly, wsName) {
  if (lockDriftOnly && !result.driftSelected) {
    if (result.pinnedRef) {
      process.stdout.write(`lock-drift-only: no dependency-lock drift for ${wsName}; suppressing the version-keyed selection.\n`);
      return { ...result, commit: result.pinnedRef };
    }
    annotate('warning', 'lock-drift-only', `${wsName}: current pin unknown; leaving the selection untouched.`);
  }
  return result;
}

/**
 * Refresh the workspace record's plugin versions at the final commit.
 * create-pr-if-necessary syncs catalog metadata from these versions:
 * a synthesized record carries the versions read at the PIN, and a
 * drift selection moves the pointer without publishing a version, so
 * without this refresh the metadata keeps describing the old source
 * and publish-time metadata validation fails whenever the drift
 * commit crosses a version boundary. gitHead is set to the selected
 * commit so the record always describes what source.json will pin.
 * A per-plugin read failure keeps the existing entry (fail-open);
 * the next run retries.
 */
async function refreshPluginsAtCommit(record, commit) {
  if (!commit || !Array.isArray(record.plugins) || record.plugins.length === 0) {
    return record;
  }
  const repository = safeRepoId(record.repo);
  if (!repository) {
    return record;
  }
  const plugins = await Promise.all(record.plugins.map(async (p) => {
    if (!p || !p.directory) {
      return p;
    }
    const pkgText = await fetchText(`${RAW}/${repository}/${commit}/${p.directory}/package.json`);
    if (pkgText) {
      try {
        const version = JSON.parse(pkgText).version;
        if (version) {
          return { ...p, version, gitHead: commit };
        }
      } catch {
        // fall through to the existing entry
      }
    }
    return p;
  }));
  return { ...record, plugins };
}

// ---- entry point ----

const workspace = JSON.parse(process.env.INPUT_WORKSPACE || '{}');
const selectedCommit = (process.env.INPUT_SELECTED_COMMIT || '').trim();
const overlayRepo = (process.env.INPUT_OVERLAY_REPO || '').trim();
const lockDriftOnly = process.env.INPUT_LOCK_DRIFT_ONLY === 'true';

try {
  const overlayId = safeRepoId(overlayRepo);
  if (!overlayId) {
    throw new Error(`Invalid overlay repository: ${overlayRepo}`);
  }
  const resolved = await resolveWorkspace(workspace, selectedCommit, overlayId, lockDriftOnly);
  const final = applySuppression(resolved, lockDriftOnly, workspace.workspace || '?');
  const refreshed = await refreshPluginsAtCommit(workspace, final.commit);

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `workspace-commit=${final.commit || ''}\n`);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `drift-selected=${final.driftSelected}\n`);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `drift-backstage-version=${final.driftBackstage || ''}\n`);
    // Single-line JSON: the record create-pr will pin must describe the
    // selected commit (see refreshPluginsAtCommit).
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `workspace-json=${JSON.stringify(refreshed)}\n`);
  }
} catch (err) {
  annotate('error', 'Resolve lock drift', err.stack || String(err));
  process.exit(1);
}
