/**
 * synthesize-missing-workspaces.js
 *
 * Lock-drift-only mode gate bypass. Lock-only fixes publish no npm
 * version, so scoped workspaces whose candidates all fall outside the
 * backstage window are dropped by version-keyed discovery BEFORE the
 * update matrix is built — the drift resolver never gets a chance to
 * run for exactly the workspaces it exists for.
 *
 * This module adds a minimal workspace record for every mandatory,
 * include-scoped overlay workspace that has no candidate records:
 * identity from the overlay's own source.json (repo, pin, flat,
 * repo-backstage-version) and plugins from the overlay's
 * plugins-list.yaml with the package identity at the pinned ref.
 *
 * Zero runtime dependencies (Node >= 18). All repository access is
 * unauthenticated and read-only.
 */

import fs from 'node:fs';
import path from 'node:path';
import { annotate, fetchText, safeRepoId, safeGitRef, RAW } from './shared.js';

/** Parse a JSON file, returning null on any failure. */
function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Parse the overlay's plugins-list.yaml: strip comments and blanks,
 * cut each entry at the first colon. Returns directory paths. */
function pluginDirectories(pluginsListFile) {
  try {
    return fs.readFileSync(pluginsListFile, 'utf8')
      .split('\n')
      .map((l) => { const idx = l.indexOf('#'); return (idx >= 0 ? l.substring(0, idx) : l).trim(); })
      .filter((l) => l.length > 0)
      .map((l) => l.split(':')[0].trim())
      .filter((l) => l.length > 0);
  } catch {
    return [];
  }
}

/** Check a workspace name against include/exclude patterns. */
function workspaceMatches(name, patterns) {
  return patterns.some((p) => {
    try {
      return new RegExp(p).test(name);
    } catch {
      return false;
    }
  });
}

/** Determine whether this workspace should be synthesized. */
function shouldSynthesize(existingKeys, key, wsName, include, exclude) {
  if (existingKeys.includes(key)) {
    return false;
  }
  if (include.length > 0 && !workspaceMatches(wsName, include)) {
    return false;
  }
  return !(exclude.length > 0 && workspaceMatches(wsName, exclude));
}

/** Read and validate the overlay source.json for a workspace. */
function readSourceJson(repoRoot, ws) {
  const sourceJson = readJsonFile(path.join(repoRoot, 'workspaces', ws, 'source.json'));
  if (!sourceJson) {
    return null;
  }
  const repo = safeRepoId(String(sourceJson.repo || '')
    .replace(/^https:\/\/github\.com\//, '')
    .replaceAll('.git', ''));
  const ref = safeGitRef(sourceJson['repo-ref'] || '');
  const flat = sourceJson['repo-flat'] === true || sourceJson['repo-flat'] === 'true';
  if (!repo || !ref) {
    return null;
  }
  return { repo, ref, flat, labeledBackstage: sourceJson['repo-backstage-version'] || '' };
}

/** Resolve the workspace's backstage version. The overlay's own
 * repo-backstage-version is authoritative; the source repo's backstage.json
 * at the pinned ref may carry a stale label. */
async function resolveBackstage(sourceInfo, ws, branchVersions, branch) {
  if (sourceInfo.labeledBackstage) {
    return sourceInfo.labeledBackstage;
  }
  const bsPath = sourceInfo.flat ? 'backstage.json' : `workspaces/${ws}/backstage.json`;
  const bsText = await fetchText(`${RAW}/${sourceInfo.repo}/${sourceInfo.ref}/${bsPath}`);
  if (bsText) {
    try {
      const version = JSON.parse(bsText).version;
      if (version) {
        return version;
      }
    } catch {
      // fall through
    }
  }
  return branchVersions[branch] || '';
}

/** Resolve the workspace's plugin list from the overlay's
 * plugins-list.yaml with package identity at the pinned ref.
 * Each plugin entry maps to a candidate record the version-keyed
 * selection can see (gitHead = pin, so the drift resolver can
 * promote it to the lock-changing commit). */
async function resolvePlugins(repoRoot, ws, sourceInfo, backstage) {
  const directories = pluginDirectories(path.join(repoRoot, 'workspaces', ws, 'plugins-list.yaml'));
  const paths = directories.map((dir) =>
    sourceInfo.flat ? `${dir}/package.json` : `workspaces/${ws}/${dir}/package.json`);
  const results = await Promise.allSettled(paths.map((p) =>
    fetchText(`${RAW}/${sourceInfo.repo}/${sourceInfo.ref}/${p}`)));

  const plugins = [];
  for (let i = 0; i < directories.length; i++) {
    const dir = directories[i];
    const pkgText = results[i].status === 'fulfilled' ? results[i].value : null;
    if (!pkgText) {
      annotate('warning', 'lock-drift-only synthesis',
        `cannot read package.json for ${ws} plugin dir ${dir} at ${sourceInfo.ref.slice(0, 10)}; skipping dir`);
      continue;
    }
    try {
      const pkg = JSON.parse(pkgText);
      if (pkg.name && pkg.version) {
        const recordDir = sourceInfo.flat ? dir : `workspaces/${ws}/${dir}`;
        plugins.push({
          name: pkg.name,
          directory: recordDir,
          version: pkg.version,
          gitHead: sourceInfo.ref,
          backstageVersion: backstage,
        });
      }
    } catch {
      continue;
    }
  }
  return plugins;
}

/** Build a synthesized workspace record, or null if the workspace
 * cannot be safely synthesized. */
async function buildWorkspaceRecord(repoRoot, ws, branch, branchVersions) {
  const sourceInfo = readSourceJson(repoRoot, ws);
  if (!sourceInfo) {
    return null;
  }
  // The backstage workspace (backstage/backstage) is owned by the
  // release manifest injection step of the reusable workflow: it runs
  // after this one and would skip its own injection when the record
  // already exists. Synthesizing it here would pre-empt the manifest
  // path and route the workspace through the drift resolver, which
  // must never move it. Leave it to the manifest.
  if (sourceInfo.repo === 'backstage/backstage') {
    process.stdout.write(
      `  lock-drift-only: skipping ${ws} on ${branch}: the release manifest owns the backstage workspace\n`);
    return null;
  }
  const backstage = await resolveBackstage(sourceInfo, ws, branchVersions, branch);
  const plugins = await resolvePlugins(repoRoot, ws, sourceInfo, backstage);
  if (plugins.length === 0) {
    annotate('warning', 'lock-drift-only synthesis',
      `no plugin directories resolved for ${branch}__${ws}; skipping synthesis (create-pr requires at least one directory)`);
    return null;
  }
  return {
    workspace: ws,
    branch,
    backstageVersion: backstage,
    repo: sourceInfo.repo,
    flat: sourceInfo.flat,
    matchType: 'exact',
    targetBackstageVersion: branchVersions[branch] || '',
    plugins,
  };
}

// ---- entry point ----

const lockDriftOnly = process.env.INPUT_LOCK_DRIFT_ONLY === 'true';
const workspacesFile = process.env.INPUT_WORKSPACES_FILE || 'workspaces.json';
const mandatoryFile = process.env.INPUT_MANDATORY_FILE || 'mandatory-workspaces.json';
const branchVersionsFile = process.env.INPUT_BRANCH_VERSIONS_FILE || 'branch-versions.json';
const repoRoot = process.env.INPUT_REPO_ROOT || process.cwd();
const include = (process.env.INPUT_INCLUDE_WORKSPACES || '').split(/\s+/).filter(Boolean);
const exclude = (process.env.INPUT_EXCLUDE_WORKSPACES || '').split(/\s+/).filter(Boolean);

try {
  if (lockDriftOnly) {
    const workspaces = readJsonFile(workspacesFile) || {};
    const mandatory = readJsonFile(mandatoryFile) || {};
    const branchVersions = readJsonFile(branchVersionsFile) || {};
    const existingKeys = Object.keys(workspaces);

    let count = 0;
    for (const [branch, workspacesList] of Object.entries(mandatory)) {
      for (const ws of workspacesList || []) {
        const key = `${branch}__${ws}`;
        if (!shouldSynthesize(existingKeys, key, ws, include, exclude)) {
          continue;
        }
        const record = await buildWorkspaceRecord(repoRoot, ws, branch, branchVersions);
        if (record) {
          workspaces[key] = record;
          count += 1;
          process.stdout.write(`  lock-drift-only: added ${key} (no published candidates in the backstage window)\n`);
        }
      }
    }
    process.stdout.write(`lock-drift-only: synthesized ${count} workspace record(s) without published candidates\n`);
    fs.writeFileSync(workspacesFile, `${JSON.stringify(workspaces, null, 2)}\n`);
  }
} catch (err) {
  annotate('error', 'Synthesize missing workspaces', err.stack || String(err));
  process.exit(1);
}
