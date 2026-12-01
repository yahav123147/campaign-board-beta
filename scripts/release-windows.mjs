#!/usr/bin/env node
import fs from 'node:fs/promises';
import os from 'node:os';
import { inflateRawSync } from 'node:zlib';
import { crc32 } from './client-zip.mjs';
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

const CHAIN = 'install/windows/predecessors.txt';
const version = tag => {
  const match = /^win-v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.exec(tag);
  requireValue(match, 'Invalid predecessor version.');
  return match.slice(1).map(BigInt);
};
function parsePredecessors(text, tag) {
  const target = version(tag), tags = new Set(), commits = new Set();
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines.map(line => {
    const m = /^(win-v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)) ([0-9a-f]{40}) ([0-9a-f]{64})$/.exec(line);
    requireValue(m && !/[^\x20-\x7e]/.test(line), 'Malformed predecessor line.');
    const older = version(m[1]);
    const difference = older.findIndex((n, i) => n !== target[i]);
    requireValue(difference >= 0 && older[difference] < target[difference], 'Predecessor must be strictly older than release tag.');
    requireValue(!tags.has(m[1]) && !commits.has(m[2]), 'Duplicate predecessor.');
    tags.add(m[1]); commits.add(m[2]);
    return { tag: m[1], X: m[2], manifestSha256: m[3] };
  });
}

// Inspect only the authenticated ZIP's manifest, without extracting paths.
function publishedManifest(zip, values) {
  requireValue(digest(zip) === values.ZIP_SHA256, 'Published predecessor ZIP sha256 mismatch.');
  const end = zip.length - 22;
  requireValue(end >= 0 && zip.readUInt32LE(end) === 0x06054b50, 'Invalid predecessor ZIP.');
  let offset = zip.readUInt32LE(end + 16), found;
  const count = zip.readUInt16LE(end + 10);
  for (let i = 0; i < count; i++) {
    requireValue(offset + 46 <= end && zip.readUInt32LE(offset) === 0x02014b50, 'Invalid predecessor ZIP directory.');
    const nameLength = zip.readUInt16LE(offset + 28), extra = zip.readUInt16LE(offset + 30), comment = zip.readUInt16LE(offset + 32);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (name === 'campaign-council/MANIFEST.sha256') {
      requireValue(!found, 'Duplicate predecessor manifest.');
      const local = zip.readUInt32LE(offset + 42), size = zip.readUInt32LE(offset + 20), length = zip.readUInt32LE(offset + 24);
      requireValue(local + 30 <= offset && zip.readUInt32LE(local) === 0x04034b50 && length <= 8 * 1024 * 1024, 'Invalid predecessor manifest.');
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      requireValue(start + size <= offset, 'Invalid predecessor manifest size.');
      const method = zip.readUInt16LE(offset + 10), bytes = zip.subarray(start, start + size);
      requireValue(method === 0 || method === 8, 'Invalid predecessor compression.');
      found = method === 0 ? bytes : inflateRawSync(bytes, { maxOutputLength: 8 * 1024 * 1024 });
      requireValue(found.length === length && crc32(found) === zip.readUInt32LE(offset + 16), 'Invalid predecessor manifest checksum.');
    }
    offset += 46 + nameLength + extra + comment;
  }
  requireValue(found && offset === end, 'Missing predecessor manifest.');
  return found;
}
async function downloadPublished(url, maximum) {
  let response;
  try { response = await fetch(url, { signal: AbortSignal.timeout(30000) }); }
  catch { return null; } // Offline checks still enforce the committed chain and ignore rules.
  requireValue(response.ok, 'Published predecessor release is unavailable.');
  const chunks = []; let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      requireValue(size <= maximum, 'Published predecessor data exceeds limit.');
      chunks.push(Buffer.from(chunk));
    }
  } catch (error) { if (error instanceof ReleaseError) throw error; return null; }
  return Buffer.concat(chunks);
}
async function verifyPredecessors({ root, git, read, temporary, X, TAG, URL, publishedPredecessor, network }) {
  let chain;
  try { chain = parsePredecessors(await read(X, CHAIN), TAG); }
  catch (error) { if (error instanceof ReleaseError && /predecessor/i.test(error.message)) throw error; fail('Missing or invalid predecessor chain.'); }
  const repository = URL.split('/').slice(3, 5).join('/');
  const refs = (await git(['for-each-ref', '--format=%(refname)'])).toString().trim().split('\n');
  const unverified = [];
  for (const item of chain) {
    let published;
    if (publishedPredecessor) published = await publishedPredecessor(item.tag, repository);
    else {
      let values;
      for (const ref of [`refs/heads/release/${item.tag}`, `refs/remotes/origin/release/${item.tag}`, `refs/tags/${item.tag}`]) {
        if (!refs.includes(ref)) continue;
        const candidate = parseReleaseGuide(await read(ref, GUIDE));
        requireValue(candidate.TAG === item.tag && candidate.X === item.X && candidate.URL === `https://github.com/${repository}/releases/download/${item.tag}/board.zip`, 'Published predecessor commit mismatch.');
        requireValue(!values || values.ZIP_SHA256 === candidate.ZIP_SHA256, 'Published predecessor refs disagree.');
        values = candidate;
      }
      if (network) {
        // Both protected branch and immutable tag must agree when accessible.
        for (const ref of [`heads/release/${item.tag}`, `tags/${item.tag}`]) {
          const guide = await downloadPublished(`https://raw.githubusercontent.com/${repository}/refs/${ref}/${GUIDE}`, 2 * 1024 * 1024);
          requireValue(guide, 'Cannot verify published predecessor release refs. Use --offline explicitly for an offline check.');
          const candidate = parseReleaseGuide(guide.toString('utf8'));
          requireValue(candidate.TAG === item.tag && candidate.X === item.X && candidate.URL === `https://github.com/${repository}/releases/download/${item.tag}/board.zip`, 'Published predecessor commit mismatch.');
          requireValue(!values || values.ZIP_SHA256 === candidate.ZIP_SHA256, 'Published predecessor refs disagree.');
          values = candidate;
        }
      }
      if (values) {
        let zip;
        try { zip = await fs.readFile(path.join(root, 'dist/release', item.tag, 'board.zip')); }
        catch (error) { if (error.code !== 'ENOENT') fail('Cannot read predecessor ZIP.'); }
        if (!zip && network) zip = await downloadPublished(values.URL, 512 * 1024 * 1024);
        if (zip) published = { X: values.X, manifest: publishedManifest(zip, values) };
      }
    }
    if (!published) { unverified.push(item.tag); continue; }
    requireValue(published.X === item.X, 'Published predecessor commit mismatch.');
    requireValue(digest(published.manifest) === item.manifestSha256 && published.manifest.toString('ascii').split('\n')[0] === `# commit ${item.X}`, 'Published predecessor manifest mismatch.');
  }
  // Evaluate only newX's ignore files, with no working tree/global exclude rules.
  const work = path.join(temporary, 'ignore-check'), templates = path.join(temporary, 'empty-templates');
  await fs.mkdir(work); await fs.mkdir(templates);
  const isolated = [`--git-dir=${work}/.git`, `--work-tree=${work}`, '-c', 'core.excludesFile=/dev/null'];
  await git([...isolated, 'init', '-q', `--template=${templates}`]);
  const records = (await git(['ls-tree', '-r', '-z', X])).toString().split('\0').filter(Boolean);
  for (const record of records) {
    const name = record.slice(record.indexOf('\t') + 1);
    if (path.posix.basename(name) !== '.gitignore') continue;
    requireValue(/^100644 blob /.test(record) || /^100755 blob /.test(record), 'Invalid ignore file mode.');
    requireValue(!name.split('/').some(p => p === '..' || p === '.git') && !path.isAbsolute(name), 'Invalid ignore file path.');
    await fs.mkdir(path.dirname(path.join(work, name)), { recursive: true });
    await fs.writeFile(path.join(work, name), await git(['show', `${X}:${name}`]));
  }
  const paths = ['node_modules/', 'node_modules/.board-update-probe', '.next/', '.next/.board-update-probe', '.env.local', 'runs/', 'runs/.board-update-probe'];
  let ignored;
  try { ignored = await git([...isolated, 'check-ignore', '--no-index', '-z', '--stdin'], paths.join('\0') + '\0'); }
  catch { fail('New release ignore rules do not preserve the standard update carry set.'); }
  requireValue(ignored.toString() === paths.join('\0') + '\0', 'New release ignore rules do not preserve the standard update carry set.');
  return unverified;
}

/** API checks use local published data by default; CLI checks also use the network.
 * @param {{ root?: string, revision?: string, zip?: string, network?: boolean, publishedPredecessor?: Function }} options */
export async function check({ root = process.cwd(), revision = 'HEAD', zip, publishedPredecessor, network = false } = {}) {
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
    const unverified = await verifyPredecessors({ root, git, read, temporary, ...values, publishedPredecessor, network });
    requireValue(!network || unverified.length === 0, 'Cannot verify published predecessors: ' + unverified.join(',') + '. Use --offline explicitly for an offline check.');
    return { RELEASE_CHECK: 'ok', X, Y, TAG, ZIP_SHA256, ...(unverified.length ? { PREDECESSORS_UNVERIFIED: unverified.join(',') } : {}) };
  });
}

export async function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
  let result;
  const usage = () => { process.stderr.write('Usage: release-windows.mjs prepare --repo owner/repo --tag win-vN.N.N | check [Y] [--zip file] [--offline]\n'); return 2; };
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
        if (args[i] === '--offline' && options.network === undefined) options.network = false;
        else if (args[i] === '--zip' && !options.zip && args[i + 1]) options.zip = args[++i];
        else if (!args[i].startsWith('-') && !options.revision) options.revision = args[i];
        else return usage();
      }
      result = await check({ network: true, ...options });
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
