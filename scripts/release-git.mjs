import fs from 'node:fs/promises';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

export class ReleaseGitError extends Error {
  name = 'ReleaseGitError';
}

export function resolveGitExecutable({ platform = process.platform, env = process.env, root }, {
  realpath = realpathSync.native, lstat = lstatSync, stat = statSync,
} = {}) {
  if (platform !== 'win32') return '/usr/bin/git';
  const windows = path.win32;
  const excluded = [];
  try {
    // Find the whole checkout before launching Git, including from a subfolder.
    let directory = windows.resolve(root);
    for (;;) {
      const marker = windows.join(directory, '.git');
      let markerStat;
      try { markerStat = lstat(marker); }
      catch (error) {
        if (error.code !== 'ENOENT') throw new ReleaseGitError('Cannot inspect Git repository marker.');
      }
      if (markerStat) {
        // On Windows the release tool runs only in an ordinary checkout: a .git
        // file (linked worktree, separate Git directory, submodule) is refused,
        // because its main checkout cannot be established safely before Git runs.
        if (!markerStat.isDirectory()) throw new ReleaseGitError('.git must be a real directory on Windows (linked worktrees, separate Git directories, submodules and linked .git folders are not supported).');
        excluded.push(realpath(directory));
        break;
      }
      const parent = windows.dirname(directory);
      if (parent === directory) {
        excluded.push(realpath(windows.resolve(root)));
        break;
      }
      directory = parent;
    }
  } catch (error) {
    if (error instanceof ReleaseGitError) throw error;
    throw new ReleaseGitError('Cannot resolve Git repository directories.');
  }
  // A checkout reached through a network spelling (UNC, or a drive mapped to a
  // share) keeps a UNC canonical path, so its local spelling could not be
  // excluded: refuse such checkouts on Windows before probing PATH.
  if (excluded.length === 0 || excluded.some(directory => !/^[A-Za-z]:[\\/]/.test(directory))) {
    throw new ReleaseGitError('Network checkouts are not supported on Windows.');
  }
  const searchPath = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  for (const raw of searchPath.split(';')) {
    const entry = /^"[^"]*"$/.test(raw) ? raw.slice(1, -1) : raw;
    // Only drive-rooted entries: device namespaces, network (UNC) paths and
    // drive-relative or current-drive paths are skipped, because a network
    // spelling can name the checkout without sharing its canonical path.
    if (!/^[A-Za-z]:[\\/]/.test(entry)) continue;
    let candidate;
    try {
      candidate = realpath(windows.join(entry, 'git.exe'));
      if (/^[\\/]{2}/.test(candidate) || !stat(candidate).isFile()) continue;
    } catch { continue; }
    const inside = excluded.some(directory => {
      const relative = windows.relative(directory.toLowerCase(), candidate.toLowerCase());
      return !relative || (relative !== '..' && !relative.startsWith('..\\') && !windows.isAbsolute(relative));
    });
    if (!inside) return candidate;
  }
  throw new ReleaseGitError('No safe Git executable found on PATH.');
}

// The caller supplies its isolated Git runner, including the same environment
// and command-line overrides used for subsequent object reads and writes.
export async function assertReleaseGitRepository(root, run) {
  const config = async (...args) => {
    try { return (await run(['config', ...args])).stdout.toString(); }
    catch (error) { if (error.code === 1) return ''; throw error; }
  };
  if (await config('--name-only', '--get-regexp', '^hook\\.')) {
    throw new ReleaseGitError('Repository config defines Git hooks.');
  }
  if (await config('--name-only', '--get-regexp', '^extensions\\.partialclone$')
    || await config('--name-only', '--get-regexp', '^remote\\..*\\.partialclonefilter$')
    || / true$/m.test(await config('--type=bool', '--get-regexp', '^remote\\..*\\.promisor$'))) {
    throw new ReleaseGitError('Partial clone or promisor repositories are not supported.');
  }
  // --git-path info/grafts follows GIT_GRAFT_FILE, so inspect the real common
  // directory explicitly while keeping graft interpretation disabled.
  const gitDirectory = (await run(['rev-parse', '--git-common-dir'])).stdout.toString().trim();
  try {
    if ((await fs.lstat(path.resolve(root, gitDirectory, 'info/grafts'))).size !== 0) {
      throw new ReleaseGitError('Non-empty Git info/grafts.');
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
