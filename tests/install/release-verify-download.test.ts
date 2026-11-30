import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, git, GUIDE, snapshot, write, promisorSentinel, signatureSentinel, misplacedParent, hiddenTreeChange } from '../scripts/release-fixture';
const exec = promisify(execFile);
const script = path.resolve('scripts/release-verify-download.sh');
const lines = {
  ok: 'הקובץ שהורדת זהה בדיוק לקובץ שנבנה מהגרסה ששני הבודקים אישרו. לפרסם? כן / לא',
  mismatch: 'הקובץ לא זהה. לא לפרסם',
  missing: 'הקובץ board.zip לא נמצא בתיקיית ההורדות. להוריד אותו שוב מעמוד הטיוטה ב-Safari ולהריץ שוב.',
  extra: 'בתיקיית ההורדות יש עוד קובץ או תיקייה בשם board. למחוק אותם, להוריד שוב ולהריץ שוב.',
  error: 'לא הצלחתי לוודא שהבדיקה של GitHub עברה. לא לפרסם.',
};
afterEach(cleanup);
describe.skipIf(process.platform !== 'darwin')('MacBook release download verification', () => {
  it.each(['ok', 'mismatch', 'missing', 'extra', 'folder', 'symlink', 'failed', 'mixed', 'pending', 'wrong head', 'empty', 'malformed', 'unreachable', 'duplicate header', 'uppercase commit', 'URL traversal', 'hooks ignored', 'API hook ignored', 'other app', 'cancelled', 'truncated', 'two parents', 'extra file', 'rename', 'executable guide', 'symlink guide', 'wrong X', 'wrong guide X', 'grafts', 'signature', 'promisor extension', 'promisor remote', 'promisor filter', 'misplaced parent', 'hidden gitlink', 'empty subtree', 'Perl injection', 'developer overrides', 'config hook', 'PowerShell', 'pwsh', 'ps1', '> powershell', '> > PwSh', 'campaign-council folder', 'board text file', 'board folder copy', 'indented block', 'tilde fence', 'CRLF', 'bad owner', 'long owner', 'long repo', 'bad ci owner', 'bad tag', 'bad filename'])('%s produces exactly one Hebrew line without network', async scenario => {
    const { root, X } = await snapshot();
    const hash = createHash('sha256').update('download').digest('hex');
    let guide = (await fs.readFile(path.join(root, GUIDE), 'utf8')).replace('RELEASE_ZIP_URL', 'https://github.com/example/client/releases/download/win-v1.2.3/board.zip').replace('RELEASE_ZIP_SHA256', hash).replace('RELEASE_COMMIT', X);
    if (scenario === 'duplicate header') guide = guide.replace('```\n', `$BoardCommit = '${X}'\n` + '```\n');
    if (scenario === 'wrong guide X') guide = guide.replace(X, 'b'.repeat(40));
    if (['PowerShell', 'pwsh', 'ps1', '> powershell', '> > PwSh'].includes(scenario)) guide += scenario.replace(/([^ >]+)$/, '```$1') + '\nx\n```\n';
    if (scenario === 'uppercase commit') guide = guide.replace(X, X.toUpperCase());
    if (scenario === 'URL traversal') guide = guide.replace('/example/client/', '/example/../');
    if (scenario === 'indented block') guide += '  ````powershell extra\nx\n  ````\n';
    if (scenario === 'tilde fence') guide += '~~~powershell other\nx\n~~~\n';
    if (scenario === 'CRLF') guide = guide.replace('```powershell bootstrap\n', '```powershell bootstrap\r\n');
    if (scenario === 'bad owner') guide = guide.replace('/example/', '/under_score/');
    if (scenario === 'long owner') guide = guide.replace('/example/', `/${'a'.repeat(40)}/`);
    if (scenario === 'long repo') guide = guide.replace('/client/', `/${'a'.repeat(101)}/`);
    if (scenario === 'bad tag') guide = guide.replace('win-v1.2.3', 'v1');
    if (scenario === 'bad filename') guide = guide.replace('/board.zip', '/other.zip');
    await write(root, GUIDE, guide);
    await git(root, 'commit', '-am', 'release guide');
    let Y = await git(root, 'rev-parse', 'HEAD');
    if (scenario === 'extra file') { await write(root, 'extra.txt', 'extra'); await git(root, 'add', 'extra.txt'); }
    if (scenario === 'rename') await git(root, 'mv', 'README.md', 'renamed.md');
    if (['executable guide', 'symlink guide', 'CRLF'].includes(scenario)) {
      const oid = await git(root, 'hash-object', '-w', '--no-filters', GUIDE);
      const mode = scenario === 'symlink guide' ? '120000' : scenario === 'executable guide' ? '100755' : '100644';
      await git(root, 'update-index', '--cacheinfo', `${mode},${oid},${GUIDE}`);
    }
    const tree = await git(root, 'write-tree');
    Y = await git(root, 'commit-tree', tree, '-p', X, ...(scenario === 'two parents' ? ['-p', Y] : []), '-m', 'verifier fixture');
    if (scenario === 'misplaced parent') {
      Y = await misplacedParent(root, Y, X);
      expect(await git(root, 'rev-list', '--parents', '-n', '1', Y)).toBe(Y);
    }
    if (scenario === 'hidden gitlink' || scenario === 'empty subtree') {
      Y = await hiddenTreeChange(root, Y, X, scenario === 'hidden gitlink' ? 'gitlink' : 'empty subtree');
      expect(await git(root, 'diff-tree', '-r', '--no-commit-id', '--name-only', X, Y)).toBe(GUIDE);
    }
    let marker: string | undefined;
    if (scenario === 'grafts') {
      const wrong = await git(root, 'commit-tree', tree, '-p', Y, '-m', 'wrong parent');
      await write(root, '.git/info/grafts', `${wrong} ${X}\n`);
      Y = wrong;
      expect(await git(root, 'show', '-s', '--format=%P', Y)).toBe(X);
    }
    if (scenario === 'signature') {
      const signed = await signatureSentinel(root, Y);
      marker = signed.marker; Y = signed.Y;
    }
    if (scenario.startsWith('promisor ')) {
      const probe = await promisorSentinel(root, scenario === 'promisor extension' ? 'extension' : scenario === 'promisor filter' ? 'filter' : 'remote');
      marker = probe.marker;
      if (scenario !== 'promisor filter') Y = probe.missing;
    }
    if (scenario === 'config hook') {
      marker = path.join(root, 'dist/hook-marker');
      await fs.mkdir(path.dirname(marker), { recursive: true });
      await git(root, 'config', 'hook.probe.event', 'reference-transaction');
      await git(root, 'config', 'hook.probe.command', `touch '${marker}'`);
      await exec('/usr/bin/git', ['update-ref', 'refs/heads/probe-control', X], { cwd: root });
      // Git without config-defined hooks (older Apple Git on CI runners) has nothing
      // to run: skip only the positive control; the refusal below is still asserted.
      if (!await fs.access(marker).then(() => true, () => false)) marker = undefined;
    }
    if (marker) { expect(await fs.readFile(marker, 'utf8')).toBe(''); await fs.unlink(marker); }
    const downloads = path.join(root, 'dist/downloads');
    await fs.mkdir(downloads, { recursive: true });
    if (scenario !== 'missing') await write(root, 'dist/downloads/board.zip', ['mismatch', 'Perl injection'].includes(scenario) ? 'wrong' : 'download');
    if (scenario === 'extra') await write(root, 'dist/downloads/board (1).zip', 'download');
    if (scenario === 'campaign-council folder') await fs.mkdir(path.join(downloads, 'campaign-council'));
    if (scenario === 'board text file') await write(root, 'dist/downloads/board-notes.txt', 'extra');
    if (scenario === 'board folder copy') await fs.mkdir(path.join(downloads, 'board (1)'));
    if (scenario === 'folder') await fs.mkdir(path.join(downloads, 'board'));
    if (scenario === 'symlink') { await fs.unlink(path.join(downloads, 'board.zip')); await fs.symlink(path.join(root, GUIDE), path.join(downloads, 'board.zip')); }
    const run = { name: 'windows-release-check', head_sha: Y, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } };
    let runs = [run];
    if (scenario === 'other app') runs = [{ ...run, app: { slug: 'other-app' } }];
    if (scenario === 'cancelled') runs = [{ ...run, conclusion: 'cancelled' }];
    if (scenario === 'failed') runs = [{ ...run, conclusion: 'failure' }];
    if (scenario === 'mixed') runs.push({ ...run, conclusion: 'failure' });
    if (scenario === 'pending') runs = [{ ...run, status: 'in_progress', conclusion: null as unknown as string }];
    if (scenario === 'wrong head') runs = [{ ...run, head_sha: X }];
    if (scenario === 'empty') runs = [];
    const api = path.join(root, 'dist/api.json');
    await fs.writeFile(api, scenario === 'malformed' ? '{' : JSON.stringify({ total_count: runs.length + (scenario === 'truncated' ? 1 : 0), check_runs: runs }));
    if (scenario === 'unreachable') await fs.unlink(api);
    const request = path.join(root, 'dist/request.txt');
    const home = path.join(root, 'dist/empty-home');
    if (scenario === 'API hook ignored') await write(root, 'dist/empty-home/Downloads/board.zip', 'download');
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CAMPAIGN_BOARD_TEST: ['hooks ignored', 'API hook ignored'].includes(scenario) ? '0' : '1', CAMPAIGN_BOARD_RELEASE_DOWNLOADS: downloads, CAMPAIGN_BOARD_RELEASE_API_FILE: api, CAMPAIGN_BOARD_RELEASE_API_RECORD: request, https_proxy: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: '', all_proxy: '', NO_PROXY: '', no_proxy: '' };
    if (scenario === 'Perl injection') {
      marker = path.join(root, 'dist/perl-marker');
      const moduleDirectory = path.join(root, 'dist/perl');
      await write(root, 'dist/perl/BoardMarker.pm', `package BoardMarker;\nopen my $marker, '>', '${marker}' or die $!;\nclose $marker;\nprint '${hash}  forged.zip', "\\n";\nexit 0;\n1;\n`);
      Object.assign(env, { PERL5OPT: '-MBoardMarker', PERL5LIB: moduleDirectory, PERLLIB: moduleDirectory });
      const control = await exec('/usr/bin/shasum', ['-a', '256', '--', path.join(downloads, 'board.zip')], { env });
      expect(control.stdout).toBe(`${hash}  forged.zip\n`);
      expect(await fs.readFile(marker, 'utf8')).toBe('');
      await fs.unlink(marker);
    }
    if (scenario === 'developer overrides') {
      Object.assign(env, { DEVELOPER_DIR: '/nonexistent-board-developer', TOOLCHAINS: 'board-nonexistent' });
      await expect(exec('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: root, env })).rejects.toThrow();
    }
    let verifier = script;
    if (scenario === 'API hook ignored') {
      // Exercise the production curl branch without making an actual request.
      const curl = path.join(root, 'dist/curl-probe');
      await fs.writeFile(curl, '#!/bin/bash\n[[ "$1" == -q && -z "${HOME+x}" && -z "${https_proxy+x}" && -z "${HTTPS_PROXY+x}" ]] || exit 2\nprintf clean > "' + path.join(root, 'dist/curl-marker') + '"\nexit 1\n');
      await fs.chmod(curl, 0o755);
      verifier = path.join(root, 'dist/verifier.sh');
      await fs.writeFile(verifier, (await fs.readFile(script, 'utf8')).replace('/usr/bin/curl', '"' + curl + '"'));
    }
    const result = await exec('/bin/bash', [verifier, root, Y, scenario === 'wrong X' ? 'a'.repeat(40) : X, scenario === 'bad ci owner' ? 'under_score/client' : 'example/client'], { env }).then(r => ({ ...r, code: 0 })).catch(e => e);
    const outcome = ['ok', 'signature', 'developer overrides'].includes(scenario) ? 'ok' : ['mismatch', 'Perl injection'].includes(scenario) ? 'mismatch' : ['missing', 'hooks ignored'].includes(scenario) ? 'missing' : ['extra', 'folder', 'campaign-council folder', 'board text file', 'board folder copy'].includes(scenario) ? 'extra' : 'error';
    if (scenario === 'ok') expect(await fs.readFile(request, 'utf8')).toBe(`https://api.github.com/repos/example/client/commits/${Y}/check-runs?check_name=windows-release-check&filter=all&per_page=100\n`);
    if (scenario === 'API hook ignored') {
      await expect(fs.access(request)).rejects.toThrow();
      expect(await fs.readFile(path.join(root, 'dist/curl-marker'), 'utf8')).toBe('clean');
    }
    if (marker) await expect(fs.access(marker)).rejects.toThrow();
    expect(result.stdout).toBe(lines[outcome] + '\n');
    expect(result.stderr).toBe(''); expect(result.code).toBe(outcome === 'ok' ? 0 : 1);
  }, 30000);
});
