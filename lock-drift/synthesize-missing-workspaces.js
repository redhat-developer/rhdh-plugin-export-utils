/**
 * synthesize-missing-workspaces.js
 *
 * Lock-drift-only mode gate bypass. Lock-only fixes publish no npm
 * version, so scoped workspaces whose candidates all fall outside the
 * backstage window are dropped by version-keyed discovery BEFORE the
 * update matrix is built — the drift resolver never gets a chance to
 * run for exactly the workspaces it exists for (observed live: the
 * first end-to-end run ended with "No workspace found" and no matrix).
 *
 * This module adds a minimal workspace record for every mandatory,
 * include-scoped overlay workspace that has no candidate records:
 * identity from the overlay's own source.json (repo, pin, flat,
 * repo-backstage-version) and plugins from the overlay's
 * plugins-list.yaml with the package identity at the pinned ref. The
 * candidate selection downstream then sees exactly one candidate (the
 * pin), which the drift resolver can promote to the lock-changing
 * commit.
 *
 * Zero runtime dependencies (Node >= 18). All repository access is
 * unauthenticated and read-only: local checkout files for overlay
 * data, raw.githubusercontent.com for source-repository content.
 *
 * Inputs (environment):
 *   INPUT_LOCK_DRIFT_ONLY       "true" to synthesize; otherwise passthrough
 *   INPUT_WORKSPACES_FILE       workspaces.json path (mutated in place)
 *   INPUT_MANDATORY_FILE        mandatory-workspaces.json path
 *   INPUT_BRANCH_VERSIONS_FILE  branch-versions.json path
 *   INPUT_REPO_ROOT             overlay repository checkout root
 *   INPUT_INCLUDE_WORKSPACES    run-scoped include patterns (may be empty)
 *   INPUT_EXCLUDE_WORKSPACES    exclude patterns (may be empty)
 */

'use strict';

const fs = require('fs');
const path = require('path');

const RAW = 'https://raw.githubusercontent.com';

function annotate(level, title, message) {
  const t = title.replace(/[%\r\n]/g, ' ');
  const m = message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  process.stdout.write(`::${level} title=${t}::${m}\n`);
}

async function fetchText(url) {
  try {
    const res = await fetch(url);
    if (!res.ok) {
      return null;
    }
    return await res.text();
  } catch {
    return null;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Parse the overlay's plugins-list.yaml the same way the discovery
 * does: strip comments and blanks, cut each entry at the first colon
 * (entries may carry export arguments). Returns directory paths. */
function pluginDirectories(pluginsListFile) {
  let text;
  try {
    text = fs.readFileSync(pluginsListFile, 'utf8');
  } catch {
    return [];
  }
  return text.split('\n')
    .map((l) => l.replace(/#.*$/, '').trim())
    .filter((l) => l.length > 0)
    .map((l) => l.split(':')[0].trim())
    .filter((l) => l.length > 0);
}

async function main() {
  const lockDriftOnly = process.env.INPUT_LOCK_DRIFT_ONLY === 'true';
  const workspacesFile = process.env.INPUT_WORKSPACES_FILE || 'workspaces.json';
  const mandatoryFile = process.env.INPUT_MANDATORY_FILE || 'mandatory-workspaces.json';
  const branchVersionsFile = process.env.INPUT_BRANCH_VERSIONS_FILE || 'branch-versions.json';
  const repoRoot = process.env.INPUT_REPO_ROOT || process.cwd();
  const include = (process.env.INPUT_INCLUDE_WORKSPACES || '').split(/\s+/).filter(Boolean);
  const exclude = (process.env.INPUT_EXCLUDE_WORKSPACES || '').split(/\s+/).filter(Boolean);

  let workspaces = readJson(workspacesFile) || {};

  if (lockDriftOnly) {
    const mandatory = readJson(mandatoryFile) || {};
    const branchVersions = readJson(branchVersionsFile) || {};

    const matches = (name, patterns) => patterns.some((p) => {
      try {
        return new RegExp(p).test(name);
      } catch {
        return false;
      }
    });

    let synthesized = 0;
    for (const [branch, workspacesList] of Object.entries(mandatory)) {
      for (const ws of workspacesList || []) {
        const key = `${branch}__${ws}`;
        if (Object.prototype.hasOwnProperty.call(workspaces, key)) {
          continue;
        }
        if (include.length > 0 && !matches(ws, include)) {
          continue;
        }
        if (exclude.length > 0 && matches(ws, exclude)) {
          continue;
        }
        const sourceJsonPath = path.join(repoRoot, 'workspaces', ws, 'source.json');
        const sourceJson = readJson(sourceJsonPath);
        if (!sourceJson) {
          continue;
        }
        const sourceRepo = String(sourceJson.repo || '')
          .replace(/^https:\/\/github\.com\//, '')
          .replace(/\.git$/, '');
        const sourceRef = sourceJson['repo-ref'];
        const flat = sourceJson['repo-flat'] === true || sourceJson['repo-flat'] === 'true';
        if (!sourceRepo || !sourceRef) {
          continue;
        }
        const target = branchVersions[branch] || '';

        // The overlay's own repo-backstage-version is authoritative: it is
        // what create-pr writes back and what the PR title shows. The
        // source repository's backstage.json at the pinned ref may carry a
        // stale label (observed: a release-2.1 pin cut from main lineage,
        // labeled 1.57.x while the overlay correctly tracks 1.54.x).
        let backstage = sourceJson['repo-backstage-version'] || '';
        if (!backstage) {
          const bsPath = flat ? 'backstage.json' : `workspaces/${ws}/backstage.json`;
          const bs = await fetchText(`${RAW}/${sourceRepo}/${sourceRef}/${bsPath}`);
          if (bs) {
            try {
              backstage = JSON.parse(bs).version || '';
            } catch {
              // leave empty; falls back to the target below
            }
          }
        }
        if (!backstage) {
          backstage = target;
        }

        // Plugins from the overlay's plugins-list.yaml. An empty list must
        // not be synthesized: the shared create-pr action requires at
        // least one plugin directory (an empty list crashes its plugin
        // directories query — observed live).
        const plugins = [];
        for (const dir of pluginDirectories(path.join(repoRoot, 'workspaces', ws, 'plugins-list.yaml'))) {
          const pkgPath = flat ? `${dir}/package.json` : `workspaces/${ws}/${dir}/package.json`;
          const pkgText = await fetchText(`${RAW}/${sourceRepo}/${sourceRef}/${pkgPath}`);
          if (!pkgText) {
            annotate('warning', 'lock-drift-only synthesis',
              `cannot read package.json for ${ws} plugin dir ${dir} at ${String(sourceRef).slice(0, 10)}; skipping dir`);
            continue;
          }
          let pkg;
          try {
            pkg = JSON.parse(pkgText);
          } catch {
            continue;
          }
          if (!pkg.name || !pkg.version) {
            continue;
          }
          const recordDir = flat ? dir : `workspaces/${ws}/${dir}`;
          plugins.push({
            name: pkg.name,
            directory: recordDir,
            version: pkg.version,
            gitHead: sourceRef,
            backstageVersion: backstage,
          });
        }
        if (plugins.length === 0) {
          annotate('warning', 'lock-drift-only synthesis',
            `no plugin directories resolved for ${key}; skipping synthesis (create-pr requires at least one directory)`);
          continue;
        }

        workspaces[key] = {
          workspace: ws,
          branch,
          backstageVersion: backstage,
          repo: sourceRepo,
          flat,
          matchType: 'exact',
          targetBackstageVersion: target,
          plugins,
        };
        synthesized += 1;
        process.stdout.write(`  lock-drift-only: added ${key} (no published candidates in the backstage window)\n`);
      }
    }
    process.stdout.write(`lock-drift-only: synthesized ${synthesized} workspace record(s) without published candidates\n`);
    fs.writeFileSync(workspacesFile, `${JSON.stringify(workspaces, null, 2)}\n`);
  }
}

main().catch((err) => {
  annotate('error', 'Synthesize missing workspaces', err.stack || String(err));
  process.exit(1);
});
