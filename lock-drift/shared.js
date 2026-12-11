/**
 * lock-drift/shared.js
 *
 * Shared helpers for the lock-drift action modules. Zero runtime
 * dependencies (Node >= 18).
 */

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

/** The raw.githubusercontent.com base for public content. */
export const RAW = 'https://raw.githubusercontent.com';

/** Emit a workflow command annotation. */
export function annotate(level, title, message) {
  const t = title.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  const m = message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  process.stdout.write(`::${level} title=${t}::${m}\n`);
}

/** Fetch text from a URL, returning null on any failure. */
export async function fetchText(url) {
  try {
    const res = await fetch(url);
    return res.ok ? await res.text() : null;
  } catch {
    return null;
  }
}

/** Validate a repository identifier (owner/name). */
export function safeRepoId(repo) {
  const valid = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
  return valid.test(repo) ? repo : null;
}

/** Validate a git ref (full SHA or branch name). */
export function safeGitRef(ref) {
  const valid = /^[0-9a-f]{7,40}$|^(?![-.])[a-zA-Z0-9._-]+$/;
  return valid.test(ref) ? ref : null;
}

/** Parse a JSON file, returning null on any failure. */
export function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Run a git command, returning trimmed stdout. Throws on failure.
 * NOSONAR (S4036): The PATH is the GitHub Actions runner's controlled
 * environment; the `git` binary is from the runner's pre-configured
 * tool cache, not a user-writable directory.
 */
export function git(args, cwd) { // NOSONAR (S4036)
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim(); // NOSONAR (S4036)
}
