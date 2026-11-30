#!/usr/bin/env node
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { buildReleaseZip, packagerGitEnvironment } from './package-client.mjs';
import { assertReleaseGitRepository, ReleaseGitError, resolveGitExecutable } from './release-git.mjs';

const execute = promisify(execFile);
const GUIDE = 'INSTALL-WITH-CLAUDE-WINDOWS.md';
const BOOTSTRAP = 'install/windows/bootstrap.ps1';
const pins = [
  ['BoardZipUrl', 'RELEASE_ZIP_URL', '__BOARD_ZIP_URL__', 'URL'],
  ['BoardZipSha256', 'RELEASE_ZIP_SHA256', '__BOARD_ZIP_SHA256__', 'ZIP_SHA256'],
  ['BoardCommit', 'RELEASE_COMMIT', '__BOARD_COMMIT__', 'X'],
];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fullMatch = (regex, value) => typeof value === 'string' && regex.test(value) && !/[\r\n]/.test(value);
class ReleaseError extends Error {}
const fail = reason => { throw new ReleaseError(reason); };
const requireValue = (condition, reason) => { if (!condition) fail(reason); };

export function validateReleaseUrl(url) {
  requireValue(fullMatch(/^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}\/releases\/download\/win-v[0-9]+\.[0-9]+\.[0-9]+\/board\.zip$/, url)
    && !/\/\.\.?(\/|$)/.test(url), 'Invalid release URL.');
  return url.split('/')[7];
}
function block(guide) {
  requireValue(!guide.includes('\r'), 'Invalid bootstrap block: CR bytes are forbidden.');
  const openings = [...guide.matchAll(/^[ \t]*(?:>[ \t]*)*(?:`{3,}|~{3,})[ \t]*(?:powershell|pwsh|ps1)\b[^\n]*$/gmi)];
  requireValue(openings.length === 1 && openings[0][0] === '```powershell bootstrap', 'Invalid bootstrap block.');
  const blocks = [...guide.matchAll(/^```powershell bootstrap\n([\s\S]*?)^```[ \t]*$/gm)];
  requireValue(blocks.length === 1, 'Invalid bootstrap block.');
  return blocks[0][1];
}
export function parseReleaseGuide(guide) {
  const embedded = block(guide);
  const result = { URL: '', ZIP_SHA256: '', X: '', TAG: '' };
  for (const [variable, , , key] of pins) {
    const lines = embedded.split('\n').filter(line => new RegExp(`^\\s*\\$${variable}\\s*=`).test(line));
    requireValue(lines.length === 1, 'Invalid release header.');
    const match = lines[0].match(new RegExp(`^\\$${variable} = '([^'\\r\\n]+)'$`));
    requireValue(match, 'Invalid release header.');
    result[key] = match[1];
  }
  result.TAG = validateReleaseUrl(result.URL);
  requireValue(fullMatch(/^[0-9a-f]{64}$/, result.ZIP_SHA256), 'Invalid release sha256.');
  requireValue(fullMatch(/^[0-9a-f]{40}$/, result.X), 'Invalid release commit.');
  return result;
}
function fillGuide(guide, values) {
  for (const [, placeholder, , key] of pins) {
    requireValue(guide.split(placeholder).length === 2, 'already filled or not a release guide');
    guide = guide.replace(placeholder, values[key]);
  }
  return guide;
}
function verifyBootstrap(guide, bootstrap, values) {
  for (const [, , placeholder, key] of pins) {
    requireValue(bootstrap.split(placeholder).length === 2, 'Invalid bootstrap placeholders.');
    bootstrap = bootstrap.replace(placeholder, values[key]);
  }
  requireValue(block(guide) === bootstrap, 'Embedded bootstrap mismatch.');
}

async function context(root, action) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'board-release-check-'));
  try {
    const env = { ...packagerGitEnvironment(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
      GIT_NO_LAZY_FETCH: '1', GIT_GRAFT_FILE: '/dev/null' };
    delete env.DEVELOPER_DIR;
    delete env.TOOLCHAINS;
    const args = ['--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
      '-c', `core.hooksPath=${temporary}`,
      '-c', 'commit.gpgsign=false', '-c', 'log.showSignature=false', '-c', 'core.quotePath=true', '-c', 'core.attributesFile=/dev/null'];
    const gitExecutable = resolveGitExecutable({ root });
    const run = (command, input, extraEnv = {}) => {
      // Config inspection must not see our own hook override as a repository hook.
      const hookArgs = command[0] === 'config' ? [] : ['-c', 'hook.reference-transaction.enabled=false'];
      const child = execute(gitExecutable, [...args, ...hookArgs, ...command], {
        cwd: root, env: { ...env, ...extraEnv }, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024,
      });
      child.child.stdin.end(input);
      return child;
    };
    const preflight = async () => {
      try { await assertReleaseGitRepository(root, run); }
      catch (error) { fail(error instanceof ReleaseGitError ? error.message : 'Git operation failed.'); }
    };
    await preflight();
    const git = async (command, input, extraEnv = {}) => {
      if (['update-ref', 'hash-object', 'mktree', 'commit-tree'].includes(command[0])) await preflight();
      try { return (await run(command, input, extraEnv)).stdout; }
      catch { fail('Git operation failed.'); }
    };
    const read = async (commit, file) => {
      try {
        const bytes = await git(['show', `${commit}:${file}`]);
        return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch { fail(file === GUIDE ? 'Windows release guide is missing or invalid.' : 'Release bootstrap is missing or invalid.'); }
    };
    root = (await git(['rev-parse', '--show-toplevel'])).toString().replace(/\n$/, '');
    requireValue(path.isAbsolute(root), 'Invalid Git repository root.');
    return await action({ root, git, read, temporary });
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}
async function build(root, X, destination) {
  try { return await buildReleaseZip({ root, commit: X, destination }); }
  catch (error) {
    fail(['Release ZIP privacy validation failed.', 'Non-empty Git info/attributes.'].includes(error.message) ? error.message : 'Release ZIP source validation failed.');
  }
}
async function realDirectory(directory) {
  try {
    const stat = await fs.lstat(directory);
    requireValue(stat.isDirectory() && !stat.isSymbolicLink(), 'dist must be a real directory.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await fs.mkdir(directory, { mode: 0o700 });
  }
}
async function existingOutput(file, bytes) {
  try {
    const stat = await fs.lstat(file);
    requireValue(stat.isFile() && !stat.isSymbolicLink(), 'Refusing non-regular release output.');
    requireValue((await fs.readFile(file)).equals(bytes), 'Refusing existing different release output.');
    return true;
  } catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
}
async function publish(file, bytes) {
  const staging = path.join(path.dirname(file), `.release-${randomUUID()}`);
  try {
    await fs.writeFile(staging, bytes, { flag: 'wx', mode: 0o600 });
    // A hard link publishes complete bytes atomically without overwriting a race winner.
    try { await fs.link(staging, file); }
    catch (error) { if (error.code !== 'EEXIST') throw error; await existingOutput(file, bytes); }
  } finally { await fs.rm(staging, { force: true }); }
}

/** @param {{ root?: string, repo?: string, tag?: string }} options */
export async function prepare({ root = process.cwd(), repo, tag } = {}) {
  requireValue(fullMatch(/^win-v[0-9]+\.[0-9]+\.[0-9]+$/, tag), 'Invalid release tag.');
  requireValue(fullMatch(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/, repo) && !['.', '..'].includes(repo.split('/')[1]), 'Invalid release repository.');
  const URL = `https://github.com/${repo}/releases/download/${tag}/board.zip`;
  validateReleaseUrl(URL);
  root = path.resolve(root);
  return context(root, async ({ root, git, read, temporary }) => {
    const X = (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).toString().trim();
    requireValue(fullMatch(/^[0-9a-f]{40}$/, X), 'Invalid release commit.');
    const REF = `release/${tag}`;
    const ref = `refs/heads/${REF}`;
    const refs = (await git(['for-each-ref', '--format=%(refname)', ref])).toString().trim().split('\n');
    requireValue(!refs.includes(ref), 'Release ref already exists.');
    const original = await read(X, GUIDE);
    const rootRecords = (await git(['ls-tree', '--full-tree', '-z', X])).toString().split('\0').filter(Boolean);
    const guideIndex = rootRecords.findIndex(record => record.split('\t')[1] === GUIDE);
    requireValue(guideIndex >= 0 && /^100644 blob [0-9a-f]{40}\t/.test(rootRecords[guideIndex]), 'Release guide must have mode 100644.');
    const bootstrap = await read(X, BOOTSTRAP);
    const preview = { X, URL, ZIP_SHA256: '0'.repeat(64) };
    verifyBootstrap(fillGuide(original, preview), bootstrap, preview);
    let directory = root;
    for (const part of ['dist', 'release', tag]) { directory = path.join(directory, part); await realDirectory(directory); }
    const ZIP = path.join(directory, 'board.zip');
    requireValue(!/[\r\n]/.test(ZIP), 'Invalid release output path.');
    const built = await build(root, X, path.join(temporary, 'board.zip'));
    const ZIP_SHA256 = built.sha256;
    const values = { X, URL, ZIP_SHA256 };
    const filled = fillGuide(original, values);
    verifyBootstrap(filled, bootstrap, values);
    const outputs = [[ZIP, await fs.readFile(built.zip)], [ZIP + '.sha256', Buffer.from(`${ZIP_SHA256}  board.zip\n`)]];
    // Validate both destinations before publishing either one.
    for (const [file, bytes] of outputs) await existingOutput(file, bytes);
    for (const [file, bytes] of outputs) await publish(file, bytes);
    const blob = (await git(['hash-object', '-w', '--stdin'], filled)).toString().trim();
    rootRecords[guideIndex] = `100644 blob ${blob}\t${GUIDE}`;
    const tree = (await git(['mktree', '-z'], rootRecords.join('\0') + '\0')).toString().trim();
    const date = new Date().toISOString();
    const identity = { GIT_AUTHOR_NAME: 'campaign-board', GIT_AUTHOR_EMAIL: 'campaign-board@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'campaign-board', GIT_COMMITTER_EMAIL: 'campaign-board@users.noreply.github.com',
      GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
    const Y = (await git(['commit-tree', tree, '-p', X, '-m', `release ${tag}: board.zip ${ZIP_SHA256} from ${X}`], undefined, identity)).toString().trim();
    // Compare-and-swap creation never changes an existing ref, HEAD or the index.
    try { await git(['update-ref', ref, Y, '0'.repeat(40)]); }
    catch { fail('Release ref creation failed or ref already exists.'); }
    return { X, Y, TAG: tag, URL, ZIP, ZIP_SHA256, REF };
  });
}

/** @param {{ root?: string, revision?: string, zip?: string }} options */
export async function check({ root = process.cwd(), revision = 'HEAD', zip } = {}) {
  root = path.resolve(root);
  return context(root, async ({ root, git, read, temporary }) => {
    const Y = (await git(['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`])).toString().trim();
    const guide = await read(Y, GUIDE);
    const values = parseReleaseGuide(guide);
    const { X, TAG, ZIP_SHA256 } = values;
    const headers = (await git(['cat-file', 'commit', Y])).toString().split('\n\n', 1)[0].split('\n');
    requireValue(/^tree [0-9a-f]{40}$/.test(headers[0]) && headers[1] === `parent ${X}`
      && headers.length > 2 && !headers.slice(2).some(line => line.startsWith('parent ')), 'Release parent must be exactly X.');
    requireValue((await git(['rev-list', '--parents', '-n', '1', Y])).toString() === `${Y} ${X}\n`, 'Release parent must be exactly X.');
    const changed = (await git(['diff-tree', '-r', '-t', '--no-renames', '--ignore-submodules=none', '--no-commit-id', '--raw', '-z', X, Y])).toString();
    requireValue(/^:100644 100644 [0-9a-f]{40} [0-9a-f]{40} M\0INSTALL-WITH-CLAUDE-WINDOWS\.md\0$/.test(changed),
      'Release changed files must contain only the guide with mode 100644.');
    // Latin-1 preserves every filename byte for an exact root-record comparison.
    const rootRecords = async commit => (await git(['ls-tree', '--full-tree', '-z', commit])).toString('latin1').split('\0');
    const before = await rootRecords(X);
    const after = await rootRecords(Y);
    const isGuide = record => /^100644 blob [0-9a-f]{40}\tINSTALL-WITH-CLAUDE-WINDOWS\.md$/.test(record);
    const guides = after.filter(isGuide);
    requireValue(before.filter(isGuide).length === 1 && guides.length === 1
      && before.map(record => isGuide(record) ? guides[0] : record).join('\0') === after.join('\0'),
    'Release root tree must change only the guide.');
    const original = await read(X, GUIDE);
    const bootstrap = await read(X, BOOTSTRAP);
    verifyBootstrap(original, bootstrap, Object.fromEntries(pins.map(([, placeholder, , key]) => [key, placeholder])));
    requireValue(fillGuide(original, values) === guide, 'Release guide changed beyond the header.');
    verifyBootstrap(guide, bootstrap, values);
    const built = await build(root, X, path.join(temporary, 'board.zip'));
    requireValue(built.sha256 === ZIP_SHA256, 'Release ZIP sha256 mismatch.');
    if (zip) {
      let bytes;
      try { bytes = await fs.readFile(zip); } catch { fail('Cannot read supplied ZIP.'); }
      requireValue(digest(bytes) === ZIP_SHA256, 'Supplied ZIP sha256 mismatch.');
    }
    return { RELEASE_CHECK: 'ok', X, Y, TAG, ZIP_SHA256 };
  });
}

export async function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
  let result;
  const usage = () => { process.stderr.write('Usage: release-windows.mjs prepare --repo owner/repo --tag win-vN.N.N | check [Y] [--zip file]\n'); return 2; };
  try {
    if (command === 'prepare') {
      const options = {};
      for (let i = 0; i < args.length; i += 2) {
        const key = args[i] === '--repo' ? 'repo' : args[i] === '--tag' ? 'tag' : null;
        if (!key || !args[i + 1] || options[key]) return usage();
        options[key] = args[i + 1];
      }
      if (!options.repo || !options.tag) return usage();
      result = await prepare(options);
    } else if (command === 'check') {
      const options = {};
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '--zip' && !options.zip && args[i + 1]) options.zip = args[++i];
        else if (!args[i].startsWith('-') && !options.revision) options.revision = args[i];
        else return usage();
      }
      result = await check(options);
    } else return usage();
    process.stdout.write(Object.entries(result).map(([key, value]) => `${key}=${value}\n`).join(''));
    return 0;
  } catch (error) {
    // Never echo Git stderr, caller arguments, source bytes or arbitrary exception text.
    process.stderr.write((error instanceof ReleaseError || error instanceof ReleaseGitError ? error.message : 'Release operation failed.') + '\n');
    return 1;
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
