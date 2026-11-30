import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildMacEntry } from '../../scripts/build-mac-entry.mjs';

vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });
const repo = process.cwd(), attempt = 'a'.repeat(32);
const read = (file: string) => fs.readFileSync(file, 'utf8');
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
let base: string, root: string, remote: string, state: string, home: string, initial: string, latest: string;
let env: NodeJS.ProcessEnv, children: ChildProcess[] = [];
function write(file: string, text: string, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode });
}
function git(...args: string[]) {
  const r = spawnSync('/usr/bin/git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  expect(r.status, r.stderr).toBe(0); return r.stdout.trim();
}
function run(worker = false) {
  const script = path.join(root, 'install/steps/update.sh');
  return spawnSync('/bin/bash', worker ? ['-c', 'source "$1/install/lib/protocol.sh"; source "$1/install/lib/install-state.sh"; cb_board_root=$1; cb_install_attempt_identity update "$2"; cb_run_attempt update "$2" -- /bin/bash "$1/install/steps/update.sh"', 'test', root, attempt] : [script], { env, encoding: 'utf8', timeout: 60000 });
}
async function assertNoGateSurvivor(started: string, marker: string) {
  const remaining = fs.statSync(started).mtimeMs + 5000 - Date.now();
  if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
  expect(fs.existsSync(marker)).toBe(false);
}
type CommandResult = Pick<ReturnType<typeof run>, 'error' | 'status' | 'stdout' | 'stderr'>;
function runAsync(): Promise<CommandResult> {
  // Keep Node's event loop free to reap the server after the updater sends TERM.
  const child = spawn('/bin/bash', [path.join(root, 'install/steps/update.sh')], { env, detached: true }); children.push(child);
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
  return new Promise((resolve, reject) => {
    child.once('error', reject); child.once('close', status => resolve({ status, stdout, stderr }));
  });
}
function result(r: CommandResult, code: string, status = 0) {
  const log = path.join(state, 'logs/update-git.log');
  expect(r.error).toBeUndefined(); expect(r.status, r.stdout + r.stderr + (fs.existsSync(log) ? read(log) : '')).toBe(status);
  if (r.stdout) expect(r.stdout.match(/^@@board .+$/gm)).toHaveLength(1);
  const output = r.stdout || read(path.join(state, 'phases/update.json'));
  expect(output).toContain('code=' + code);
}
function digest() {
  const hash = createHash('sha256');
  function walk(dir: string) {
    for (const name of fs.readdirSync(dir).sort()) {
      if (name === '.git') continue;
      const file = path.join(dir, name), stat = fs.lstatSync(file);
      hash.update(file + stat.mode);
      if (stat.isSymbolicLink()) hash.update(fs.readlinkSync(file));
      else if (stat.isDirectory()) walk(file); else hash.update(fs.readFileSync(file));
    }
  }
  walk(root); return hash.digest('hex');
}
function fakeGit(body: string) {
  const file = path.join(base, 'git');
  write(file, '#!/bin/bash\n' + body + '\n', 0o700); env.CAMPAIGN_BOARD_GIT = file;
}
function bootstrapClone(sha: string) {
  const staged = path.join(base, 'resume-bootstrap.sh');
  write(staged, git('show', sha + ':install/mac/bootstrap.sh') + '\n');
  return spawnSync('/bin/bash', [staged, 'example/board', sha, 'clone'], {
    env: { ...env, CAMPAIGN_BOARD_GIT: '/usr/bin/git' }, encoding: 'utf8', timeout: 15000,
  });
}

async function server(identity?: string, ignoreTerm = false) {
  const child = spawn('/bin/bash', ['-c', (ignoreTerm ? "trap '' TERM; " : '') + 'exec /bin/sleep 60'], { stdio: 'ignore' }); children.push(child);
  await new Promise(r => setTimeout(r, 100));
  write(path.join(env.CAMPAIGN_BOARD_PROC_ROOT!, String(child.pid), 'stat'), `${child.pid} (server) S ${'0 '.repeat(18)}12345`);
  const started = spawnSync('/bin/bash', ['-c', 'source "$1"; cb_proc_started "$2"', 'test', path.join(root, 'install/lib/protocol.sh'), String(child.pid)], { env, encoding: 'utf8' }).stdout.trim();
  write(path.join(state, 'server.json'), JSON.stringify({ pid: child.pid, started: identity ?? started, port: 4310, boardRoot: root }));
  return child;
}
async function waitFor(file: string) {
  const deadline = Date.now() + 45000;
  while (!fs.existsSync(file) && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
  expect(fs.existsSync(file), file).toBe(true);
}
async function holdLock(name: string, shared = false) {
  const lock = path.join(state, name), ready = path.join(base, 'locked');
  write(lock, '');
  const child = spawn('/usr/bin/perl', ['-MFcntl=:flock', '-e', 'open(my $f,"<",$ARGV[0]) or die; flock($f,' + (shared ? 'LOCK_SH' : 'LOCK_EX') + ') or die; open(my $r,">",$ARGV[1]) or die; close $r; sleep 120', lock, ready]);
  children.push(child); await waitFor(ready);
}
async function waitForJobs() {
  const deadline = Date.now() + 45000;
  while (fs.readdirSync(path.join(state, 'fake-active')).length && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
  expect(fs.readdirSync(path.join(state, 'fake-active'))).toEqual([]);
}

describe.skipIf(process.platform !== 'darwin')('Mac release update', () => {
  beforeEach(async () => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mac-update ')));
    home = path.join(base, 'home \u05d1 space'); root = path.join(home, 'campaign-board'); state = path.join(home, '.campaign-board'); remote = path.join(base, 'releases.git');
    fs.cpSync(path.join(repo, 'install'), path.join(root, 'install'), { recursive: true });
    // Isolate the socket boundary as in mac-ops; that suite checks the real probe.
    fs.appendFileSync(path.join(root, 'install/lib/server.sh'), '\ncb_server_data() { if [ "$1" = port-free ]; then /usr/bin/touch "$CAMPAIGN_BOARD_ACCOUNT_HOME/port-probed"; return "${CAMPAIGN_BOARD_TEST_PORT_RESULT-0}"; fi; /usr/bin/perl "$cb_board_root/install/lib/ops.pl" "$@" 2>/dev/null; }\n');
    fs.copyFileSync(path.join(repo, 'board.sh'), path.join(root, 'board.sh'));
    fs.copyFileSync(path.join(repo, 'INSTALL-WITH-CLAUDE.md'), path.join(root, 'INSTALL-WITH-CLAUDE.md'));
    write(path.join(root, '.gitignore'), 'node_modules/\n.env.local\nruns/\n');
    write(path.join(root, 'payload'), 'initial');
    write(path.join(root, '.hooks/post-checkout'), '#!/bin/bash\n/usr/bin/touch "$HOME/hook-ran"\n', 0o700);
    git('init'); git('config', '--unset', 'core.bare');
    git('add', '.'); git('commit', '-m', 'initial'); initial = git('rev-parse', 'HEAD'); git('tag', 'mac-v1.0.0');
    write(path.join(root, 'payload'), 'second'); git('add', '.'); git('commit', '-m', 'second'); git('tag', 'mac-v1.2.0');
    fs.appendFileSync(path.join(root, 'INSTALL-WITH-CLAUDE.md'), '\n<!-- target release guide -->\n');
    await buildMacEntry(root);
    write(path.join(root, 'target-only'), 'target release content');
    write(path.join(root, 'payload'), 'latest'); git('add', '.'); git('commit', '-m', 'latest'); latest = git('rev-parse', 'HEAD'); git('tag', '-a', 'mac-v1.10.0', '-m', 'release');
    write(path.join(root, 'payload'), 'other lane'); git('add', '.'); git('commit', '-m', 'other');
    for (const tag of ['win-v2.0.0', 'v9.9.9', 'mac-v1.2.0-rc1', 'mac-v99.0', 'mac-v2.0.0-extra']) git('tag', tag);
    git('clone', '--bare', root, remote); git('remote', 'add', 'origin', 'file://' + remote);
    git('checkout', '--detach', initial); for (const tag of git('tag').split('\n')) git('tag', '-d', tag);
    write(path.join(state, 'phases/update.current'), attempt + '\n');
    write(path.join(state, 'INSTALL-WITH-CLAUDE.md'), read(path.join(root, 'INSTALL-WITH-CLAUDE.md')).replace('<!-- END MAC ENTRY SHA256 -->', `repository: example/board\nsha: ${initial}\n<!-- END MAC ENTRY SHA256 -->`));
    env = { ...process.env, NODE_ENV: 'development', HOME: '/untrusted-home', CAMPAIGN_BOARD_TEST: '1', CAMPAIGN_BOARD_STATE_DIR: state, CAMPAIGN_BOARD_ACCOUNT_HOME: home, CAMPAIGN_BOARD_UPDATE_FILE_ORIGIN: 'file://' + remote, CB_NOTE_STEP: 'update', CB_NOTE_ATTEMPT: attempt };
    const dscl = path.join(base, 'dscl'), xcode = path.join(base, 'xcode'), selected = path.join(base, 'clt');
    write(dscl, '#!/bin/bash\nprintf "NFSHomeDirectory: %s\\n" ' + quote(home) + '\n', 0o700);
    write(path.join(selected, 'usr/bin/git'), '');
    write(xcode, '#!/bin/bash\nprintf "%s\\n" ' + quote(selected) + '\n', 0o700);
    env.CAMPAIGN_BOARD_DSCL = dscl; env.CAMPAIGN_BOARD_XCODE_SELECT = xcode;
    env.CAMPAIGN_BOARD_PROC_ROOT = path.join(base, 'proc');
    write(path.join(env.CAMPAIGN_BOARD_PROC_ROOT, 'sys/kernel/random/boot_id'), 'test-boot');
    const sysctl = path.join(base, 'sysctl'); write(sysctl, '#!/bin/bash\necho 1\n', 0o700); env.CAMPAIGN_BOARD_SYSCTL = sysctl;
    const version = JSON.parse(read(path.join(root, 'install/tools.lock.json'))).node.version;
    write(path.join(state, `tools/node-v${version}-darwin-arm64/bin/node`), '#!/bin/bash\nexec ' + quote(process.execPath) + ' "$@"\n', 0o700);
    fs.mkdirSync(path.join(root, 'node_modules')); fs.symlinkSync(path.join(repo, 'node_modules/@next'), path.join(root, 'node_modules/@next'));
    write(path.join(root, '.env.local'), 'PREVIEW_PORT=4322\n');
  });
  afterEach(async () => {
    for (const child of children) child.kill('SIGKILL'); children = [];
    await new Promise(r => setTimeout(r, 30)); fs.rmSync(base, { recursive: true, force: true });
  });
  it('selects the newest numeric Mac release, records it, and persists notes through wait/status', () => {
    result(run(true), 'UPDATE_OK'); expect(git('rev-parse', 'HEAD')).toBe(latest);
    expect(git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
    for (const command of ['wait', 'status']) {
      const r = spawnSync('/bin/bash', [path.join(root, 'board.sh'), command, 'update'], { env, encoding: 'utf8' });
      result(r, 'UPDATE_OK');
      expect(r.stdout).toContain('mac-v1.10.0');
    }
    expect(JSON.parse(read(path.join(state, 'install-state.json'))).releaseCommit).toBe(latest);
  });
  it('re-pins the saved guide and the real bootstrap accepts the updated checkout', () => {
    result(run(), 'UPDATE_OK');
    const saved = read(path.join(state, 'INSTALL-WITH-CLAUDE.md'));
    expect(saved).toContain(`repository: example/board\nsha: ${latest}\n`);
    expect(saved).not.toMatch(/^pending-sha:/m);
    const bootstrap = read(path.join(root, 'install/mac/bootstrap.sh'));
    expect(saved).toContain(createHash('sha256').update(bootstrap).digest('hex') + '  install/mac/bootstrap.sh');
    const normalized = saved.replace(/<!-- BEGIN MAC ENTRY SHA256 -->[\s\S]*?<!-- END MAC ENTRY SHA256 -->/, '<!-- MAC ENTRY SHA256 PLACEHOLDER -->');
    expect(bootstrap).toContain("CB_INSTALL_SHA256='" + createHash('sha256').update(normalized).digest('hex') + "'");
    expect(fs.statSync(path.join(state, 'INSTALL-WITH-CLAUDE.md')).mode & 0o777).toBe(0o600);
    const savedSha = saved.match(/^sha: ([a-f0-9]{40})$/m)![1];
    expect(bootstrapClone(savedSha).stdout).toContain('code=CLONE_PRESENT');
    expect(fs.existsSync(path.join(state, 'update.pending-pin'))).toBe(false);
  });
  it('keeps both pins and the journal when failed checkout leaves a target-only file at S', () => {
    fakeGit('if [[ "$*" == *"checkout --detach --no-overwrite-ignore ' + latest + '"* ]]; then\n /usr/bin/git -C ' + quote(root) + ' show ' + quote(latest + ':target-only') + ' > ' + quote(path.join(root, 'target-only')) + '\n exit 1\nfi\nexec /usr/bin/git "$@"');
    result(run(), 'UPDATE_ROLLBACK_INCOMPLETE', 20);
    expect(git('rev-parse', 'HEAD')).toBe(initial);
    expect(git('status', '--porcelain', '--untracked-files=no')).toBe('');
    expect(read(path.join(root, 'target-only'))).toBe('target release content');
    const saved = read(path.join(state, 'INSTALL-WITH-CLAUDE.md'));
    expect(saved).toContain(`sha: ${initial}\n`);
    expect(saved).toContain(`pending-sha: ${latest}\n`);
    const journal = JSON.parse(read(path.join(state, 'update.pending-pin')));
    expect(journal.previous).toBe(initial); expect(journal.target).toBe(latest);
    expect(fs.existsSync(path.join(state, 'install-state.json'))).toBe(false);
  });
  it.each(['self-ignoring .gitignore', 'info/exclude'])('rejects extras hidden by %s during forward and rollback verification', kind => {
    if (kind === 'self-ignoring .gitignore') {
      write(path.join(root, 'sub/.gitignore'), '*\n');
      write(path.join(root, 'sub/private'), 'buyer content');
      expect(git('ls-files', '--others', '--exclude-per-directory=.gitignore')).toBe('');
    } else {
      write(path.join(root, '.git/info/exclude'), 'extra\n');
      write(path.join(root, 'extra'), 'buyer content');
      expect(git('ls-files', '--others', '--exclude-standard')).toBe('');
    }
    result(run(), 'UPDATE_ROLLBACK_INCOMPLETE', 20);
    expect(git('rev-parse', 'HEAD')).toBe(initial);
    const saved = read(path.join(state, 'INSTALL-WITH-CLAUDE.md'));
    expect(saved).toContain(`sha: ${initial}\n`);
    expect(saved).toContain(`pending-sha: ${latest}\n`);
    expect(fs.existsSync(path.join(state, 'update.pending-pin'))).toBe(true);
    expect(fs.existsSync(path.join(state, 'install-state.json'))).toBe(false);
  });
  it.each(['nested repository', 'case-only rename', '.GITIGNORE alias'])('uses the real bootstrap gate for %s on forward and rollback paths', kind => {
    if (kind === 'nested repository') git('-C', path.join(root, '.hooks'), 'init');
    else if (kind === 'case-only rename') {
      git('config', 'core.ignorecase', 'true');
      fs.renameSync(path.join(root, '.hooks/post-checkout'), path.join(root, '.hooks/POST-checkout'));
    } else write(path.join(root, 'sub/.GITIGNORE'), '*\n');
    expect(git('status', '--porcelain', '--untracked-files=no')).toBe('');
    expect(bootstrapClone(initial).stdout).toContain('code=CLONE_FOLDER_EXISTS');
    result(run(), 'UPDATE_ROLLBACK_INCOMPLETE', 20);
    expect(git('rev-parse', 'HEAD')).toBe(initial);
    const saved = read(path.join(state, 'INSTALL-WITH-CLAUDE.md'));
    expect(saved).toContain(`sha: ${initial}\n`);
    expect(saved).toContain(`pending-sha: ${latest}\n`);
    expect(fs.existsSync(path.join(state, 'update.pending-pin'))).toBe(true);
    expect(fs.existsSync(path.join(state, 'install-state.json'))).toBe(false);
  });
  it('refuses rollback publication when S bootstrap differs from the old saved hash', () => {
    const saved = path.join(state, 'INSTALL-WITH-CLAUDE.md');
    write(saved, read(saved).replace(/[a-f0-9]{64}  install\/mac\/bootstrap.sh/, '0'.repeat(64) + '  install/mac/bootstrap.sh'));
    write(path.join(state, 'install-state.json'), '{invalid');
    result(run(), 'UPDATE_ROLLBACK_INCOMPLETE', 20);
    expect(git('rev-parse', 'HEAD')).toBe(initial);
    expect(read(saved)).toContain(`pending-sha: ${latest}\n`);
    expect(fs.existsSync(path.join(state, 'update.pending-pin'))).toBe(true);
  });
  it.each([[1, false], [2, false], [1, true]] as const)('retries the S gate once after CLONE_FAILED (%s failures, timeout: %s)', async (failures, timeout) => {
    const trace = path.join(base, 's-gates');
    write(path.join(state, 'install-state.json'), '{invalid');
    if (timeout) env.CAMPAIGN_BOARD_VERIFY_SECONDS = '1';
    fakeGit(`if [[ "$*" == *"hash-object --no-filters --stdin-paths"* ]] && [ "$(/usr/bin/git -C ${quote(root)} rev-parse HEAD)" = ${quote(initial)} ]; then
  echo gate >> ${quote(trace)}
  if [ "$(/usr/bin/wc -l < ${quote(trace)})" -le ${failures} ]; then ${timeout ? '/usr/bin/touch ' + quote(trace + '.started') + '; /bin/sleep 3; /usr/bin/touch ' + quote(trace + '.survived') + ';' : ''} exit 2; fi
fi
exec /usr/bin/git "$@"`);
    result(run(), failures === 1 ? 'UPDATE_CHECKOUT_FAILED' : 'UPDATE_ROLLBACK_INCOMPLETE', 20);
    expect(read(trace).trim().split('\n')).toHaveLength(2);
    if (timeout) await assertNoGateSurvivor(trace + '.started', trace + '.survived');
    expect(git('rev-parse', 'HEAD')).toBe(initial);
    const saved = read(path.join(state, 'INSTALL-WITH-CLAUDE.md'));
    expect(saved).toContain(`sha: ${initial}\n`);
    expect(saved.includes(`pending-sha: ${latest}\n`)).toBe(failures === 2);
    expect(fs.existsSync(path.join(state, 'update.pending-pin'))).toBe(failures === 2);
  });
  it('detects a survivor left by incomplete gate cancellation', async () => {
    const started = path.join(base, 'survivor.started'), marker = path.join(base, 'survivor.marker');
    write(started, '');
    const survivor = spawn('/bin/bash', ['-c', '/bin/sleep 3; /usr/bin/touch "$1"', 'test', marker], { stdio: 'ignore' });
    children.push(survivor);
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    expect(fs.existsSync(marker)).toBe(true);
    await expect(assertNoGateSurvivor(started, marker)).rejects.toThrow();
    expect(fs.existsSync(marker)).toBe(true);
  });
  it('does not retry a non-retryable S gate answer', () => {
    const trace = path.join(base, 's-gates');
    write(path.join(state, 'install-state.json'), '{invalid');
    fakeGit(`if [[ "$*" == *"hash-object --no-filters --stdin-paths"* ]] && [ "$(/usr/bin/git -C ${quote(root)} rev-parse HEAD)" = ${quote(initial)} ]; then
  echo gate >> ${quote(trace)}
  /usr/bin/sed 's/./0/g'
  exit 0
fi
exec /usr/bin/git "$@"`);
    result(run(), 'UPDATE_ROLLBACK_INCOMPLETE', 20);
    expect(read(trace).trim().split('\n')).toHaveLength(1);
    expect(read(path.join(state, 'INSTALL-WITH-CLAUDE.md'))).toContain(`pending-sha: ${latest}\n`);
    expect(fs.existsSync(path.join(state, 'update.pending-pin'))).toBe(true);
  });
  it.each(['CLT_MISSING', 'CLONE_FAILED'])('keeps both pins when the real bootstrap returns %s', code => {
    if (code === 'CLT_MISSING') fs.rmSync(path.join(base, 'clt'), { recursive: true });
    else {
      env.CAMPAIGN_BOARD_VERIFY_SECONDS = '1';
      fakeGit('if [[ "$*" == *"hash-object --no-filters --stdin-paths"* ]]; then /bin/sleep 3; fi\nexec /usr/bin/git "$@"');
    }
    result(run(), 'UPDATE_ROLLBACK_INCOMPLETE', 20);
    expect(git('rev-parse', 'HEAD')).toBe(initial);
    expect(read(path.join(state, 'INSTALL-WITH-CLAUDE.md'))).toContain(`pending-sha: ${latest}\n`);
    expect(fs.existsSync(path.join(state, 'update.pending-pin'))).toBe(true);
    expect(fs.existsSync(path.join(state, 'install-state.json'))).toBe(false);
  });
  it('accepts ordinary content ignored by verified tracked rules', () => {
    const ignored = { 'node_modules/local-package/index.js': 'module.exports = {};\n', '.env.local': 'PREVIEW_PORT=4322\n', 'runs/private/run.json': '{}' };
    for (const [name, contents] of Object.entries(ignored)) write(path.join(root, name), contents);
    result(run(), 'UPDATE_OK');
    expect(git('rev-parse', 'HEAD')).toBe(latest);
    for (const [name, contents] of Object.entries(ignored)) expect(read(path.join(root, name))).toBe(contents);
    expect(bootstrapClone(latest).stdout).toContain('code=CLONE_PRESENT');
    expect(fs.existsSync(path.join(state, 'update.pending-pin'))).toBe(false);
  });
  it.each(['symlink', 'hardlink'])('refuses an unsafe saved guide (%s) before checkout', kind => {
    const saved = path.join(state, 'INSTALL-WITH-CLAUDE.md'), keep = path.join(base, 'keep');
    fs.renameSync(saved, keep);
    if (kind === 'symlink') fs.symlinkSync(keep, saved); else fs.linkSync(keep, saved);
    const before = read(keep);
    result(run(), 'UPDATE_PIN_FAILED', 20);
    expect(git('rev-parse', 'HEAD')).toBe(initial); expect(read(keep)).toBe(before);
  });
  it('restores the original saved copy when release recording fails after publication', () => {
    const saved = read(path.join(state, 'INSTALL-WITH-CLAUDE.md'));
    write(path.join(state, 'install-state.json'), '{invalid');
    result(run(), 'UPDATE_CHECKOUT_FAILED', 20);
    expect(git('rev-parse', 'HEAD')).toBe(initial);
    expect(read(path.join(state, 'INSTALL-WITH-CLAUDE.md'))).toBe(saved);
    expect(read(path.join(state, 'install-state.json'))).toBe('{invalid');
    expect(bootstrapClone(initial).stdout).toContain('code=CLONE_PRESENT');
    expect(fs.existsSync(path.join(state, 'update.pending-pin'))).toBe(false);
  });
  it('rejects a tampered target guide and leaves HEAD, saved guide and release state unchanged', () => {
    git('checkout', '--detach', latest);
    fs.appendFileSync(path.join(root, 'INSTALL-WITH-CLAUDE.md'), '\ntampered\n');
    git('add', '.'); git('commit', '-m', 'tampered guide');
    git('push', 'origin', 'HEAD:refs/tags/mac-v2.0.0'); git('checkout', '--detach', initial);
    const saved = read(path.join(state, 'INSTALL-WITH-CLAUDE.md'));
    const record = JSON.stringify({ boardRoot: root, releaseCommit: initial, completedSteps: [] });
    write(path.join(state, 'install-state.json'), record);
    result(run(), 'UPDATE_PIN_FAILED', 20);
    expect(git('rev-parse', 'HEAD')).toBe(initial);
    expect(read(path.join(state, 'INSTALL-WITH-CLAUDE.md'))).toBe(saved);
    expect(read(path.join(state, 'install-state.json'))).toBe(record);
  });
  it.each(['before-checkout', 'before-publish', 'after-publish'])('recovers a killed update at %s without a downgrade', async point => {
    const hook = path.join(base, 'pin-pause');
    env.CAMPAIGN_BOARD_UPDATE_PAUSE = hook; env.CAMPAIGN_BOARD_UPDATE_POINT = point;
    const done = runAsync(); await waitFor(hook + '.ready');
    const saved = read(path.join(state, 'INSTALL-WITH-CLAUDE.md'));
    expect(saved).toContain(point === 'after-publish' ? `sha: ${latest}\n` : `pending-sha: ${latest}\n`);
    // The saved guide authorizes this explicit pin, never a checkout/state claim.
    if (point === 'before-checkout') expect(bootstrapClone(latest).stdout).toContain('code=CLONE_FOLDER_EXISTS');
    const resumeSha = point === 'before-checkout' ? initial : latest;
    expect(bootstrapClone(resumeSha).stdout).toContain('code=CLONE_PRESENT');
    process.kill(-children[children.length - 1].pid!, 'SIGKILL'); await done;
    delete env.CAMPAIGN_BOARD_UPDATE_PAUSE; delete env.CAMPAIGN_BOARD_UPDATE_POINT;
    result(run(), 'UPDATE_OK');
    expect(git('rev-parse', 'HEAD')).toBe(latest);
    expect(read(path.join(state, 'INSTALL-WITH-CLAUDE.md'))).toContain(`sha: ${latest}\n`);
    expect(bootstrapClone(latest).stdout).toContain('code=CLONE_PRESENT');
    expect(fs.existsSync(path.join(state, 'update.pending-pin'))).toBe(false);
  });
  it('strictly parses bootstrap results and strips production environment and descriptors', () => {
    // Unit-test the subprocess boundary; release tests above execute real commit bootstraps.
    const success = '@@board step=bootstrap-clone status=skip code=CLONE_PRESENT';
    const cases: [string, number, boolean][] = [
      ['message\n' + success + '\n', 0, true],
      [success + '\n', 20, false],
      [success.replace('bootstrap-clone', 'bootstrap-check'), 0, false],
      [success.replace('status=skip', 'status=ok'), 0, false],
      [success.replace('CLONE_PRESENT', 'CLONE_OK'), 0, false],
      [success + ' extra=value', 0, false],
      [success + '\ntrailing output', 0, false],
      [success + '\n' + success, 0, false],
      ['', 0, false],
    ];
    const staged = path.join(base, 'boundary-bootstrap.sh');
    const productionEnv: NodeJS.ProcessEnv = { ...env, UNTRUSTED_VALUE: 'inherited' }; delete productionEnv.CAMPAIGN_BOARD_TEST;
    for (const [output, exit, accepted] of cases) {
      write(staged, `#!/bin/bash
[ "$PATH" = /usr/bin:/bin:/usr/sbin:/sbin ] || exit 8
[ -z "\${HOME-}\${CAMPAIGN_BOARD_TEST-}\${CAMPAIGN_BOARD_DSCL-}\${CAMPAIGN_BOARD_GIT-}\${UNTRUSTED_VALUE-}" ] || exit 8
[ "$1:$2:$3" = 'example/board:${initial}:clone' ] || exit 8
/usr/bin/perl -e 'for (3..6) { exit 8 if open(my $f, "<&", $_); }' || exit 8
printf '%s' ${quote(output)}
exit ${exit}
`);
      const r = spawnSync('/bin/bash', ['-uc', `
        cb_board_root=$1; source "$1/install/lib/update.sh"
        cb_board_root=$2; cb_account_home=$3
        cb_update_pin() { printf 'example/board\\n'; }
        exec 3>/dev/null 4>/dev/null 5>/dev/null 6>/dev/null
        cb_update_verify "$4" "$5"
      `, 'test', repo, root, home, initial, staged], { env: productionEnv, encoding: 'utf8' });
      expect(r.status, output + r.stderr).toBe(accepted ? 0 : 1);
    }
  });
  it('stages the update pin under system Bash nounset with CAMPAIGN_BOARD_TEST unset', () => {
    fs.chmodSync(state, 0o700);
    const productionEnv = { ...env }; delete productionEnv.CAMPAIGN_BOARD_TEST;
    const r = spawnSync('/bin/bash', ['-uc', `
      cb_board_root=$1; cb_state=$2; cb_target=$3
      source "$1/install/lib/update.sh"
      cb_update_pin_source=$(/bin/cat "$1/install/lib/update-pin.pl")
      cb_update_git() { /usr/bin/git --no-replace-objects -C "$cb_board_root" "$@"; }
      cb_update_stage_pin; rc=$?
      printf 'returned=%s\\n' "$rc"
      [ "$rc" -eq 0 ] && [ -f "$cb_pin_dir/saved.md" ]
    `, 'test', root, state, latest], { env: productionEnv, encoding: 'utf8' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('returned=0');
  });
  async function paused(point: string) {
    const hook = path.join(base, 'pause-' + point + '-' + children.length);
    env.CAMPAIGN_BOARD_UPDATE_PAUSE = hook; env.CAMPAIGN_BOARD_UPDATE_POINT = point;
    const done = runAsync(); await waitFor(hook + '.ready');
    return { hook, done, child: children[children.length - 1] };
  }
  async function killPaused(pause: Awaited<ReturnType<typeof paused>>) {
    process.kill(-pause.child.pid!, 'SIGKILL'); await pause.done;
    delete env.CAMPAIGN_BOARD_UPDATE_PAUSE; delete env.CAMPAIGN_BOARD_UPDATE_POINT;
  }
  it.each(['before-recovery-guide', 'after-rollback'])('republishes recovery after interruption at %s before a resumed checkout', async point => {
    if (point === 'after-rollback') write(path.join(state, 'install-state.json'), '{invalid');
    const first = await paused(point);
    expect(git('rev-parse', 'HEAD')).toBe(initial);
    expect(read(path.join(state, 'INSTALL-WITH-CLAUDE.md'))).not.toContain('pending-sha:');
    expect(fs.existsSync(path.join(state, 'update.pending-pin'))).toBe(true);
    await killPaused(first);
    if (point === 'after-rollback') fs.rmSync(path.join(state, 'install-state.json'));
    const second = await paused('before-publish');
    expect(git('rev-parse', 'HEAD')).toBe(latest);
    expect(read(path.join(state, 'INSTALL-WITH-CLAUDE.md'))).toContain(`pending-sha: ${latest}\n`);
    expect(bootstrapClone(latest).stdout).toContain('code=CLONE_PRESENT');
    await killPaused(second);
    result(run(), 'UPDATE_OK'); expect(git('rev-parse', 'HEAD')).toBe(latest);
  });
  it.each(['before-rollback', 'after-rollback-checkout'])('keeps both pins across killed rollback at %s', async point => {
    write(path.join(state, 'install-state.json'), '{invalid');
    const pause = await paused(point);
    const saved = read(path.join(state, 'INSTALL-WITH-CLAUDE.md'));
    expect(saved).toContain(`sha: ${initial}\n`);
    expect(saved).toContain(`pending-sha: ${latest}\n`);
    await killPaused(pause);
    // Complete the rollback checkout to exercise S with the already saved guide.
    if (point === 'before-rollback') git('checkout', '--detach', initial);
    expect(bootstrapClone(initial).stdout).toContain('code=CLONE_PRESENT');
    fs.rmSync(path.join(state, 'install-state.json'));
    result(run(), 'UPDATE_OK'); expect(git('rev-parse', 'HEAD')).toBe(latest);
  });
  it.each(['after-publish', 'after-rollback-checkout'])('preserves a usable guide when rollback publication fails at %s', async point => {
    write(path.join(state, 'install-state.json'), '{invalid');
    const pause = await paused(point);
    const before = read(path.join(state, 'INSTALL-WITH-CLAUDE.md'));
    fs.chmodSync(state, 0o500); write(pause.hook + '.resume', '');
    try { result(await pause.done, 'UPDATE_PIN_FAILED', 20); }
    finally { fs.chmodSync(state, 0o700); }
    expect(read(path.join(state, 'INSTALL-WITH-CLAUDE.md'))).toBe(before);
    const expected = point === 'after-publish' ? latest : initial;
    expect(git('rev-parse', 'HEAD')).toBe(expected);
    expect(bootstrapClone(expected).stdout).toContain('code=CLONE_PRESENT');
    delete env.CAMPAIGN_BOARD_UPDATE_PAUSE; delete env.CAMPAIGN_BOARD_UPDATE_POINT;
    fs.rmSync(path.join(state, 'install-state.json')); result(run(), 'UPDATE_OK');
  });
  it.each(['restage', 'publish', 'record'])('keeps recorded T and its guide when recovery fails at %s', async failure => {
    await killPaused(await paused('after-record'));
    const saved = read(path.join(state, 'INSTALL-WITH-CLAUDE.md'));
    const record = read(path.join(state, 'install-state.json'));
    const journal = read(path.join(state, 'update.pending-pin'));
    if (failure === 'restage') {
      fakeGit('for arg in "$@"; do [ "$arg" != show ] || exit 1; done\nexec /usr/bin/git "$@"');
      result(run(), 'UPDATE_PIN_FAILED', 20);
    } else {
      const pause = await paused(failure === 'publish' ? 'before-publish' : 'after-publish');
      if (failure === 'publish') fs.chmodSync(state, 0o500);
      else {
        fs.renameSync(path.join(state, 'install-state.json'), path.join(base, 'record-copy'));
        fs.symlinkSync(path.join(base, 'record-copy'), path.join(state, 'install-state.json'));
      }
      write(pause.hook + '.resume', '');
      try { result(await pause.done, failure === 'publish' ? 'UPDATE_PIN_FAILED' : 'UPDATE_CHECKOUT_FAILED', 20); }
      finally { fs.chmodSync(state, 0o700); }
    }
    expect(git('rev-parse', 'HEAD')).toBe(latest);
    expect(read(path.join(state, 'INSTALL-WITH-CLAUDE.md'))).toBe(saved);
    expect(read(path.join(state, 'install-state.json'))).toBe(record);
    expect(read(path.join(state, 'update.pending-pin'))).toBe(journal);
    delete env.CAMPAIGN_BOARD_GIT;
    delete env.CAMPAIGN_BOARD_UPDATE_PAUSE; delete env.CAMPAIGN_BOARD_UPDATE_POINT;
    if (failure === 'record') {
      fs.rmSync(path.join(state, 'install-state.json'));
      fs.renameSync(path.join(base, 'record-copy'), path.join(state, 'install-state.json'));
    }
    result(run(), 'UPDATE_OK');
    expect(fs.existsSync(path.join(state, 'update.pending-pin'))).toBe(false);
  });
  it('reports success and notes when journal cleanup fails after recording', async () => {
    const pause = await paused('after-record');
    fs.chmodSync(state, 0o500); write(pause.hook + '.resume', '');
    try { result(await pause.done, 'UPDATE_OK'); }
    finally { fs.chmodSync(state, 0o700); }
    expect(JSON.parse(read(path.join(state, 'install-state.json'))).releaseCommit).toBe(latest);
    expect(read(path.join(state, 'phases/update.notes'))).toContain('update.version name=mac-v1.10.0');
    expect(read(path.join(state, 'phases/update.notes'))).toContain('update.next');
    expect(read(path.join(state, 'logs/update-git.log'))).toContain('journal cleanup failed');
    expect(fs.existsSync(path.join(state, 'update.pending-pin'))).toBe(true);
    delete env.CAMPAIGN_BOARD_UPDATE_PAUSE; delete env.CAMPAIGN_BOARD_UPDATE_POINT;
    result(run(), 'UPDATE_OK'); expect(fs.existsSync(path.join(state, 'update.pending-pin'))).toBe(false);
  });
  it.each(['target', 'ancestry'])('rejects a self-consistent journal with invalid release %s without changing HEAD or guide', async kind => {
    const pause = await paused('before-checkout'); await killPaused(pause);
    const journalFile = path.join(state, 'update.pending-pin'), journal = JSON.parse(read(journalFile));
    if (kind === 'target') {
      // Same verified guide/bootstrap tree, but this commit was never fetched as a release.
      const forged = git('commit-tree', git('rev-parse', latest + '^{tree}'), '-p', latest, '-m', 'local only');
      const folder = path.join(state, journal.dir);
      for (const name of ['saved.md', 'recovery.md']) {
        const body = read(path.join(folder, name)).replaceAll(latest, forged);
        write(path.join(folder, name), body); journal[name] = createHash('sha256').update(body).digest('hex');
      }
      journal.target = forged;
      write(path.join(state, 'INSTALL-WITH-CLAUDE.md'), read(path.join(folder, 'recovery.md')));
    } else {
      // Both pins resolve locally and the target release ref matches, but S is not an ancestor.
      const unrelated = git('commit-tree', git('rev-parse', initial + '^{tree}'), '-m', 'unrelated');
      journal.previous = unrelated; git('checkout', '--detach', unrelated);
    }
    write(journalFile, JSON.stringify(journal));
    const before = read(path.join(state, 'INSTALL-WITH-CLAUDE.md')), head = git('rev-parse', 'HEAD');
    result(run(), 'UPDATE_PIN_FAILED', 20);
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(read(path.join(state, 'INSTALL-WITH-CLAUDE.md'))).toBe(before);
  });
  it.each(['missing-heading', 'pending-without-journal'])('rejects an old guide with %s before checkout', kind => {
    const file = path.join(state, 'INSTALL-WITH-CLAUDE.md');
    const before = kind === 'missing-heading' ? read(file).replace('## Interrupted update recovery', '## Old recovery') :
      read(file).replace('<!-- END MAC ENTRY SHA256 -->', `pending-sha: ${latest}\npending-bootstrap-sha256: ${'a'.repeat(64)}\n<!-- END MAC ENTRY SHA256 -->`);
    write(file, before); result(run(), 'UPDATE_PIN_FAILED', 20);
    expect(read(file)).toBe(before); expect(git('rev-parse', 'HEAD')).toBe(initial);
    expect(fs.existsSync(path.join(state, 'update.pending-pin'))).toBe(false);
  });
  it('refuses a checkout interrupted with HEAD at S and partially changed tracked files', async () => {
    const pause = await paused('before-checkout'); await killPaused(pause);
    write(path.join(root, 'payload'), 'latest');
    expect(bootstrapClone(initial).stdout).not.toContain('code=CLONE_PRESENT');
    expect(bootstrapClone(latest).stdout).not.toContain('code=CLONE_PRESENT');
    result(run(), 'UPDATE_LOCAL_CHANGES', 10); expect(git('rev-parse', 'HEAD')).toBe(initial);
  });
  it('preserves the stopped notice across a killed update and a new worker attempt', async () => {
    await server();
    const hook = path.join(base, 'pin-pause');
    env.CAMPAIGN_BOARD_UPDATE_PAUSE = hook; env.CAMPAIGN_BOARD_UPDATE_POINT = 'before-publish';
    const done = runAsync(); await waitFor(hook + '.ready');
    process.kill(-children[children.length - 1].pid!, 'SIGKILL'); await done;
    delete env.CAMPAIGN_BOARD_UPDATE_PAUSE; delete env.CAMPAIGN_BOARD_UPDATE_POINT;
    fs.rmSync(path.join(state, 'phases/update.notes'));
    result(run(), 'UPDATE_OK');
    expect(read(path.join(state, 'phases/update.notes'))).toContain('update.stopped');
  });
  it('releases the launcher startup lock before the server lock after publication', () => {
    const tail = read(path.join(repo, 'install/mac/launcher.template.sh')).split('cb_server_data server-write')[1];
    expect(tail.indexOf('exec 3>&-')).toBeLessThan(tail.indexOf('exec 6>&-'));
  });
  it('starts update through the Mac worker launcher', async () => {
    env.CAMPAIGN_BOARD_LAUNCHCTL = path.join(repo, 'tests/install/fixtures/fake-launchctl.sh');
    env.CAMPAIGN_BOARD_WAIT_POLL = '0.1';
    const started = spawnSync('/bin/bash', [path.join(root, 'board.sh'), 'start', 'update'], { env, encoding: 'utf8', timeout: 60000 });
    expect(started.error).toBeUndefined(); expect([0, 30], started.stdout + started.stderr).toContain(started.status);
    const waited = spawnSync('/bin/bash', [path.join(root, 'board.sh'), 'wait', 'update'], { env, encoding: 'utf8', timeout: 60000 });
    result(waited, 'UPDATE_OK'); expect(git('rev-parse', 'HEAD')).toBe(latest);
    const deadline = Date.now() + 5000;
    while (fs.readdirSync(path.join(state, 'fake-active')).length && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
    expect(fs.readdirSync(path.join(state, 'fake-active'))).toEqual([]);
  });
  it('records the new release and next steps without retaining the old completion identity', () => {
    write(path.join(state, 'install-state.json'), JSON.stringify({ boardRoot: root, releaseCommit: initial, completedSteps: [{ step: 'deps', completedAt: '2026-01-01T00:00:00Z' }] }));
    result(run(), 'UPDATE_OK');
    const record = JSON.parse(read(path.join(state, 'install-state.json')));
    expect(record.releaseCommit).toBe(latest); expect(record.completedSteps.map((s: { step: string }) => s.step)).toEqual(['update']);
    expect(read(path.join(state, 'phases/update.notes'))).toContain('update.version name=mac-v1.10.0');
    expect(read(path.join(state, 'phases/update.notes'))).toContain('update.next');
    expect(git('tag', '--list', 'win-*')).toBe(''); expect(git('tag', '--list', 'v*')).toBe('');
    result(run(), 'UPDATE_CURRENT'); expect(git('rev-parse', 'HEAD')).toBe(latest);
  });
  it('refuses tracked changes with only a file count, preserving the tree', () => {
    write(path.join(root, 'payload'), 'private changes'); git('mv', 'payload', 'private-name');
    const before = digest(); result(run(), 'UPDATE_LOCAL_CHANGES', 10);
    expect(digest()).toBe(before); expect(git('rev-parse', 'HEAD')).toBe(initial);
    const notes = read(path.join(state, 'phases/update.notes')); expect(notes).toContain('update.changes count=1'); expect(notes).not.toMatch(/private/);
    expect(git('tag')).toBe('');
  });
  it('preserves untracked files while refusing to verify the checkout', () => {
    write(path.join(root, 'buyer notes'), 'keep'); result(run(), 'UPDATE_ROLLBACK_INCOMPLETE', 20);
    expect(read(path.join(root, 'buyer notes'))).toBe('keep');
    expect(git('rev-parse', 'HEAD')).toBe(initial);
    expect(fs.existsSync(path.join(state, 'update.pending-pin'))).toBe(true);
  });
  it.each(['https://example.com/owner/repo', 'https://github.com/owner/repo/extra', 'https://github.com@evil.test/owner/repo', 'git@github.com:owner/repo', 'https://github.com/owner/repo?x=1', 'https://github@com/owner/repo', 'https://github/com/owner/repo', 'https://githubXcom/owner/repo', 'https://github.com/owner/.', 'https://github.com/owner/..'])('rejects origin %s before fetching', origin => {
    const capture = path.join(base, 'fetch-ran');
    fakeGit('for arg in "$@"; do if [ "$arg" = fetch ]; then /usr/bin/touch ' + quote(capture) + '; exit 1; fi; done\nexec /usr/bin/git "$@"');
    git('remote', 'set-url', 'origin', origin); result(run(), 'UPDATE_NOT_A_RELEASE', 20); expect(git('tag')).toBe('');
    expect(fs.existsSync(capture)).toBe(false);
  });
  it('requires the explicit test gate for file origins', () => {
    delete env.CAMPAIGN_BOARD_UPDATE_FILE_ORIGIN; result(run(), 'UPDATE_NOT_A_RELEASE', 20);
    env.CAMPAIGN_BOARD_UPDATE_FILE_ORIGIN = 'file://' + remote; delete env.CAMPAIGN_BOARD_TEST;
    // Account database reads are unavailable in the sandbox. Supply only that
    // value while exercising the production transport gate without TEST=1.
    const r = spawnSync('/bin/bash', ['-c', 'cb_board_root=$1; source "$1/install/lib/update.sh"; cb_tools_account_home() { printf "%s\\n" ' + quote(home) + '; }; cb_update_run', 'test', root], { env, encoding: 'utf8' });
    result(r, 'UPDATE_NOT_A_RELEASE', 20);
  });
  it('rejects an origin rewritten to another transport', () => {
    git('config', 'url.file:///other.insteadOf', 'file://' + remote); result(run(), 'UPDATE_GIT_CONFIG', 10);
  });
  it('reports failed fetch without moving HEAD', () => {
    fs.rmSync(remote, { recursive: true }); result(run(), 'UPDATE_FETCH_FAILED', 20); expect(git('rev-parse', 'HEAD')).toBe(initial);
  });
  it.each(['https://github.com/owner/repo', 'https://github.com/owner/repo.git'])('accepts the release origin shape %s', origin => {
    git('remote', 'set-url', 'origin', origin);
    fakeGit('for arg in "$@"; do [ "$arg" != fetch ] || exit 1; done\nexec /usr/bin/git "$@"');
    result(run(), 'UPDATE_FETCH_FAILED', 20);
  });
  it('skips when no valid lane release is available', () => {
    for (const tag of ['mac-v1.0.0', 'mac-v1.2.0', 'mac-v1.10.0']) git('--git-dir=' + remote, 'tag', '-d', tag);
    result(run(), 'UPDATE_CURRENT'); expect(git('rev-parse', 'HEAD')).toBe(initial);
  });
  it('disables hooks and inherited git configuration while forwarding saved CA values', () => {
    const sentinel = path.join(base, 'hook-ran'), capture = path.join(base, 'git-env');
    write(path.join(root, '.git/hooks/post-checkout'), '#!/bin/bash\ntouch ' + quote(sentinel) + '\n', 0o700);
    write(path.join(home, '.gitconfig'), '[url "file:///wrong"]\n\tinsteadOf = file://\n');
    write(path.join(state, 'env'), 'export SSL_CERT_FILE=' + quote(path.join(base, 'ca.pem')) + '\nexport CURL_CA_BUNDLE=' + quote(path.join(base, 'ca.pem')) + '\n');
    env.GIT_DIR = '/wrong'; env.GIT_CONFIG_COUNT = '1'; env.GIT_CONFIG_KEY_0 = 'core.hooksPath'; env.GIT_CONFIG_VALUE_0 = '/wrong'; env.GIT_SSL_NO_VERIFY = '1'; env.PRIVATE_TOKEN = 'secret';
    // Capture the network fetch, not the later bootstrap's isolated read-only Git calls.
    fakeGit('for arg in "$@"; do if [ "$arg" = fetch ]; then /usr/bin/env > ' + quote(capture) + '; fi; done\nprintf "%s\\n" "$@" >> ' + quote(capture + '-args') + '\nexec /usr/bin/git "$@"');
    result(run(), 'UPDATE_OK'); expect(fs.existsSync(sentinel)).toBe(false);
    const clean = read(capture); expect(clean).toContain('HOME=' + home); expect(clean).toContain('SSL_CERT_FILE=' + path.join(base, 'ca.pem'));
    expect(clean).not.toMatch(/PRIVATE_TOKEN|GIT_SSL_NO_VERIFY|GIT_CONFIG_COUNT|GIT_DIR=/);
    expect(clean).toContain('CURL_SSL_BACKEND=secure-transport'); expect(clean).toContain('GIT_NO_REPLACE_OBJECTS=1');
    const args = read(capture + '-args');
    for (const flag of ['core.hooksPath=/dev/null', 'protocol.allow=never', 'protocol.https.allow=always', 'credential.helper=', 'fetch.fsckObjects=true', 'fetch\n--no-tags\n--prune\n--refmap=\norigin\n+refs/tags/mac-v*:refs/campaign-board/release/mac-v*', '--no-replace-objects', 'core.fsmonitor=false', 'core.askPass=', 'http.sslVerify=true', 'http.proxy=', 'http.curloptResolve=', 'http.followRedirects=false', 'core.alternateRefsCommand=', 'core.attributesFile=/dev/null', 'maintenance.auto=false', 'gc.auto=0']) expect(args).toContain(flag);
  });
  it('does not execute a fetched hook enabled by local configuration', () => {
    git('config', 'core.hooksPath', '.hooks'); result(run(), 'UPDATE_GIT_CONFIG', 10);
    expect(fs.existsSync(path.join(home, 'hook-ran'))).toBe(false);
  });
  it.each(['content', 'mode', 'hidden content'])('retains both pins and the journal after checkout partially writes %s before failing', kind => {
    const marker = path.join(base, 'failed');
    if (kind === 'mode') git('config', 'core.filemode', 'false');
    if (kind === 'hidden content') git('update-index', '--assume-unchanged', 'payload');
    const mutation = kind === 'mode' ? '/bin/chmod 700 ' : 'printf partial > ';
    fakeGit('if [[ "$*" == *"checkout --detach"* ]] && [ ! -e ' + quote(marker) + ' ]; then\n ' +
      mutation + quote(path.join(root, 'payload')) + '\n /usr/bin/touch ' + quote(marker) + '\n exit 1\nfi\nexec /usr/bin/git "$@"');
    const r = run();
    result(r, 'UPDATE_ROLLBACK_INCOMPLETE', 20);
    expect(r.stdout).toContain('צריך לעצור ולפנות לתמיכה');
    expect(git('rev-parse', 'HEAD')).toBe(initial);
    const saved = read(path.join(state, 'INSTALL-WITH-CLAUDE.md'));
    expect(saved).toContain(`sha: ${initial}\n`);
    expect(saved).toContain(`pending-sha: ${latest}\n`);
    expect(fs.existsSync(path.join(state, 'update.pending-pin'))).toBe(true);
  });
  it('rolls back a partially completed checkout', () => {
    const marker = path.join(base, 'failed');
    const record = JSON.stringify({ boardRoot: root, releaseCommit: initial, completedSteps: [] });
    write(path.join(state, 'install-state.json'), record);
    fakeGit('if [[ "$*" == *"checkout --detach"* ]] && [ ! -e ' + quote(marker) + ' ]; then\n /usr/bin/git "$@" || exit $?\n /usr/bin/touch ' + quote(marker) + '\n exit 1\nfi\nexec /usr/bin/git "$@"');
    result(run(), 'UPDATE_CHECKOUT_FAILED', 20); expect(git('rev-parse', 'HEAD')).toBe(initial); expect(git('status', '--porcelain', '--untracked-files=no')).toBe('');
    expect(read(path.join(state, 'install-state.json'))).toBe(record);
    expect(read(path.join(state, 'logs/update-git.log'))).toContain('rollback verified');
  });
  it('refuses an active run and leaves the verified server alive', async () => {
    const child = await server(), data = path.join(home, 'data');
    write(path.join(root, '.env.local'), 'CAMPAIGN_COUNCIL_DATA_DIR=' + JSON.stringify(data) + '\n');
    write(path.join(data, 'runs/private/run.json'), JSON.stringify({ stages: [{ status: 'running' }] }));
    result(run(), 'UPDATE_RUN_ACTIVE', 10); expect(() => process.kill(child.pid!, 0)).not.toThrow(); expect(git('tag')).toBe('');
  });
  it('stops an idle verified server and records the reopen notice', async () => {
    const child = await server(); result(await runAsync(), 'UPDATE_OK');
    await new Promise(r => setTimeout(r, 50)); expect(child.signalCode).toBe('SIGTERM');
    expect(fs.existsSync(path.join(state, 'server.json'))).toBe(false);
    expect(read(path.join(state, 'phases/update.notes'))).toContain('update.stopped');
  });
  it('does not signal a reused pid', async () => {
    const child = await server('not the same identity'); result(run(), 'UPDATE_OK'); expect(() => process.kill(child.pid!, 0)).not.toThrow();
  });
  it.each([0, 1, 2])('uses the shared stop and port probe after TERM is ignored (probe=%s)', async probe => {
    env.CAMPAIGN_BOARD_TEST_PORT_RESULT = String(probe);
    const child = await server(undefined, true);
    const before = read(path.join(state, 'server.json'));
    result(await runAsync(), probe === 0 ? 'UPDATE_OK' : probe === 1 ? 'UPDATE_STOP_FAILED' : 'PROTOCOL_ERROR', probe === 0 ? 0 : 20);
    expect(child.signalCode).toBe('SIGKILL');
    expect(fs.existsSync(path.join(home, 'port-probed'))).toBe(true);
    if (probe === 0) expect(fs.existsSync(path.join(state, 'server.json'))).toBe(false);
    else {
      expect(read(path.join(state, 'server.json'))).toBe(before);
      expect(git('rev-parse', 'HEAD')).toBe(initial);
      expect(git('tag')).toBe('');
    }
  });
  it('refuses update during uninstall even after the maintenance lock is unlinked', async () => {
    const hook = path.join(base, 'uninstall-pause');
    const child = spawn('/bin/bash', [path.join(root, 'board.sh'), 'uninstall', '--yes'], {
      env: { ...env, CAMPAIGN_BOARD_LAUNCHCTL: '/usr/bin/true', CAMPAIGN_BOARD_OPS_PAUSE: hook, CAMPAIGN_BOARD_OPS_POINT: 'state-lock-unlinked' },
      stdio: 'ignore',
    });
    children.push(child);
    const done = new Promise(resolve => child.once('close', resolve));
    await waitFor(hook + '.ready');
    expect(fs.existsSync(path.join(state, 'maintenance.lock'))).toBe(false);
    result(run(), 'UNINSTALL_IN_PROGRESS', 10);
    for (const command of ['start', 'wait', 'status']) {
      result(spawnSync('/bin/bash', [path.join(root, 'board.sh'), command, 'update'], { env, encoding: 'utf8' }), 'UNINSTALL_IN_PROGRESS', 10);
    }
    expect(fs.existsSync(path.join(state, 'maintenance.lock'))).toBe(false);
    expect(fs.existsSync(path.join(state, 'logs'))).toBe(false);
    expect(git('rev-parse', 'HEAD')).toBe(initial);
    write(hook + '.resume', ''); await done;
    expect(child.exitCode).toBe(0);
  });
  it('holds maintenance locks during fetch while leaving the server lock available', async () => {
    const hook = path.join(base, 'fetch-pause');
    fakeGit('for arg in "$@"; do if [ "$arg" = fetch ]; then\n /usr/bin/touch ' + quote(hook + '.ready') + '\n deadline=$((SECONDS + 60))\n while [ ! -f ' + quote(hook + '.resume') + ' ]; do [ "$SECONDS" -lt "$deadline" ] || exit 1; /bin/sleep 0.02; done\nfi; done\nexec /usr/bin/git "$@"');
    const done = runAsync(); await waitFor(hook + '.ready');
    // Direct step execution has no worker lock, so this proves the gate itself.
    result(spawnSync('/bin/bash', [path.join(root, 'board.sh'), 'uninstall'], { env, encoding: 'utf8' }), 'UNINSTALL_BUSY', 10);
    write(path.join(state, 'server.lock'), '');
    expect(spawnSync('/usr/bin/perl', ['-MFcntl=:flock', '-e', 'open(my $f,"<",$ARGV[0]) or exit 2; exit(flock($f,LOCK_EX|LOCK_NB)?0:30)', path.join(state, 'server.lock')]).status).toBe(0);
    for (const file of [home, path.join(state, 'maintenance.lock')]) {
      const locked = spawnSync('/usr/bin/perl', ['-MFcntl=:flock', '-e', 'open(my $f,"<",$ARGV[0]) or exit 2; exit(flock($f,LOCK_EX|LOCK_NB)?0:30)', file]);
      expect(locked.status).toBe(30);
    }
    result(spawnSync('/bin/bash', [path.join(root, 'board.sh'), 'status', 'update'], { env, encoding: 'utf8' }), 'WORKER_LOST', 20);
    write(hook + '.resume', ''); result(await done, 'UPDATE_OK');
    for (const file of [home, path.join(state, 'maintenance.lock'), path.join(state, 'server.lock')]) {
      expect(spawnSync('/usr/bin/perl', ['-MFcntl=:flock', '-e', 'open(my $f,"<",$ARGV[0]) or exit 2; exit(flock($f,LOCK_EX|LOCK_NB)?0:30)', file]).status).toBe(0);
    }
  });
  it.each(['core.fsmonitor', 'core.askPass', 'filter.hostile.clean', 'filter.hostile.smudge', 'core.alternateRefsCommand'])('refuses command setting %s without running it', key => {
    const sentinel = path.join(base, 'config-ran'), script = path.join(base, 'hostile');
    write(script, '#!/bin/bash\n/usr/bin/touch ' + quote(sentinel) + '\n/bin/cat\n', 0o700);
    // The attribute is tracked in the fixture so status could invoke a filter.
    write(path.join(root, '.gitattributes'), 'payload filter=hostile\n');
    git('add', '.gitattributes'); git('commit', '-m', 'attributes');
    git('config', key, script);
    const before = digest(); result(run(), 'UPDATE_GIT_CONFIG', 10);
    expect(fs.existsSync(sentinel)).toBe(false); expect(digest()).toBe(before);
  });
  it.each([
    ['http.sslVerify', 'false'], ['http.proxy', 'http://127.0.0.1:9'],
    ['http.https://github.com/.followRedirects', 'true'], ['http.curloptResolve', 'github.com:443:127.0.0.1'],
    ['include.path', '/missing-config'], ['includeIf.gitdir:*/.path', '/missing-config'],
    ['core.attributesFile', '/tmp/attributes'], ['user.name', 'Buyer'],
  ])('refuses configuration %s before status or fetch', (key, value) => {
    git('config', key, value);
    const capture = path.join(base, 'calls');
    fakeGit('printf "%s\\n" "$*" >> ' + quote(capture) + '\nexec /usr/bin/git "$@"');
    result(run(), 'UPDATE_GIT_CONFIG', 10);
    expect(read(capture)).toContain('config --local --no-includes --name-only --list');
    expect(read(capture)).not.toMatch(/ (status|fetch|checkout) /);
    expect(git('rev-parse', 'HEAD')).toBe(initial);
  });
  it('lists worktree configuration without includes before refusing unsafe settings', () => {
    git('config', 'extensions.worktreeConfig', 'true');
    git('config', '--worktree', 'include.path', '/missing-config');
    const capture = path.join(base, 'calls');
    fakeGit('printf "%s\\n" "$*" >> ' + quote(capture) + '\nexec /usr/bin/git "$@"');
    result(run(), 'UPDATE_GIT_CONFIG', 10);
    expect(read(capture)).toContain('config --worktree --no-includes --name-only --list');
    expect(read(capture)).not.toMatch(/ (status|fetch|checkout) /);
  });
  it('ignores a replacement object for the release commit', () => {
    const other = git('--git-dir=' + remote, 'rev-parse', 'refs/tags/v9.9.9');
    git('replace', latest, other);
    result(run(), 'UPDATE_OK'); expect(git('rev-parse', 'HEAD')).toBe(latest);
    expect(read(path.join(root, 'payload'))).toBe('latest');
    expect(JSON.parse(read(path.join(state, 'install-state.json'))).releaseCommit).toBe(latest);
  });
  it.each([
    ['+refs/tags/mac-v1.0.0:refs/campaign-board/release/mac-v999.0.0'],
    ['+refs/tags/mac-v1.2.0-rc1:refs/campaign-board/release/mac-v999.0.0'],
    ['+refs/tags/mac-v*:refs/remotes/origin/mac-v*'],
    ['+refs/heads/*:refs/remotes/origin/*', '+refs/heads/*:refs/remotes/origin/*'],
    ['+refs/heads/*:refs/remotes/origin/*', ''],
    ['+refs/heads/*:refs/remotes/origin/*\n'],
    [''],
  ])('refuses noncanonical or repeated fetch mappings %j', (...values) => {
    git('config', '--unset-all', 'remote.origin.fetch');
    for (const value of values) git('config', '--add', 'remote.origin.fetch', value);
    git('checkout', '--detach', latest);
    const before = git('for-each-ref', '--format=%(refname) %(objectname)'), capture = path.join(base, 'calls');
    fakeGit('printf "%s\\n" "$*" >> ' + quote(capture) + '\nexec /usr/bin/git "$@"');
    result(run(), 'UPDATE_GIT_CONFIG', 10);
    expect(read(capture)).not.toMatch(/ (status|fetch|checkout) /);
    expect(git('rev-parse', 'HEAD')).toBe(latest);
    expect(git('for-each-ref', '--format=%(refname) %(objectname)')).toBe(before);
  });
  it.each(['mac-v1.0.0', 'mac-v1.2.0-rc1'])('suppresses opportunistic fetch mappings for %s independently of config validation', tag => {
    // Introduce mappings only inside the Git fetch child, after validation.
    fakeGit('for arg in "$@"; do if [ "$arg" = fetch ]; then exec /usr/bin/git -c ' + quote('remote.origin.fetch=+refs/tags/' + tag + ':refs/campaign-board/release/mac-v999.0.0') + ' -c ' + quote('remote.origin.fetch=+refs/tags/' + tag + ':refs/remotes/origin/injected') + ' "$@"; fi; done\nexec /usr/bin/git "$@"');
    git('checkout', '--detach', latest);
    const outside = () => git('for-each-ref', '--format=%(refname) %(objectname)').split('\n').filter(line => !line.startsWith('refs/campaign-board/release/'));
    const before = outside();
    result(run(), 'UPDATE_CURRENT');
    expect(git('rev-parse', 'HEAD')).toBe(latest);
    expect(outside()).toEqual(before);
    expect(git('for-each-ref', '--format=%(refname)', 'refs/campaign-board/release/')).not.toContain('mac-v999');
  });
  it('ignores a higher local-only tag and a shadowing ref', () => {
    const other = git('--git-dir=' + remote, 'rev-parse', 'refs/tags/v9.9.9');
    git('tag', 'mac-v999.0.0', other); git('update-ref', 'refs/mac-v1.10.0', other);
    result(run(), 'UPDATE_OK'); expect(git('rev-parse', 'HEAD')).toBe(latest);
    expect(read(path.join(root, 'payload'))).toBe('latest');
  });
  it('ignores a stale local tag at HEAD', () => {
    git('tag', 'mac-v999.0.0'); result(run(), 'UPDATE_OK'); expect(git('rev-parse', 'HEAD')).toBe(latest);
  });
  it('prunes stale private release refs before selecting a target', () => {
    git('update-ref', 'refs/campaign-board/release/mac-v999.0.0', initial);
    result(run(), 'UPDATE_OK'); expect(git('rev-parse', 'HEAD')).toBe(latest);
    expect(git('for-each-ref', '--format=%(refname)', 'refs/campaign-board/release/')).not.toContain('mac-v999');
  });
  it.each(['mac-v0999.0.0', 'mac-v999.01.0', 'mac-v999.0.01'])('ignores leading-zero release %s', tag => {
    git('--git-dir=' + remote, 'tag', tag, 'v9.9.9');
    result(run(), 'UPDATE_OK'); expect(git('rev-parse', 'HEAD')).toBe(latest);
  });
  it('refuses a divergent higher release from tagged S before stopping the board or writing a journal', async () => {
    git('checkout', '--orphan', 'divergent');
    write(path.join(root, 'payload'), 'divergent');
    git('add', '.'); git('commit', '-m', 'divergent release');
    git('push', 'origin', 'HEAD:refs/tags/mac-v2.0.0');
    git('checkout', '--detach', initial);
    const child = await server(), record = read(path.join(state, 'server.json'));
    const saved = read(path.join(state, 'INSTALL-WITH-CLAUDE.md'));
    const r = await runAsync();
    result(r, 'UPDATE_NOT_DESCENDANT', 10);
    expect(r.stdout).toContain('העדכון אינו זמין מהגרסה הזאת');
    expect(() => process.kill(child.pid!, 0)).not.toThrow();
    expect(read(path.join(state, 'server.json'))).toBe(record);
    expect(fs.existsSync(path.join(state, 'server.lock'))).toBe(false);
    expect(fs.existsSync(path.join(state, 'update.pending-pin'))).toBe(false);
    expect(read(path.join(state, 'INSTALL-WITH-CLAUDE.md'))).toBe(saved);
    expect(git('rev-parse', 'HEAD')).toBe(initial);
  });
  it('does not downgrade an untagged commit ahead of the latest release', () => {
    git('checkout', '--detach', latest); write(path.join(root, 'payload'), 'hotfix');
    git('add', 'payload'); git('commit', '-m', 'hotfix'); const before = git('rev-parse', 'HEAD');
    result(run(), 'UPDATE_NOT_DESCENDANT', 10); expect(git('rev-parse', 'HEAD')).toBe(before);
    expect(read(path.join(root, 'payload'))).toBe('hotfix');
  });
  it.each(['current', 'fetch', 'changes'])('leaves the board running on %s without taking its lock', async condition => {
    const child = await server(), record = read(path.join(state, 'server.json'));
    if (condition === 'current') git('checkout', '--detach', latest);
    if (condition === 'fetch') fs.rmSync(remote, { recursive: true });
    if (condition === 'changes') write(path.join(root, 'payload'), 'buyer changes');
    result(await runAsync(), condition === 'current' ? 'UPDATE_CURRENT' : condition === 'fetch' ? 'UPDATE_FETCH_FAILED' : 'UPDATE_LOCAL_CHANGES', condition === 'current' ? 0 : condition === 'fetch' ? 20 : 10);
    expect(() => process.kill(child.pid!, 0)).not.toThrow();
    expect(read(path.join(state, 'server.json'))).toBe(record);
    expect(fs.existsSync(path.join(state, 'server.lock'))).toBe(false);
  });
  it('rechecks tracked changes under the server lock after fetching', () => {
    fakeGit('for arg in "$@"; do if [ "$arg" = fetch ]; then printf changed > ' + quote(path.join(root, 'payload')) + '; fi; done\nexec /usr/bin/git "$@"');
    result(run(), 'UPDATE_LOCAL_CHANGES', 10); expect(git('rev-parse', 'HEAD')).toBe(initial);
    expect(read(path.join(root, 'payload'))).toBe('changed');
    expect(fs.existsSync(path.join(state, 'server.lock'))).toBe(true);
  });
  it.each(['deps', 'configure', 'python', 'browser'])('refuses checkout with a held %s phase lock', async step => {
    const lock = path.join(state, 'phases', step + '.lock'), ready = path.join(base, 'locked');
    write(lock, '');
    const child = spawn('/usr/bin/perl', ['-MFcntl=:flock', '-e', 'open(my $f,"<",$ARGV[0]) or die; flock($f,LOCK_EX) or die; open(my $r,">",$ARGV[1]) or die; close $r; sleep 60', lock, ready]); children.push(child);
    await waitFor(ready); result(run(), 'UPDATE_BUSY', 10); expect(git('rev-parse', 'HEAD')).toBe(initial);
    expect(fs.existsSync(path.join(state, 'server.lock'))).toBe(false);
  });
  it('refuses other step starts while the update start reservation is held exclusively', async () => {
    await holdLock('update-start.lock');
    env.CAMPAIGN_BOARD_LAUNCHCTL = path.join(repo, 'tests/install/fixtures/fake-launchctl.sh');
    for (const step of ['selftest', 'platform', 'clt', 'node', 'python', 'claude-install', 'deps', 'browser', 'configure']) {
      result(spawnSync('/bin/bash', [path.join(root, 'board.sh'), 'start', step], { env, encoding: 'utf8', timeout: 30000 }), 'UPDATE_BUSY', 10);
      expect(fs.existsSync(path.join(state, 'phases', step + '.current'))).toBe(false);
    }
    expect(fs.existsSync(path.join(state, 'launchctl.calls'))).toBe(false);
  });
  it('starts a fresh update attempt that returns busy when a shared start reservation is held', async () => {
    git('checkout', '--detach', latest); result(run(true), 'UPDATE_CURRENT');
    await holdLock('update-start.lock', true);
    env.CAMPAIGN_BOARD_LAUNCHCTL = path.join(repo, 'tests/install/fixtures/fake-launchctl.sh');
    const started = spawnSync('/bin/bash', [path.join(root, 'board.sh'), 'start', 'update'], { env, encoding: 'utf8', timeout: 60000 });
    expect(started.status, started.stdout + started.stderr).toBe(0);
    expect(started.stdout).not.toMatch(/WORKER_RUNNING|UPDATE_CURRENT/);
    expect(read(path.join(state, 'phases/update.current')).trim()).not.toBe(attempt);
    result(spawnSync('/bin/bash', [path.join(root, 'board.sh'), 'wait', 'update'], { env, encoding: 'utf8', timeout: 60000 }), 'UPDATE_BUSY', 10);
    expect(git('rev-parse', 'HEAD')).toBe(latest);
    await waitForJobs();
  });
  it('releases the start reservation after successful selftest startup', async () => {
    env.CAMPAIGN_BOARD_LAUNCHCTL = path.join(repo, 'tests/install/fixtures/fake-launchctl.sh');
    env.CAMPAIGN_BOARD_SELFTEST_SECONDS = '10';
    const started = spawnSync('/bin/bash', [path.join(root, 'board.sh'), 'start', 'selftest'], { env, encoding: 'utf8', timeout: 60000 });
    expect(started.status, started.stdout + started.stderr).toBe(0);
    expect(spawnSync('/usr/bin/perl', ['-MFcntl=:flock', '-e', 'open(my $f,"<",$ARGV[0]) or exit 2; exit(flock($f,LOCK_EX|LOCK_NB)?0:30)', path.join(state, 'update-start.lock')]).status).toBe(0);
    await waitForJobs();
  });
  it('refuses checkout while the launcher holds starting.lock during doctor', async () => {
    await holdLock('starting.lock');
    result(run(), 'UPDATE_BUSY', 10);
    expect(git('rev-parse', 'HEAD')).toBe(initial);
    expect(fs.existsSync(path.join(state, 'server.lock'))).toBe(true);
    expect(fs.existsSync(path.join(state, 'install-state.json'))).toBe(false);
  });
  it('closes gate and server descriptors in every Git child', () => {
    const capture = path.join(base, 'fds');
    fakeGit('/usr/bin/perl -e \'for (3..6) { print "open $_\\n" if open(my $f, "<&", $_); }\' >> ' + quote(capture) + '\nexec /usr/bin/git "$@"');
    result(run(), 'UPDATE_OK'); expect(read(capture)).toBe('');
  });
  it('logs when rollback does not restore the previous HEAD', () => {
    const marker = path.join(base, 'checked-out');
    fakeGit('if [[ "$*" == *"checkout --detach"* ]]; then\n [ ! -e ' + quote(marker) + ' ] || exit 1\n /usr/bin/git "$@" || exit $?\n /usr/bin/touch ' + quote(marker) + '\n exit 1\nfi\nexec /usr/bin/git "$@"');
    result(run(), 'UPDATE_ROLLBACK_INCOMPLETE', 20); expect(git('rev-parse', 'HEAD')).toBe(latest);
    expect(read(path.join(state, 'logs/update-git.log'))).toContain('rollback failed');
    expect(fs.existsSync(path.join(state, 'install-state.json'))).toBe(false);
  });
  it('rejects a corrupt fetched commit through real Git fsck', () => {
    const tree = git('--git-dir=' + remote, 'rev-parse', latest + '^{tree}');
    // Correct object hash and valid compression, but missing the required author.
    // Only fetch fsck rejects this object; transport and traversal can read it.
    const corrupt = spawnSync('/usr/bin/git', ['--git-dir=' + remote, 'hash-object', '--literally', '-t', 'commit', '-w', '--stdin'], {
      encoding: 'utf8', input: `tree ${tree}\nparent ${latest}\ncommitter Test <test@example.invalid> 1700000000 +0000\n\ncorrupt\n`,
    });
    expect(corrupt.status, corrupt.stderr).toBe(0);
    git('--git-dir=' + remote, 'update-ref', 'refs/tags/mac-v2.0.0', corrupt.stdout.trim());
    result(run(), 'UPDATE_FETCH_FAILED', 20); expect(git('rev-parse', 'HEAD')).toBe(initial);
    expect(read(path.join(state, 'logs/update-git.log'))).toMatch(/missingAuthor/);
  });
  it('parses with the system Bash 3.2', () => {
    expect(spawnSync('/bin/bash', ['-n', path.join(repo, 'install/steps/update.sh')]).status).toBe(0);
    expect(spawnSync('/bin/bash', ['-n', path.join(repo, 'install/lib/update.sh')]).status).toBe(0);
  });
});
