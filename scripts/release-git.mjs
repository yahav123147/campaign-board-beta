import fs from 'node:fs/promises';
import path from 'node:path';

export class ReleaseGitError extends Error {}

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
