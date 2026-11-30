import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveGitExecutable, ReleaseGitError } from '../../scripts/release-git.mjs';
import { buildReleaseZip } from '../../scripts/package-client.mjs';
import { cleanup, git, snapshot } from './release-fixture';

type ResolverFiles = NonNullable<Parameters<typeof resolveGitExecutable>[1]>;
const missing = () => Object.assign(new Error('private filesystem detail'), { code: 'ENOENT' });
function filesystem(root = 'C:\\repo') {
  const realpath = vi.fn((file: unknown) => String(file));
  const lstat = vi.fn((file: unknown) => {
    if (String(file) === path.win32.join(root, '.git')) return { isFile: () => false, isDirectory: () => true } as Stats;
    throw missing();
  });
  const stat = vi.fn(() => ({ isFile: () => true }) as Stats);
  return { realpath, lstat, stat };
}
function resolve(searchPath: string, files = filesystem(), root = 'C:\\repo') {
  return resolveGitExecutable({ root, platform: 'win32', env: { NODE_ENV: 'test', PATH: searchPath } }, files as ResolverFiles);
}

afterEach(cleanup);

describe('release Git executable resolution', () => {
  it('skips relative entries and repository paths case-insensitively, preserving PATH order', () => {
    const files = filesystem();
    files.realpath.mockImplementation(file => {
      if (String(file).includes('missing')) throw missing();
      return String(file);
    });
    expect(resolve(';.;relative;C:relative;\\rooted;C:\\repo;C:\\REPO\\bin;C:\\missing;C:\\repo-other;D:\\Git', files))
      .toBe('C:\\repo-other\\git.exe');
    expect(files.realpath.mock.calls.map(([file]) => file)).toEqual([
      'C:\\repo', 'C:\\repo\\git.exe', 'C:\\REPO\\bin\\git.exe', 'C:\\missing\\git.exe', 'C:\\repo-other\\git.exe',
    ]);
  });

  it.each(['\\\\?\\C:\\repo', '\\\\.\\C:\\repo', '//?/C:/repo', '//./C:/repo'])(
    'never probes device namespace %s', alias => {
      const files = filesystem();
      expect(resolve(alias + ';D:\\Git', files)).toBe('D:\\Git\\git.exe');
      expect(files.realpath.mock.calls.map(([file]) => file)).toEqual(['C:\\repo', 'D:\\Git\\git.exe']);
    });

  it('skips UNC entries and UNC canonical results, and honors Windows Path casing and one pair of quotes', () => {
    const files = filesystem();
    files.realpath.mockImplementation(file => String(file) === 'D:\\mapped\\git.exe' ? '\\\\localhost\\C$\\repo\\bin\\git.exe' : String(file));
    expect(resolveGitExecutable({ root: 'C:\\repo', platform: 'win32', env: { NODE_ENV: 'test',
      Path: '\\\\server\\tools;\\\\localhost\\C$\\repo\\bin;D:\\mapped;"D:\\Program Files\\Git\\cmd"' } }, files as ResolverFiles))
      .toBe('D:\\Program Files\\Git\\cmd\\git.exe');
  });

  it.each([
    ['a UNC checkout root', '\\\\localhost\\C$\\repo', (file: string) => file],
    ['a mapped drive whose canonical root is UNC', 'Z:\\repo', (file: string) => file === 'Z:\\repo' ? '\\\\localhost\\C$\\repo' : file],
  ])('refuses %s before probing PATH', (_name, root, canonical) => {
    const files = filesystem(root);
    files.realpath.mockImplementation(file => canonical(String(file)));
    expect(() => resolve('C:\\repo\\bin;D:\\Git', files, root)).toThrow('Network checkouts are not supported on Windows.');
    expect(files.realpath.mock.calls.map(([file]) => file)).toEqual([root]);
  });

  it('skips a candidate that is not a regular file', () => {
    const files = filesystem();
    files.stat.mockImplementation(((file: unknown) => ({ isFile: () => String(file) !== 'D:\\folder\\git.exe' }) as Stats) as never);
    expect(resolve('D:\\folder;D:\\Git', files)).toBe('D:\\Git\\git.exe');
  });

  it('rejects junction and symlink candidates canonicalized into the canonical repository', () => {
    const files = filesystem();
    const canonical: Record<string, string> = {
      'C:\\repo': 'E:\\checkout',
      'D:\\junction\\git.exe': 'e:\\CHECKOUT\\bin\\git.exe',
      'D:\\symlink\\git.exe': 'E:\\checkout',
      'D:\\safe\\git.exe': 'F:\\Git\\cmd\\git.exe',
    };
    files.realpath.mockImplementation(file => canonical[String(file)] ?? String(file));
    expect(resolve('D:\\junction;D:\\symlink;D:\\safe', files)).toBe('F:\\Git\\cmd\\git.exe');
  });

  it('walks up from a subfolder before excluding the whole checkout', () => {
    const files = filesystem();
    expect(resolve('C:\\repo\\bin;D:\\Git', files, 'C:\\repo\\nested')).toBe('D:\\Git\\git.exe');
    expect(files.lstat.mock.calls.map(([file]) => file)).toEqual(['C:\\repo\\nested\\.git', 'C:\\repo\\.git']);
  });

  it.each([
    ['a .git file (linked worktree, separate Git directory, submodule)', { isFile: (): boolean => true, isDirectory: (): boolean => false }],
    ['a junctioned or symlinked .git', { isFile: (): boolean => false, isDirectory: (): boolean => false, isSymbolicLink: (): boolean => true }],
  ])('refuses %s on Windows before probing PATH', (_name, marker) => {
    const files = filesystem();
    files.lstat.mockReturnValue(marker as unknown as Stats);
    expect(() => resolve('D:\\safe', files)).toThrow('.git must be a real directory on Windows');
    expect(files.realpath).not.toHaveBeenCalled();
  });

  it.each(['', '.;relative;C:relative;\\rooted', 'C:\\repo;C:\\repo\\bin', 'D:\\missing'])(
    'throws a named error when no candidate is safe: %s', searchPath => {
      const files = filesystem();
      files.realpath.mockImplementation(file => {
        if (String(file).includes('missing')) throw missing();
        return String(file);
      });
      expect(() => resolve(searchPath, files)).toThrow(ReleaseGitError);
      expect(() => resolve(searchPath, files)).toThrow('No safe Git executable found on PATH.');
    });

  it('fails closed with a named error when the repository cannot be canonicalized', () => {
    const files = filesystem();
    files.realpath.mockImplementation(() => { throw missing(); });
    expect(() => resolve('D:\\Git', files)).toThrow('Cannot resolve Git repository directories.');
  });

  it.each(['EACCES', 'EIO'])('wraps %s from the .git walk in a named error', code => {
    const files = filesystem();
    files.lstat.mockImplementation(() => { throw Object.assign(new Error('private detail'), { code }); });
    expect(() => resolve('D:\\Git', files)).toThrow(ReleaseGitError);
    expect(() => resolve('D:\\Git', files)).toThrow('Cannot inspect Git repository marker.');
    expect(files.realpath).not.toHaveBeenCalled();
  });

  it.each(['darwin', 'linux'] as const)('keeps %s behavior without filesystem probes', platform => {
    const files = filesystem();
    expect(resolveGitExecutable({ root: '/repo', platform, env: { NODE_ENV: 'test' } }, files as ResolverFiles)).toBe('/usr/bin/git');
    for (const probe of Object.values(files)) expect(probe).not.toHaveBeenCalled();
  });
});

it.skipIf(process.platform === 'win32')('buildReleaseZip launches every Git command with the executable resolved once for simulated win32', async () => {
  const { root, X } = await snapshot();
  const expected = path.join(root, 'expected.zip');
  await buildReleaseZip({ root, commit: X, destination: expected });
  const files = filesystem(path.win32.resolve(root));
  files.realpath.mockImplementation(file => String(file).endsWith('git.exe') ? 'D:\\CanonicalGit\\git.exe' : 'C:\\repo');
  const resolveGit = vi.fn((options: { root: string; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv }) => resolveGitExecutable(options, files as ResolverFiles));
  const launches: { executable: string; args: readonly string[] }[] = [];
  // Run the real Git on the host after recording the Windows launch target.
  const hostExecute = promisify(execFile);
  const execute = ((executable: string, args: string[], options: object) => {
    launches.push({ executable, args });
    return hostExecute('/usr/bin/git', args, options);
  }) as typeof hostExecute;
  const spawnGit: typeof spawn = ((executable: string, args: string[], options: object) => {
    launches.push({ executable, args });
    return spawn('/usr/bin/git', args, options);
  }) as typeof spawn;
  const env = { NODE_ENV: 'test' as const, PATH: '.;D:\\Git' };
  const result = await buildReleaseZip({ root, commit: X, destination: path.join(root, 'simulated.zip') }, {
    platform: 'win32', env, resolveGit, execFileAsync: execute, spawn: spawnGit,
  });
  expect(resolveGit).toHaveBeenCalledExactlyOnceWith({ root, platform: 'win32', env });
  expect(launches.length).toBeGreaterThan(5);
  expect(new Set(launches.map(call => call.executable))).toEqual(new Set(['D:\\CanonicalGit\\git.exe']));
  for (const command of ['config', 'rev-parse', 'ls-tree', 'check-attr', 'cat-file']) {
    expect(launches.some(call => call.args.includes(command))).toBe(true);
  }
  expect(await fs.readFile(result.zip)).toEqual(await fs.readFile(expected));
}, 120_000);
