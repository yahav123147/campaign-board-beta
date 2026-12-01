import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepare, check, parseReleaseGuide } from '../../scripts/release-windows.mjs';
import { buildReleaseZip } from '../../scripts/package-client.mjs';
import { cleanup, temporaryRoots, supportsConfigHooks, git, GUIDE, snapshot, write, promisorSentinel, signatureSentinel, misplacedParent, hiddenTreeChange } from './release-fixture';
const exec = promisify(execFile);
const options = { repo: 'example/client', tag: 'win-v1.2.3' };
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
let privateTmp: string;
beforeEach(async () => {
  privateTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'board-release-private-'));
  vi.stubEnv('TMPDIR', privateTmp);
  vi.stubEnv('TMP', privateTmp);
  vi.stubEnv('TEMP', privateTmp);
});
afterEach(async () => {
  try { await cleanup(); }
  finally {
    try { await fs.rm(privateTmp, { recursive: true, force: true }); }
    finally { vi.unstubAllEnvs(); }
  }
});
const temporaryFolders = async () => (await fs.readdir(privateTmp)).filter(s => /^board-release-(check|zip)-/.test(s)).sort();
const committedGuide = async (root: string, revision: string) => (await git(root, 'show', `${revision}:${GUIDE}`)) + '\n';

function zipFiles(bytes: Buffer) {
  const files = new Map<string, { bytes: Buffer; mode: number }>();
  let offset = 0;
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    const size = bytes.readUInt32LE(offset + 18), length = bytes.readUInt16LE(offset + 26);
    const name = bytes.subarray(offset + 30, offset + 30 + length).toString();
    const start = offset + 30 + length + bytes.readUInt16LE(offset + 28);
    files.set(name.replace('campaign-council/', ''), { bytes: bytes.subarray(start, start + size), mode: 0 });
    offset = start + size;
  }
  while (bytes.readUInt32LE(offset) === 0x02014b50) {
    const length = bytes.readUInt16LE(offset + 28);
    const name = bytes.subarray(offset + 46, offset + 46 + length).toString().replace('campaign-council/', '');
    files.get(name)!.mode = bytes.readUInt32LE(offset + 38) >>> 16;
    offset += 46 + length + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
  }
  return files;
}

describe('Windows release', () => {
  it.for(['prepare', 'buildReleaseZip'])('%s preserves a checkout name ending in a space', { timeout: 30000 }, async (operation, context) => {
    const { root: sibling, X } = await snapshot();
    const root = sibling + ' ';
    try { await fs.mkdir(root); }
    catch (error) {
      if (['EINVAL', 'ENOTSUP', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) context.skip();
      throw error;
    }
    temporaryRoots.push(root);
    if ((await fs.stat(root)).ino === (await fs.stat(sibling)).ino) context.skip();
    await fs.cp(sibling, root, { recursive: true });
    // The sibling has the same objects but must never supply attributes or outputs.
    await write(sibling, '.git/info/attributes', '* export-ignore\n');
    const canonical = await fs.realpath(root);
    expect(canonical.endsWith(' ')).toBe(true);
    if (operation === 'prepare') {
      const result = await prepare({ root, ...options });
      expect(result.X).toBe(X);
      expect(result.ZIP).toBe(path.join(canonical, 'dist/release', options.tag, 'board.zip'));
      expect(await git(root, 'rev-parse', result.REF)).toBe(result.Y);
      expect(await git(sibling, 'for-each-ref', 'refs/heads/release/')).toBe('');
      expect(await check({ root, revision: result.Y })).toMatchObject({ RELEASE_CHECK: 'ok' });
    } else {
      const destination = path.join(root, 'direct.zip');
      await buildReleaseZip({ root, commit: X, destination });
      expect(zipFiles(await fs.readFile(destination)).get('README.md')!.bytes)
        .toEqual(await fs.readFile(path.join(root, 'README.md')));
    }
    await expect(fs.access(path.join(sibling, 'dist'))).rejects.toThrow();
  });

  it('prepares a guide-only child and checks a deterministic public snapshot ZIP', async () => {
    const { root, X } = await snapshot();
    const before = await temporaryFolders();
    const original = await fs.readFile(path.join(root, GUIDE));
    const index = await fs.readFile(path.join(root, '.git/index'));
    const result = await prepare({ root, ...options });
    expect(await temporaryFolders()).toEqual(before);
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(X);
    expect(await fs.readFile(path.join(root, GUIDE))).toEqual(original);
    expect(await fs.readFile(path.join(root, '.git/index'))).toEqual(index);
    expect(result.REF).toBe(`release/${options.tag}`);
    expect(await git(root, 'rev-parse', `refs/heads/${result.REF}`)).toBe(result.Y);
    expect(result.X).toBe(X);
    expect(await git(root, 'show', '-s', '--format=%P', result.Y)).toBe(X);
    expect(await git(root, 'diff', '--name-only', X, result.Y)).toBe(GUIDE);
    expect(await git(root, 'show', '-s', '--format=%an <%ae>', result.Y)).toBe('campaign-board <campaign-board@users.noreply.github.com>');
    expect(await git(root, 'show', '-s', '--format=%s', result.Y)).toBe(`release ${options.tag}: board.zip ${result.ZIP_SHA256} from ${X}`);
    const bytes = await fs.readFile(result.ZIP);
    expect(sha(bytes)).toBe(result.ZIP_SHA256);
    expect(await fs.readFile(result.ZIP + '.sha256', 'utf8')).toBe(`${result.ZIP_SHA256}  board.zip\n`);
    const pins = parseReleaseGuide(await committedGuide(root, result.Y));
    expect(pins.X).toBe(X); expect(pins.ZIP_SHA256).toBe(sha(bytes));
    const files = zipFiles(bytes);
    expect(files.get('MANIFEST.sha256')!.bytes.toString().split('\n')[0]).toBe('# commit ' + X);
    expect(files.has('ignored.txt')).toBe(false); expect(files.has('ignored-dir/nested.txt')).toBe(false);
    expect(files.get('executable.sh')!.mode).toBe(0o100755);
    expect(files.get('README.md')!.mode).toBe(0o100644);
    expect(files.has('.claude/skills/campaign-board/SKILL.md')).toBe(true);
    const second = path.join(root, 'dist', 'second.zip');
    await buildReleaseZip({ root, commit: X, destination: second });
    expect(await fs.readFile(second)).toEqual(bytes);
    // Object-only checks ignore the working tree, attributes and index at Y.
    await write(root, '.gitattributes', '* export-ignore\n');
    await fs.rm(path.join(root, 'install/windows/bootstrap.ps1'));
    expect(await check({ root, revision: result.Y, zip: result.ZIP })).toMatchObject({ RELEASE_CHECK: 'ok', X, Y: result.Y, TAG: options.tag });
    expect(await temporaryFolders()).toEqual(before);
  }, 30000);

  it.each([
    ['info attributes', async (root: string) => write(root, '.git/info/attributes', '* export-ignore\n'), /info\/attributes/],
    ['existing ref', async (root: string) => { await git(root, 'branch', `release/${options.tag}`); }, /ref.*exists/i],
    ['executable guide', async (root: string) => { await git(root, 'update-index', '--chmod=+x', GUIDE); await git(root, 'commit', '-qm', 'mode'); }, /guide.*100644/i],
    ['filled', async (root: string) => { const s = await fs.readFile(path.join(root, GUIDE), 'utf8'); await write(root, GUIDE, s.replace('RELEASE_COMMIT', 'a'.repeat(40))); await git(root, 'commit', '-am', 'filled'); }, /already filled or not a release guide/],
    ['duplicate', async (root: string) => { await fs.appendFile(path.join(root, GUIDE), 'RELEASE_COMMIT'); await git(root, 'commit', '-am', 'duplicate'); }, /already filled or not a release guide/],
    ['block', async (root: string) => { const s = await fs.readFile(path.join(root, GUIDE), 'utf8'); await write(root, GUIDE, s.replace('```\n', '# extra\n```\n')); await git(root, 'commit', '-am', 'block'); }, /bootstrap/],
    ['existing', async (root: string) => write(root, 'dist/release/win-v1.2.3/board.zip', 'different'), /existing different/],
    ['privacy', async (root: string) => { await write(root, 'leak.txt', '/' + 'Users' + '/private/work'); await git(root, 'add', '.'); await git(root, 'commit', '-qm', 'leak'); }, /privacy/],
    ['missing guide', async (root: string) => { await git(root, 'rm', GUIDE); await git(root, 'commit', '-qm', 'no guide'); }, /guide.*missing/],
  ])('refuses prepare: %s', async (_name, mutate, reason) => {
    const { root } = await snapshot(); await mutate(root);
    const before = await git(root, 'rev-parse', 'HEAD');
    await expect(prepare({ root, ...options })).rejects.toThrow(reason);
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(before);
  }, 30000);

  it.each([{ tag: 'v1' }, { repo: 'bad/repo/extra' }, { repo: 'owner/..' }, { repo: 'owner/repo\n' }, { repo: 'under_score/repo' }, { repo: `${'a'.repeat(40)}/repo` }, { repo: `owner/${'a'.repeat(101)}` }])('rejects invalid arguments %j', async override => {
    const { root } = await snapshot();
    await expect(prepare({ root, ...options, ...override })).rejects.toThrow(/tag|repository/);
  }, 30000);

  it.each(['two parents', 'extra file', 'guide body', 'wrong sha', 'uppercase commit', 'URL traversal', 'duplicate header', 'zip mismatch', 'executable guide', 'symlink guide', 'rename', 'bad tag', 'bad filename', 'bad owner', 'long owner', 'long repo'])('refuses check: %s and cleans temporary files', async scenario => {
    const { root, X } = await snapshot();
    const result = await prepare({ root, ...options });
    let guide = await committedGuide(root, result.Y);
    let reason = /./;
    if (scenario === 'guide body') { guide += 'extra\n'; reason = /guide/; }
    if (scenario === 'wrong sha') { guide = guide.replace(result.ZIP_SHA256, '0'.repeat(64)); reason = /sha|hash/i; }
    if (scenario === 'uppercase commit') { guide = guide.replace(X, X.toUpperCase()); reason = /commit/; }
    if (scenario === 'URL traversal') { guide = guide.replace('/example/client/', '/example/../'); reason = /URL/; }
    if (scenario === 'duplicate header') { guide = guide.replace('```\n', `$BoardCommit = '${X}'\n` + '```\n'); reason = /header/; }
    if (scenario === 'bad tag') { guide = guide.replace('win-v1.2.3', 'v1'); reason = /URL|tag/; }
    if (scenario === 'bad filename') { guide = guide.replace('/board.zip', '/other.zip'); reason = /URL/; }
    if (scenario === 'bad owner') { guide = guide.replace('/example/', '/under_score/'); reason = /URL/; }
    if (scenario === 'long owner') { guide = guide.replace('/example/', `/${'a'.repeat(40)}/`); reason = /URL/; }
    if (scenario === 'long repo') { guide = guide.replace('/client/', `/${'a'.repeat(101)}/`); reason = /URL/; }
    await write(root, GUIDE, guide);
    if (scenario === 'extra file') { await write(root, 'extra.txt', 'extra\n'); reason = /only.*guide|changed files/; }
    await git(root, 'add', '.');
    if (scenario === 'executable guide' || scenario === 'symlink guide') {
      const oid = await git(root, 'rev-parse', `${result.Y}:${GUIDE}`);
      await git(root, 'update-index', '--cacheinfo', `${scenario === 'executable guide' ? '100755' : '120000'},${oid},${GUIDE}`);
      reason = /guide|tree/;
    }
    if (scenario === 'rename') { await git(root, 'mv', 'README.md', 'renamed.md'); reason = /guide|tree/; }
    const tree = await git(root, 'write-tree');
    const parents = scenario === 'two parents' ? ['-p', X, '-p', result.Y] : ['-p', X];
    const Y = await git(root, 'commit-tree', tree, ...parents, '-m', 'altered');
    if (scenario === 'two parents') reason = /parent/;
    if (scenario === 'zip mismatch') { await write(root, 'dist/wrong.zip', 'wrong'); reason = /Supplied ZIP/; }
    const before = (await fs.readdir(privateTmp)).filter(s => /^board-release-(check|zip)-/.test(s)).sort();
    await expect(check({ root, revision: Y, ...(scenario === 'zip mismatch' ? { zip: path.join(root, 'dist/wrong.zip') } : {}) })).rejects.toThrow(reason);
    expect((await fs.readdir(privateTmp)).filter(s => /^board-release-(check|zip)-/.test(s)).sort()).toEqual(before);
  }, 30000);

  it('refuses symlink output directories and isolates caller Git configuration', async () => {
    const { root } = await snapshot();
    await fs.symlink(os.tmpdir(), path.join(root, 'dist'));
    await expect(prepare({ root, ...options })).rejects.toThrow(/real directory/);
    await fs.unlink(path.join(root, 'dist'));
    await fs.mkdir(path.join(root, 'dist'));
    const cli = path.resolve('scripts/release-windows.mjs');
    await exec('/usr/bin/git', ['status', '--porcelain'], { cwd: root, env: { ...process.env,
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'touch dist/fsmonitor-marker',
    } });
    expect(await fs.readFile(path.join(root, 'dist/fsmonitor-marker'), 'utf8')).toBe('');
    await fs.unlink(path.join(root, 'dist/fsmonitor-marker'));
    const result = await exec(process.execPath, [cli, 'prepare', '--repo', options.repo, '--tag', options.tag], {
      cwd: root, env: { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'touch dist/fsmonitor-marker', GIT_DIR: '/nonexistent' },
    });
    expect(result.stderr).toBe('');
    await expect(fs.access(path.join(root, 'dist/fsmonitor-marker'))).rejects.toThrow();
    expect(result.stdout.split('\n').filter(Boolean).map(line => line.split('=')[0])).toEqual(['X', 'Y', 'TAG', 'URL', 'ZIP', 'ZIP_SHA256', 'REF']);
  }, 30000);

  it('prepares from HEAD while leaving dirty, staged, missing and untracked files untouched', async () => {
    const { root, X } = await snapshot();
    await write(root, 'README.md', 'staged');
    await git(root, 'add', 'README.md');
    await write(root, 'README.md', 'unstaged');
    await write(root, 'untracked.txt', 'untracked');
    await write(root, '.gitattributes', '* export-ignore\n');
    await fs.rm(path.join(root, GUIDE));
    await fs.rm(path.join(root, 'install/windows/bootstrap.ps1'));
    const index = await fs.readFile(path.join(root, '.git/index'));
    const result = await prepare({ root, ...options });
    expect(result.X).toBe(X);
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(X);
    expect(await fs.readFile(path.join(root, '.git/index'))).toEqual(index);
    expect(await fs.readFile(path.join(root, 'README.md'), 'utf8')).toBe('unstaged');
    expect(await fs.readFile(path.join(root, 'untracked.txt'), 'utf8')).toBe('untracked');
    await expect(fs.access(path.join(root, GUIDE))).rejects.toThrow();
    expect(await check({ root, revision: result.Y })).toMatchObject({ RELEASE_CHECK: 'ok' });
    await expect(prepare({ root, ...options })).rejects.toThrow(/ref.*exists/i);
    expect(await git(root, 'rev-parse', `refs/heads/release/${options.tag}`)).toBe(result.Y);
  }, 30000);

  it('prepares and checks the full snapshot from a subfolder', async () => {
    const { root, X } = await snapshot();
    const nested = path.join(root, 'app');
    const result = await prepare({ root: nested, ...options });
    expect(result.ZIP).toBe(path.join(await fs.realpath(root), 'dist/release', options.tag, 'board.zip'));
    await expect(fs.access(path.join(nested, 'dist'))).rejects.toThrow();
    expect(await git(root, 'diff', '--name-only', X, result.Y)).toBe(GUIDE);
    expect(await check({ root: nested, revision: result.Y })).toMatchObject({ RELEASE_CHECK: 'ok' });
    const direct = path.join(root, 'dist/direct.zip');
    await fs.mkdir(path.dirname(direct), { recursive: true });
    await buildReleaseZip({ root, commit: X, destination: direct });
    expect(await fs.readFile(result.ZIP)).toEqual(await fs.readFile(direct));
    expect(zipFiles(await fs.readFile(result.ZIP)).has('ignored.txt')).toBe(false);
  }, 30000);

  it.each(['local', 'include', 'includeIf'])('refuses config hooks from %s before writes', async source => {
    const { root, X } = await snapshot();
    const prepared = await prepare({ root, ...options });
    const marker = path.join(root, 'dist/hook-marker');
    const config = source === 'local' ? '.git/config' : '.git/probe.config';
    await fs.appendFile(path.join(root, config), `\n[hook "probe"]\n event = reference-transaction\n command = touch '${marker}'\n`);
    if (source !== 'local') await git(root, 'config', source === 'include' ? 'include.path' : `includeIf.gitdir:${await fs.realpath(root)}/.git.path`, 'probe.config');
    await exec('/usr/bin/git', ['update-ref', 'refs/heads/probe-control', X], { cwd: root });
    if (await supportsConfigHooks()) {
      expect(await fs.readFile(marker, 'utf8')).toBe('');
      await fs.unlink(marker);
    } else {
      await expect(fs.access(marker)).rejects.toThrow();
    }
    const objects = await git(root, 'count-objects', '-v');
    await expect(prepare({ root, ...options, tag: 'win-v1.2.4' })).rejects.toThrow('Repository config defines Git hooks.');
    await expect(check({ root, revision: prepared.Y })).rejects.toThrow('Repository config defines Git hooks.');
    await expect(buildReleaseZip({ root, commit: X, destination: path.join(root, 'dist/refused.zip') })).rejects.toThrow('Repository config defines Git hooks.');
    expect(await git(root, 'count-objects', '-v')).toBe(objects);
    await expect(fs.access(path.join(root, 'dist/release/win-v1.2.4'))).rejects.toThrow();
    await expect(fs.access(marker)).rejects.toThrow();
  }, 30000);

  it.each(['extension', 'remote', 'filter'] as const)('refuses config-only promisors (%s) without uploadpack', async setting => {
    const { root, X } = await snapshot();
    const { marker, missing } = await promisorSentinel(root, setting);
    expect(await fs.readFile(marker, 'utf8')).toBe('');
    await fs.unlink(marker);
    await expect(prepare({ root, ...options })).rejects.toThrow(/partial|promisor/i);
    await expect(check({ root, revision: missing })).rejects.toThrow(/partial|promisor/i);
    for (const commit of [X, missing]) await expect(buildReleaseZip({ root, commit, destination: path.join(root, 'dist/refused.zip') })).rejects.toThrow(/partial|promisor/i);
    await expect(fs.access(marker)).rejects.toThrow();
  }, 30000);

  it('rejects a parent header after committer that Git treats as a root commit', async () => {
    const { root, X } = await snapshot();
    const result = await prepare({ root, ...options });
    const Y = await misplacedParent(root, result.Y, X);
    expect(await git(root, 'rev-list', '--parents', '-n', '1', Y)).toBe(Y);
    await expect(check({ root, revision: Y })).rejects.toThrow(/parent/);
  }, 30000);

  it.each(['gitlink', 'empty subtree'] as const)('rejects an added %s omitted by a recursive diff', async kind => {
    const { root, X } = await snapshot();
    const result = await prepare({ root, ...options });
    const Y = await hiddenTreeChange(root, result.Y, X, kind);
    expect(await git(root, 'diff-tree', '-r', '--no-commit-id', '--name-only', X, Y)).toBe(GUIDE);
    await expect(check({ root, revision: Y })).rejects.toThrow(/only.*guide|tree/);
  }, 30000);

  it.skipIf(process.platform !== 'darwin')('drops developer tool overrides from all release Git environments', async () => {
    const { root, X } = await snapshot();
    const env = { ...process.env, DEVELOPER_DIR: '/nonexistent-board-developer', TOOLCHAINS: 'board-nonexistent' };
    await expect(exec('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: root, env })).rejects.toThrow();
    const cli = path.resolve('scripts/release-windows.mjs');
    const prepared = await exec(process.execPath, [cli, 'prepare', '--repo', options.repo, '--tag', options.tag], { cwd: root, env });
    const Y = prepared.stdout.match(/^Y=(.+)$/m)![1];
    expect((await exec(process.execPath, [cli, 'check', Y, '--offline'], { cwd: root, env })).stdout).toContain('RELEASE_CHECK=ok');
    const module = new URL('../../scripts/package-client.mjs', import.meta.url).href;
    await exec(process.execPath, ['--input-type=module', '-e', `import { buildReleaseZip } from ${JSON.stringify(module)}; await buildReleaseZip(${JSON.stringify({ root, commit: X, destination: path.join(root, 'dist/direct.zip') })});`], { cwd: root, env });
  }, 30000);

  it('rejects a wrong-parent commit disguised by info/grafts', async () => {
    const { root, X } = await snapshot();
    const result = await prepare({ root, ...options });
    const tree = await git(root, 'rev-parse', `${result.Y}^{tree}`);
    const Y = await git(root, 'commit-tree', tree, '-p', result.Y, '-m', 'wrong parent');
    await write(root, '.git/info/grafts', `${Y} ${X}\n`);
    expect(await git(root, 'show', '-s', '--format=%P', Y)).toBe(X);
    await expect(check({ root, revision: Y })).rejects.toThrow(/grafts|parent/);
    await expect(prepare({ root, ...options, tag: 'win-v1.2.4' })).rejects.toThrow(/grafts/);
    await expect(buildReleaseZip({ root, commit: X, destination: path.join(root, 'dist/refused.zip') })).rejects.toThrow(/grafts/);
  }, 30000);

  it('never verifies signatures through the configured GPG helper', async () => {
    const { root } = await snapshot();
    const result = await prepare({ root, ...options });
    const { marker, Y } = await signatureSentinel(root, result.Y);
    expect(await fs.readFile(marker, 'utf8')).toBe('');
    await fs.unlink(marker);
    expect(await check({ root, revision: Y })).toMatchObject({ RELEASE_CHECK: 'ok' });
    await prepare({ root, ...options, tag: 'win-v1.2.4' });
    await expect(fs.access(marker)).rejects.toThrow();
  }, 30000);

  it('never runs repository clean, smudge, process filters or fsmonitor', async () => {
    const { root } = await snapshot();
    await fs.appendFile(path.join(root, '.gitattributes'), '* filter=probe\n');
    await git(root, 'commit', '-am', 'filter attributes');
    await fs.mkdir(path.join(root, 'dist'), { recursive: true });
    for (const kind of ['clean', 'smudge', 'process']) {
      await git(root, 'config', `filter.probe.${kind}`, `touch dist/${kind}-marker; ${kind === 'process' ? 'exit 1' : 'cat'}`);
    }
    await git(root, 'config', 'core.fsmonitor', 'touch dist/fsmonitor-marker');
    // git status is the fsmonitor positive control.
    await write(root, 'README.md', 'dirty filter input');
    await exec('/usr/bin/git', ['status', '--porcelain'], { cwd: root }).catch(() => {});
    expect(await fs.readFile(path.join(root, 'dist/fsmonitor-marker'), 'utf8')).toBe('');
    // status may skip content filtering when size and timestamps already differ;
    // hash-object --path always runs the configured process filter.
    await exec('/usr/bin/git', ['hash-object', '--path=README.md', 'README.md'], { cwd: root }).catch(() => {});
    expect(await fs.readFile(path.join(root, 'dist/process-marker'), 'utf8')).toBe('');
    await git(root, 'config', '--unset', 'filter.probe.process');
    await exec('/usr/bin/git', ['hash-object', '--path=README.md', 'README.md'], { cwd: root });
    await exec('/usr/bin/git', ['cat-file', '--filters', 'HEAD:README.md'], { cwd: root });
    for (const kind of ['clean', 'smudge']) expect(await fs.readFile(path.join(root, `dist/${kind}-marker`), 'utf8')).toBe('');
    await git(root, 'config', 'filter.probe.process', 'touch dist/process-marker; exit 1');
    for (const kind of ['clean', 'smudge', 'process', 'fsmonitor']) await fs.rm(path.join(root, `dist/${kind}-marker`), { force: true });
    const result = await prepare({ root, ...options });
    expect(await check({ root, revision: result.Y })).toMatchObject({ RELEASE_CHECK: 'ok' });
    for (const kind of ['clean', 'smudge', 'process', 'fsmonitor']) {
      await expect(fs.access(path.join(root, `dist/${kind}-marker`))).rejects.toThrow();
    }
  }, 30000);

  it.each(['indented second block', 'tilde fence', 'CRLF', 'PowerShell', 'pwsh', 'ps1', '> powershell', '> > PwSh'])('refuses ambiguous bootstrap fences: %s', async scenario => {
    const { root } = await snapshot();
    const original = await fs.readFile(path.join(root, GUIDE), 'utf8');
    const malformed = scenario === 'CRLF' ? original.replace('```powershell bootstrap\n', '```powershell bootstrap\r\n')
      : ['PowerShell', 'pwsh', 'ps1', '> powershell', '> > PwSh'].includes(scenario) ? original + scenario.replace(/([^ >]+)$/, '```$1') + '\nx\n```\n'
      : original + (scenario === 'tilde fence' ? '~~~powershell anything\nx\n~~~\n' : '  ````powershell second\nx\n  ````\n');
    expect(() => parseReleaseGuide(malformed.replace('RELEASE_ZIP_URL', 'https://github.com/example/client/releases/download/win-v1.2.3/board.zip')
      .replace('RELEASE_ZIP_SHA256', 'a'.repeat(64)).replace('RELEASE_COMMIT', 'b'.repeat(40)))).toThrow(/bootstrap/);
    await write(root, GUIDE, malformed);
    await git(root, '-c', 'core.attributesFile=/dev/null', '-c', 'core.autocrlf=false', 'hash-object', '-w', '--no-filters', GUIDE).then(oid =>
      git(root, 'update-index', '--cacheinfo', `100644,${oid},${GUIDE}`));
    await git(root, 'commit', '-qm', 'bad fence');
    await expect(prepare({ root, ...options })).rejects.toThrow(/bootstrap/);
  }, 30000);

  it('check pins the placeholder positions in the X bootstrap', async () => {
    const { root } = await snapshot();
    const url = 'https://github.com/example/client/releases/download/win-v1.2.3/board.zip';
    const original = await fs.readFile(path.join(root, GUIDE), 'utf8');
    await write(root, GUIDE, original.replace('RELEASE_ZIP_URL', url) + 'RELEASE_ZIP_URL\n');
    await git(root, 'commit', '-am', 'misplaced placeholder');
    const X = await git(root, 'rev-parse', 'HEAD');
    const zip = path.join(root, 'dist/probe.zip');
    await fs.mkdir(path.dirname(zip), { recursive: true });
    const built = await buildReleaseZip({ root, commit: X, destination: zip });
    await write(root, GUIDE, (await fs.readFile(path.join(root, GUIDE), 'utf8'))
      .replace('RELEASE_ZIP_URL', url).replace('RELEASE_ZIP_SHA256', built.sha256).replace('RELEASE_COMMIT', X));
    await git(root, 'commit', '-am', 'filled misplaced placeholder');
    await expect(check({ root })).rejects.toThrow(/bootstrap/);
  }, 30000);

  it('uses CLI exit 2 for usage and exit 1 for operational failures without echoing arguments', async () => {
    const cli = path.resolve('scripts/release-windows.mjs');
    await expect(exec(process.execPath, [cli, 'unknown', 'sensitive-example'])).rejects.toMatchObject({ code: 2, stdout: '' });
    const { root } = await snapshot();
    const failure = await exec(process.execPath, [cli, 'check'], { cwd: root }).catch(e => e);
    expect(failure.code).toBe(1); expect(failure.stdout).toBe('');
  }, 30000);
});

it('ships a narrowly triggered workflow with the existing action pins', async () => {
  const workflow = await fs.readFile('.github/workflows/windows-release-check.yml', 'utf8');
  const existing = await fs.readFile('.github/workflows/check-files.yml', 'utf8');
  for (const action of ['checkout', 'setup-node']) {
    const pin = existing.match(new RegExp(`actions/${action}@([a-f0-9]{40})`))![1];
    expect(workflow).toContain(`actions/${action}@${pin}`);
  }
  expect(workflow).not.toMatch(/^\s*(push|schedule|pull_request\w*):/m);
  for (const text of ['workflow_dispatch:', 'contents: read', 'windows-release-check:', 'name: windows-release-check', 'ubuntu-24.04', 'timeout-minutes: 15', 'fetch-depth: 0', 'persist-credentials: false', 'node-version-file: .nvmrc', 'package-manager-cache: false', 'node scripts/release-windows.mjs check "$GITHUB_SHA"', '$GITHUB_STEP_SUMMARY']) expect(workflow).toContain(text);
  expect(workflow).not.toContain('${{'); expect(workflow).not.toContain('secrets:');
});

it('workflow requires the dispatch ref to be release/<printed tag>', async () => {
  const workflow = await fs.readFile('.github/workflows/windows-release-check.yml', 'utf8');
  expect(workflow).not.toMatch(/pull_request(?:_target)?/);
  expect(workflow.match(/^\s*permissions:/gm)).toEqual(['\npermissions:']);
  expect(workflow).toMatch(/^permissions:\n  contents: read\n\n/m);
  const run = workflow.split('        run: |\n')[1].split('\n').map(line => line.replace(/^          /, '')).join('\n');
  const { root } = await snapshot();
  await write(root, 'node', '#!/bin/sh\nprintf "X=fixture\\nTAG=%s\\n" "$TEST_TAG"\n');
  await fs.chmod(path.join(root, 'node'), 0o755);
  await fs.mkdir(path.join(root, 'dist'), { recursive: true });
  for (const [event, ref, tag, success] of [
    ['workflow_dispatch', 'release/win-v1.2.3', 'win-v1.2.3', true],
    ['workflow_dispatch', 'win-v1.2.3', 'win-v1.2.3', false],
    ['workflow_dispatch', 'release/win-v1.2.3', 'win-v9.9.9', false],
    ['workflow_dispatch', 'main', 'win-v1.2.3', false],
    ['workflow_dispatch', 'release/', '', false],
  ] as const) {
    const result = await exec('/bin/bash', ['-c', run], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`,
      GITHUB_EVENT_NAME: event, GITHUB_REF_NAME: ref, GITHUB_SHA: 'fixture', TEST_TAG: tag,
      RUNNER_TEMP: path.join(root, 'dist'), GITHUB_STEP_SUMMARY: path.join(root, 'dist/summary'),
    } }).then(() => 0).catch(error => error.code);
    expect(result === 0).toBe(success);
  }
}, 30000);

it('documents public beta dispatch before MacBook verification', async () => {
  const protocol = (await fs.readFile('install/PROTOCOL.md', 'utf8')).split('## Windows release tool')[1];
  const ceremony = protocol.split('Ceremony order')[1];
  const push = ceremony.indexOf('Push X and Y to the public beta branch release/<tag>');
  const dispatch = ceremony.indexOf('On the public beta repository, start windows-release-check by manual dispatch');
  const verify = ceremony.indexOf('Run `scripts/release-verify-download.sh');
  expect(push).toBeGreaterThanOrEqual(0);
  expect(dispatch).toBeGreaterThan(push);
  expect(verify).toBeGreaterThan(dispatch);
  for (const text of [
    'on branch release/<tag> (its head is Y) and wait until it succeeds.',
    "default branch with Actions enabled",
    'GitHub offers manual dispatch only then',
    'Dispatch only on release/<tag>',
    'any failed or cancelled windows-release-check run on Y blocks the verifier',
    'for that Y for good, so a new Y and a new win-vN.N.N tag are needed',
    'lane tags are immutable',
    'direct HTTPS access to api.github.com',
    'it clears proxy variables',
  ]) expect(protocol.replace(/\s+/g, ' ')).toContain(text);
});
