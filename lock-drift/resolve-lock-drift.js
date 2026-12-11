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
 * Zero runtime dependencies (Node >= 18). All repository access is
 * unauthenticated and read-only.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RAW = 'https://raw.githubusercontent.com';
const PROBE_DEPTH = 500;

/** Emit a workflow command annotation. */
function annotate(level, title, message) {
  const t = title.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  const m = message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  process.stdout.write(`::${level} title=${t}::${m}\n`);
}

/** Run a git command, returning trimmed stdout. Throws on failure. */
function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/** Fetch text from a URL, returning null on any failure. */
async function fetchText(url) {
  try {
    const res = await fetch(url);
    return res.ok ? await res.text() : null;
  } catch {
    return null;
  }
}

/** Validate a repository identifier (owner/name or owner/repo). */
function safeRepoId(repo) {
  const valid = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
  return valid.test(repo) ? repo : null;
}

/** Validate a git ref (full SHA, branch, or tag). */
function safeGitRef(ref) {
  const valid = /^[0-9a-f]{7,40}$|^(?![-.])[a-zA-Z0-9._-]+$/;
  return valid.test(ref) ? ref : null;
}

/** Read and parse a JSON file. Returns null on any failure. */
function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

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
 * not missed). A candidate that is an ancestor of the baseline is
 * never proposed (anti-downgrade guard).
 *
 * Returns the commit SHA, or null.
 */
function findLastLockCommit(sourceUrl, probeBranch, lockPath, baselineRef) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-drift-'));
  try {
    git(['clone', '--quiet', '--filter=blob:none', '--no-checkout',
      '--single-branch', '--branch', probeBranch, `--depth=${PROBE_DEPTH}`,
      sourceUrl, dir]);
    const commit = git(['log', '--full-history', '--format=%H', '-1', '--', lockPath], dir);
    if (!commit || commit === baselineRef) {
      return null;
    }
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', commit, baselineRef], { cwd: dir });
      return null; // ancestor of the baseline: nothing newer to take
    } catch {
      return commit;
    }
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
 * Gate 1: the lock content must actually differ between the baseline
 * and the candidate (byte comparison — a revert pair must not
 * produce a no-op refresh).
 */
async function lockChanged(repository, baselineRef, candidateRef, lockPath) {
  const oldLock = await fetchText(`${RAW}/${repository}/${baselineRef}/${lockPath}`);
  const newLock = await fetchText(`${RAW}/${repository}/${candidateRef}/${lockPath}`);
  return oldLock !== null && newLock !== null && oldLock !== newLock;
}

/**
 * Gate 2: the candidate must be on the same backstage major.minor
 * line as the branch target. The pin's own label is not trusted
 * (it can be a stale main-lineage label on a release branch).
 */
async function sameBackstageLine(repository, candidateRef, bsPath, targetVersion) {
  const bsText = await fetchText(`${RAW}/${repository}/${candidateRef}/${bsPath}`);
  let candidateVersion = '';
  if (bsText) {
    try {
      candidateVersion = JSON.parse(bsText).version || '';
    } catch {
      candidateVersion = '';
    }
  }
  if (!candidateVersion || !targetVersion) {
    return true; // unknown: allow (conservative permissive)
  }
  return backstageLine(candidateVersion) === backstageLine(targetVersion);
}

/** Resolve the pointer for a single workspace. */
async function resolveWorkspace(workspace, selectedCommit, overlayRepo, lockDriftOnly) {
  const wsName = workspace.workspace;
  const repository = safeRepoId(workspace.repo);
  const wsBranch = workspace.branch;
  const flat = workspace.flat === true || workspace.flat === 'true';
  const targetBs = workspace.targetBackstageVersion || '';

  if (!wsName || !repository || !wsBranch || !safeGitRef(wsBranch)) {
    return { commit: selectedCommit, driftSelected: false };
  }

  const lockPath = flat ? 'yarn.lock' : `workspaces/${wsName}/yarn.lock`;
  const bsPath = flat ? 'backstage.json' : `workspaces/${wsName}/backstage.json`;
  const sourceUrl = `https://github.com/${repository}.git`;

  const pinText = await fetchText(`${RAW}/${overlayRepo}/${wsBranch}/workspaces/${wsName}/source.json`);
  if (!pinText) {
    annotate('warning', 'lock-drift', `${wsName}: cannot read source.json; leaving selection untouched.`);
    return { commit: selectedCommit, driftSelected: false };
  }
  const pinnedRef = safeGitRef(JSON.parse(pinText)['repo-ref'] || '');
  if (!pinnedRef) {
    return { commit: selectedCommit, driftSelected: false };
  }

  const baselineRef = selectedCommit || pinnedRef;
  const probeBranch = resolveProbeBranch(sourceUrl, wsBranch);
  const lockCommit = probeBranch
    ? findLastLockCommit(sourceUrl, probeBranch, lockPath, baselineRef)
    : null;

  if (!lockCommit) {
    return { commit: baselineRef, driftSelected: false };
  }

  if (!await lockChanged(repository, baselineRef, lockCommit, lockPath)) {
    return { commit: baselineRef, driftSelected: false };
  }

  if (!await sameBackstageLine(repository, lockCommit, bsPath, targetBs)) {
    annotate('warning', 'Dependency-lock drift ignored',
      `${wsName}: the lock-changing commit is on a newer backstage line than the branch target; left to compatibility-checked discovery.`);
    return { commit: baselineRef, driftSelected: false };
  }

  annotate('notice', 'Dependency-lock drift',
    `${wsName}: selecting the last lock-changing commit ${lockCommit.slice(0, 10)} (baseline ${baselineRef.slice(0, 10)}); the workspace lock changed without a backstage line move. Diff: https://github.com/${repository}/compare/${baselineRef}...${lockCommit}`);

  return { commit: lockCommit, driftSelected: true };
}

/** In lock-drift-only mode, reset a non-drift selection to the pin. */
function applySuppression(result, pinnedRef, lockDriftOnly, wsName) {
  if (lockDriftOnly && !result.driftSelected) {
    if (pinnedRef) {
      process.stdout.write(`lock-drift-only: no dependency-lock drift for ${wsName}; suppressing the version-keyed selection.\n`);
      return { commit: pinnedRef, driftSelected: false };
    }
    annotate('warning', 'lock-drift-only', `${wsName}: current pin unknown; leaving the selection untouched.`);
  }
  return result;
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
  const result = await resolveWorkspace(workspace, selectedCommit, overlayId, lockDriftOnly);
  const pinnedRefText = await fetchText(`${RAW}/${overlayId}/${workspace.branch}/workspaces/${workspace.workspace}/source.json`);
  const pinnedRef = pinnedRefText ? safeGitRef(JSON.parse(pinnedRefText)['repo-ref'] || '') : null;
  const final = applySuppression(result, pinnedRef, lockDriftOnly, workspace.workspace || '?');

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `workspace-commit=${final.commit}\n`);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `drift-selected=${final.driftSelected}\n`);
  }
} catch (err) {
  annotate('error', 'Resolve lock drift', err.stack || String(err));
  process.exit(1);
}
