import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const exec = promisify(execFile), root = process.cwd();
const python = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout?.trim();
const capable = !!python && spawnSync('/bin/bash', ['-c', 'exit 0']).status === 0 && process.getuid?.() !== 0;
const canBind = !!python && spawnSync(python, ['-I', '-c', 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0))']).status === 0;
const socketHarness = `
if ${canBind ? 'False' : 'True'}:
    class HarnessSocket(socket.socket):
        def bind(self,address):
            if 'CAMPAIGN_BOARD_PROC_ROOT' in os.environ: return
            return super().bind(address)
    socket.socket=HarnessSocket
`;
// Real socket smoke tests map virtual board ports to one OS-assigned private
// port. Other probes bind port zero, so parallel files cannot reserve our ports.
const privatePortProbes = `
OriginalSocket=socket.socket
class PrivatePortSocket(OriginalSocket):
    def bind(self,address):
        host,port=address
        if 4310 <= port <= 4319: port=private_port if port==4319 else 0
        return super().bind((host,port))
socket.socket=PrivatePortSocket
u['Update'].bound_ports=runpy.run_path(sys.argv[1])['Update'].bound_ports
`;
const dirs: string[] = [], children: ChildProcess[] = [];
const hash = (s: Buffer | string) => createHash('sha256').update(s).digest('hex');
const script = path.join(root, 'install/wsl/update.sh');
const steps = ['node', 'python', 'claude-install', 'claude-status', 'deps', 'browser', 'configure', 'doctor'];
afterEach(async () => {
  for (const child of children.splice(0)) { child.kill('SIGKILL'); await new Promise<void>(r => child.exitCode !== null || child.signalCode ? r() : child.once('exit', () => r())); }
  await Promise.all(dirs.splice(0).map(p => fs.rm(p, { recursive: true, force: true })));
});
async function run(args: string[], env: NodeJS.ProcessEnv) {
  try { return { ...await exec('/bin/bash', [script, ...args], { env, timeout: 90000 }), code: 0 }; }
  catch (e: any) { if (typeof e.code !== 'number') throw e; return { stdout: e.stdout, stderr: e.stderr, code: e.code }; }
}
function result(r: { stdout: string; stderr: string; code: number }, code: string, exit = 10) {
  for (const line of r.stderr.trim().split('\n').filter(Boolean)) expect(line).toMatch(/^@@diag update reason=[a-zA-Z0-9:._-]+ pid=\d+ comm=(?:unknown|node|next-server|bash|python3|editor) inode=\d+$/);
  if (['UPDATE_BUSY', 'UPDATE_PORT_IN_USE', 'UPDATE_FOLDER_IN_USE', 'UPDATE_STOP_FAILED'].includes(code)) expect(r.stderr).toContain('@@diag update reason=');
  expect(r.code, r.stdout + r.stderr).toBe(exit);
  expect(r.stdout.trim().split('\n').at(-1)).toMatch(new RegExp(`^@@board step=[a-z-]+ status=${exit === 10 ? 'need-user' : exit === 20 ? 'fail' : code === 'UPDATE_NONE' ? 'skip' : 'ok'} code=${code}$`));
  expect(r.stdout.match(/@@board /g)).toHaveLength(1);
  expect(r.stdout.split('\n')[0]).toMatch(/[א-ת]/);
}
async function snapshot(folder: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  async function walk(p: string) {
    for (const name of (await fs.readdir(p)).sort()) {
      const full = path.join(p, name), rel = path.relative(folder, full), st = await fs.lstat(full);
      found[rel] = st.isSymbolicLink() ? 'link:' + await fs.readlink(full) : st.isDirectory() ? 'dir' : hash(await fs.readFile(full)) + ':' + st.mode;
      if (st.isDirectory()) await walk(full);
    }
  }
  await walk(folder); return found;
}
async function fixture(newIgnore?: string, newFiles: Record<string, string> = {}, launcher = false, oldIgnore?: string, oldFiles: Record<string, string> = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'board-update-')); dirs.push(dir);
  const home = path.join(dir, 'home'), repo = path.join(dir, 'repo'), live = path.join(home, 'campaign-board'), state = path.join(home, '.campaign-board');
  await fs.mkdir(home); await fs.mkdir(repo); await fs.mkdir(state);
  const git = (...args: string[]) => exec('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd: repo });
  await git('init', '-q');
  if (launcher) {
    await fs.cp(path.join(root, 'install'), path.join(repo, 'install'), { recursive: true });
    // The published win-v0.1.0 launcher (private source ea9c8fe = d0595be for this file), frozen as a fixture:
    // it has no journal gate and can never be changed for installed buyers.
    const oldLaunch = await fs.readFile(path.join(root, 'tests/install/fixtures/launch-v0.1.0.sh'), 'utf8');
    await fs.writeFile(path.join(repo, 'install/wsl/launch.sh'), oldLaunch);
    await fs.appendFile(path.join(repo, 'install/lib/protocol.sh'), `\ncb_proc_started() { /usr/bin/perl -e 'exit(kill(0,$ARGV[0]) ? 0 : 1)' "$1" || return 1; printf 'fixture:%s\\n' "$1"; }\n`);
  }
  const ignore = '.env.local\nruns/\nnode_modules/\n.next/\n*.tsbuildinfo\n__pycache__/\nignored/\n';
  await fs.writeFile(path.join(repo, '.gitignore'), oldIgnore ?? ignore);
  await fs.writeFile(path.join(repo, 'app.txt'), 'old\n');
  for (const [name, value] of Object.entries(oldFiles)) { await fs.mkdir(path.dirname(path.join(repo, name)), { recursive: true }); await fs.writeFile(path.join(repo, name), value); await git('add', '-f', name); }
  await git('add', '.'); await git('commit', '-qm', 'old');
  const oldX = (await git('rev-parse', 'HEAD')).stdout.trim();
  async function manifest(sha: string) {
    const names = (await git('ls-tree', '-rz', sha)).stdout.split('\0').filter(Boolean).map(x => x.split('\t')[1]);
    const text = `# commit ${sha}\n` + (await Promise.all(names.map(async n => `${hash(await fs.readFile(path.join(repo, n)))}  ${n}\n`))).join('');
    const file = path.join(dir, sha + '.manifest'); await fs.writeFile(file, text); return file;
  }
  const oldManifest = await manifest(oldX);
  await fs.writeFile(path.join(repo, 'app.txt'), 'new\n');
  if (launcher) await fs.copyFile(path.join(root, 'install/wsl/launch.sh'), path.join(repo, 'install/wsl/launch.sh'));
  if (newIgnore !== undefined) await fs.writeFile(path.join(repo, '.gitignore'), newIgnore);
  for (const [name, value] of Object.entries(newFiles)) { await fs.mkdir(path.dirname(path.join(repo, name)), { recursive: true }); await fs.writeFile(path.join(repo, name), value); await git('add', '-f', name); }
  await git('add', '.'); await git('commit', '-qm', 'new');
  const newX = (await git('rev-parse', 'HEAD')).stdout.trim(), newManifest = await manifest(newX);
  const bare = path.join(dir, 'origin.git'); await git('clone', '-q', '--bare', repo, bare);
  const cloneStage = path.join(home, '.campaign-board-stage-abcdefgh'); await fs.mkdir(cloneStage, { mode: 0o700 });
  await fs.copyFile(path.join(root, 'install/wsl/clone.sh'), path.join(cloneStage, 'clone.sh'));
  await fs.copyFile(oldManifest, path.join(cloneStage, 'MANIFEST.sha256'));
  const pythonHarness = path.join(dir, 'python-harness');
  await fs.writeFile(pythonHarness, `#!${python}\nimport os,sys,runpy,socket\n${socketHarness}\n# Ordinary transactions use fake proc tables and no host bind probes.\nclass IsolatedSocket(socket.socket):\n    def bind(self,address):\n        if os.environ.get('CAMPAIGN_BOARD_PROC_ROOT') != '/proc': return\n        return super().bind(address)\nsocket.socket=IsolatedSocket\nargs=sys.argv[1:]\nwhile args and args[0].startswith('-'): args.pop(0)\nsys.argv=args\nrunpy.run_path(args[0],run_name='__main__')\n`, { mode: 0o700 });
  const env = { ...process.env, CAMPAIGN_BOARD_TEST: '1', CAMPAIGN_BOARD_PYTHON: pythonHarness, CAMPAIGN_BOARD_PROC_ROOT: await fakeProc({ dir }), CAMPAIGN_BOARD_UPDATE_HOME: home, CAMPAIGN_BOARD_UPDATE_URL: `file://${bare}` };
  await exec('/bin/bash', [path.join(cloneStage, 'clone.sh'), 'example/board', oldX, oldX], { env: { ...env, CAMPAIGN_BOARD_PYTHON: python, CAMPAIGN_BOARD_CLONE_HOME: home, CAMPAIGN_BOARD_CLONE_URL: `file://${bare}` } });
  await fs.writeFile(path.join(live, '.env.local'), 'PRIVATE=preserve\n');
  for (const name of ['runs', 'node_modules', '.next', 'ignored/empty']) await fs.mkdir(path.join(live, name), { recursive: true });
  await fs.writeFile(path.join(live, 'runs', 'buyer.json'), 'buyer data');
  await fs.writeFile(path.join(live, 'node_modules', 'keep'), 'dependency');
  await fs.writeFile(path.join(live, '.next', 'cache'), 'regenerate');
  await fs.symlink('/does/not/exist', path.join(live, 'ignored', 'link'));
  const predecessors = path.join(dir, 'predecessors.txt');
  await fs.writeFile(predecessors, `win-v0.1.0 ${oldX} ${hash(await fs.readFile(oldManifest))}\n`);
  const args = ['advance', 'example/board', newX, newManifest, oldManifest, predecessors];
  const check = () => run(['check', 'example/board', newX, predecessors], env);
  const advance = (extra = {}, tail: string[] = []) => run([...args, ...tail], { ...env, ...extra });
  const journal = path.join(state, 'update-journal.json');
  return { dir, home, repo, live, state, env, oldX, newX, oldManifest, newManifest, predecessors, args, check, advance, journal, git, manifest, bare };
}
async function nextRelease(f: Awaited<ReturnType<typeof fixture>>) {
  await fs.writeFile(path.join(f.repo, 'app.txt'), 'newest\n');
  await f.git('commit', '-qam', 'newest');
  const newest = (await f.git('rev-parse', 'HEAD')).stdout.trim(), manifest = await f.manifest(newest);
  await f.git('push', f.bare, 'HEAD:refs/heads/newest');
  await fs.appendFile(f.predecessors, `win-v0.2.0 ${f.newX} ${hash(await fs.readFile(f.newManifest))}\n`);
  return {newest, args:['advance', 'example/board', newest, manifest, f.newManifest, f.predecessors]};
}
async function waitFile(file: string, child?: ChildProcess, output = () => '') {
  // Full-suite CPU/filesystem contention can outlast the old 10-second budget.
  // Stay well below the updater's 90-second checkpoint timeout and fail early
  // with its actual protocol/diagnostics if the child exits before arriving.
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try { await fs.access(file); return; } catch {}
    if (child && (child.exitCode !== null || child.signalCode)) {
      throw new Error(`Child exited before ${file}: ${child.exitCode ?? child.signalCode}\n${output()}`);
    }
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for ' + file + '\n' + output());
}
async function paused(f: Awaited<ReturnType<typeof fixture>>, point: string, stdio: 'ignore' | 'pipe' = 'pipe') {
  const pause = path.join(await fs.mkdtemp(path.join(f.dir, 'pause-')), 'checkpoint');
  const child = spawn('/bin/bash', [script, ...f.args], { env: { ...f.env, CAMPAIGN_BOARD_UPDATE_POINT: point, CAMPAIGN_BOARD_UPDATE_PAUSE: pause }, stdio }); children.push(child);
  let output = '';
  child.stdout?.on('data', b => { output += b; }); child.stderr?.on('data', b => { output += b; });
  await waitFile(pause + '.ready', child, () => output); return { child, pause };
}
async function crash(f: Awaited<ReturnType<typeof fixture>>, point: string) {
  const { child } = await paused(f, point);
  if (point === 'superseded') {
    expect(JSON.parse(await fs.readFile(f.journal, 'utf8')).state).toBe('superseded');
    expect((await fs.readdir(f.state)).filter(n => n.startsWith('update-journal-superseded-'))).toHaveLength(0);
  }
  child.kill('SIGKILL'); await new Promise(r => child.once('exit', r));
}

describe.skipIf(!capable)('Windows update Linux core with local bare releases', { timeout: 120000 }, () => {
  it('check is read-only for available, none, unknown and corrupt journals', async () => {
    const f = await fixture(), before = await snapshot(f.home);
    result(await f.check(), 'UPDATE_AVAILABLE', 0); expect(await snapshot(f.home)).toEqual(before);
    result(await run(['check', 'example/board', f.oldX, f.predecessors], f.env), 'UPDATE_NONE', 0);
    await fs.writeFile(path.join(f.live, '.git/HEAD'), 'f'.repeat(40) + '\n'); result(await f.check(), 'UPDATE_UNKNOWN');
    await fs.writeFile(f.journal, '{'); const broken = await snapshot(f.home); result(await f.check(), 'UPDATE_JOURNAL', 20); expect(await snapshot(f.home)).toEqual(broken);
  });
  it('accepts the read-only Windows stdin interface and a fresh home without writing', async () => {
    const f = await fixture();
    const chain = (await fs.readFile(f.predecessors)).toString('base64');
    result(await run(['check', 'example/board', f.newX, '--predecessors-base64', chain], f.env), 'UPDATE_AVAILABLE', 0);
    await fs.rename(f.live, path.join(f.home, 'saved-checkout'));
    const before = await snapshot(f.home);
    result(await run(['check', 'example/board', f.newX, '--predecessors-base64', chain], f.env), 'UPDATE_NONE', 0);
    expect(await snapshot(f.home)).toEqual(before);
  });
  it('carries buyer files by inode, retains the previous tree and caches, finishes only the matching HEAD', async () => {
    const f = await fixture(), ino = (await fs.stat(path.join(f.live, '.env.local'))).ino;
    result(await f.advance(), 'UPDATE_ADVANCED', 0);
    const j = JSON.parse(await fs.readFile(f.journal, 'utf8'));
    expect(j.state).toBe('swapped'); expect((await fs.stat(path.join(f.live, '.env.local'))).ino).toBe(ino);
    expect(await fs.readFile(path.join(f.live, 'runs/buyer.json'), 'utf8')).toBe('buyer data');
    expect(await fs.readFile(path.join(f.live, 'node_modules/keep'), 'utf8')).toBe('dependency');
    expect(await fs.readlink(path.join(f.live, 'ignored/link'))).toBe('/does/not/exist');
    expect(await fs.readdir(path.join(f.live, 'ignored/empty'))).toEqual([]);
    await expect(fs.stat(path.join(f.live, '.next'))).rejects.toThrow();
    expect(await fs.readFile(path.join(j.previous, '.next/cache'), 'utf8')).toBe('regenerate');
    result(await f.check(), 'UPDATE_JOURNAL_PENDING');
    result(await run(['finish-done', f.oldX], f.env), 'UPDATE_JOURNAL', 20);
    result(await run(['finish-done', f.newX], f.env), 'UPDATE_DONE', 0);
    const done = await fs.readFile(f.journal); result(await f.check(), 'UPDATE_NONE', 0); expect(await fs.readFile(f.journal)).toEqual(done);
    result(await f.advance(), 'UPDATE_NONE', 0); await expect(fs.stat(f.journal)).rejects.toThrow();
    expect((await fs.stat(j.previous)).isDirectory()).toBe(true);
  });
  it.each(['exchanged', 'swapped', 'previous', 'superseded'])('finishes X1 then advances to authenticated X2 in one call (%s)', async point => {
    const f = await fixture(); await crash(f, point === 'superseded' ? 'exchanged' : point);
    const first = JSON.parse(await fs.readFile(f.journal, 'utf8'));
    await fs.writeFile(path.join(f.repo, 'app.txt'), 'newest\n');
    await f.git('commit', '-qam', 'newest');
    const newest = (await f.git('rev-parse', 'HEAD')).stdout.trim(), manifest = await f.manifest(newest);
    await f.git('push', f.bare, 'HEAD:refs/heads/newest');
    await fs.appendFile(f.predecessors, `win-v0.2.0 ${f.newX} ${hash(await fs.readFile(f.newManifest))}\n`);
    const args = ['advance', 'example/board', newest, manifest, f.newManifest, f.predecessors];
    if (point === 'superseded') await crash({...f, args}, 'superseded');
    result(await run(args, f.env), 'UPDATE_ADVANCED', 0);
    expect(await fs.readFile(path.join(f.live, '.git/HEAD'), 'utf8')).toBe(newest + '\n');
    expect(await fs.readFile(path.join(f.live, 'runs/buyer.json'), 'utf8')).toBe('buyer data');
    expect((await fs.stat(first.previous)).isDirectory()).toBe(true);
    const archived = (await fs.readdir(f.state)).filter(n => n.startsWith('update-journal-superseded-'));
    expect(archived).toHaveLength(1);
    expect(JSON.parse(await fs.readFile(path.join(f.state, archived[0]), 'utf8'))).toMatchObject({ state: 'superseded', newX: f.newX });
    expect(JSON.parse(await fs.readFile(f.journal, 'utf8'))).toMatchObject({ state: 'swapped', oldX: f.newX, newX: newest });
  });
  it.each(['missing', 'wrong', 'digest', 'unlisted'])('stops resumed X1 to X2 safely for %s authentication', async mode => {
    const f = await fixture(); await crash(f, 'exchanged');
    const next = await nextRelease(f);
    if (mode === 'unlisted') await fs.writeFile(f.predecessors, `win-v0.1.0 ${f.oldX} ${hash(await fs.readFile(f.oldManifest))}\n`);
    // Keep the commit and entries valid; only the authenticated digest differs.
    if (mode === 'digest') {
      await fs.writeFile(f.newManifest, (await fs.readFile(f.newManifest, 'utf8')).replaceAll('\n', '\r\n'));
      await exec(python, ['-I', '-c', "import runpy,sys; runpy.run_path(sys.argv[1])['read_manifest'](sys.argv[2],sys.argv[3])", path.join(root, 'install/wsl/update.py'), f.newManifest, f.newX]);
    }
    const old = mode === 'missing' ? '/missing' : mode === 'wrong' ? f.oldManifest : f.newManifest;
    result(await run([...next.args.slice(0, 4), old, f.predecessors], f.env), 'UPDATE_UNKNOWN');
    expect(JSON.parse(await fs.readFile(f.journal, 'utf8')).state).toBe('swapped');
    expect(await fs.readFile(path.join(f.live, 'runs/buyer.json'), 'utf8')).toBe('buyer data');
  });
  it('keeps unfinished X1 gated after X2 rollback and a failed fetch, until X2 passes doctor', async () => {
    const f = await fixture(undefined, {}, true), launcher = await launchHarness(f);
    await crash(f, 'exchanged');
    const next = await nextRelease(f);
    const { child, pause } = await paused({...f, args: next.args}, 'swapping', 'pipe');
    let output = ''; child.stdout!.on('data', chunk => output += chunk);
    const ended = new Promise<number | null>(r => child.once('exit', r));
    await fs.mkdir(path.join(f.live, '.next'), {recursive:true});
    await fs.writeFile(path.join(f.live, '.next/late'), 'late cache');
    await fs.writeFile(pause + '.resume', '');
    expect(await ended).toBe(10); expect(output).toContain('code=UPDATE_ROLLED_BACK');
    const rollback = await fs.readFile(f.journal, 'utf8');
    expect(JSON.parse(rollback)).toMatchObject({state:'rolled-back', oldX:f.newX, newX:next.newest});
    result(await run(next.args, {...f.env, CAMPAIGN_BOARD_UPDATE_URL:'file:///missing-board-origin.git'}), 'UPDATE_FAILED', 20);
    expect(await fs.readFile(f.journal, 'utf8')).toBe(rollback);
    result(await patched(f, "assert not u['journal_gate'](home,live)", ['check', 'example/board', next.newest, f.predecessors]), 'UPDATE_JOURNAL_PENDING');
    expect((await launcher.launch()).code).toBe(10);
    // Even requesting live X1 again cannot clear a journal without doctor proof.
    result(await f.advance(), 'UPDATE_NONE', 0);
    expect(await fs.readFile(f.journal, 'utf8')).toBe(rollback);
    result(await run(next.args, f.env), 'UPDATE_ADVANCED', 0);
    expect(JSON.parse(await fs.readFile(f.journal, 'utf8'))).toMatchObject({state:'swapped', oldX:f.newX, newX:next.newest});
    expect((await launcher.launch()).code).toBe(10);
    const doctor = await exec('/bin/bash', ['-c', `
cb_board_root="$1"
source "$1/install/mac/finish.sh"
state="$2"; live="$3"
cb_finish_init() { cb_state="$state"; cb_board_root="$live"; cb_tools_system=Linux; }
cb_finish_claude_valid() { return 0; }
cb_mac_tool() { printf '%s' "$2"; }
cb_mac_foreground_bound() { return 0; }
cb_line() { printf '@@board step=%s status=%s code=%s\\n' "$@"; }
cb_doctor`, 'test', root, f.state, f.live], {env:f.env});
    expect(doctor.stdout).toContain('code=DOCTOR_OK');
    expect(JSON.parse(await fs.readFile(f.journal, 'utf8')).state).toBe('done');
    result(await patched(f, "assert u['journal_gate'](home,live)", ['check', 'example/board', next.newest, f.predecessors]), 'UPDATE_NONE', 0);
    expect(await fs.readFile(path.join(f.live, 'runs/buyer.json'), 'utf8')).toBe('buyer data');
  });
  it.each(['valid', 'wrong-request', 'wrong-head', 'wrong-inode'])('doctor completes only the matching rolled-back live release (%s)', async mode => {
    const f = await fixture(undefined, {}, true); await crash(f, 'moved:0');
    result(await f.advance(), 'UPDATE_ROLLED_BACK');
    const args = [...f.args]; args[2] = f.oldX;
    result(await run(args, f.env), 'UPDATE_NONE', 0);
    const journal = await fs.readFile(f.journal, 'utf8');
    if (mode === 'wrong-head') await fs.writeFile(path.join(f.live, '.git/HEAD'), 'f'.repeat(40) + '\n');
    if (mode === 'wrong-inode') {
      await fs.rename(f.live, f.live + '-saved');
      await fs.cp(f.live + '-saved', f.live, {recursive:true});
    }
    if (mode !== 'valid') {
      result(await run(['finish-done', mode === 'wrong-request' ? f.newX : f.oldX], f.env), 'UPDATE_JOURNAL', 20);
      expect(await fs.readFile(f.journal, 'utf8')).toBe(journal);
      return;
    }
    const doctor = await exec('/bin/bash', ['-c', `
cb_board_root="$1"
source "$1/install/mac/finish.sh"
state="$2"; live="$3"
cb_finish_init() { cb_state="$state"; cb_board_root="$live"; cb_tools_system=Linux; }
cb_finish_claude_valid() { return 0; }
cb_mac_tool() { printf '%s' "$2"; }
cb_mac_foreground_bound() { return 0; }
cb_line() { printf '@@board step=%s status=%s code=%s\\n' "$@"; }
cb_doctor`, 'test', root, f.state, f.live], {env:f.env});
    expect(doctor.stdout).toContain('code=DOCTOR_OK');
    expect(JSON.parse(await fs.readFile(f.journal, 'utf8'))).toEqual({version:1,state:'done',newX:f.oldX});
    result(await patched(f, "assert u['journal_gate'](home,live)", ['check','example/board',f.oldX,f.predecessors]), 'UPDATE_NONE', 0);
    result(await run(args, f.env), 'UPDATE_NONE', 0);
    await expect(fs.access(f.journal)).rejects.toThrow();
  });
  it('keeps the startup gate and the superseded archive if the next transaction fails', async () => {
    const f = await fixture(); await crash(f, 'exchanged');
    await fs.mkdir(path.join(f.repo, 'runs'), {recursive:true});
    await fs.writeFile(path.join(f.repo, 'runs/buyer.json'), 'collision');
    await f.git('add', '-f', 'runs/buyer.json'); await f.git('commit', '-qm', 'collision');
    const newest = (await f.git('rev-parse', 'HEAD')).stdout.trim(), manifest = await f.manifest(newest);
    await f.git('push', f.bare, 'HEAD:refs/heads/newest');
    await fs.appendFile(f.predecessors, `win-v0.2.0 ${f.newX} ${hash(await fs.readFile(f.newManifest))}\n`);
    for (let retry = 0; retry < 2; retry++) {
      result(await run(['advance', 'example/board', newest, manifest, f.newManifest, f.predecessors], f.env), 'UPDATE_COLLISION');
      result(await f.check(), 'UPDATE_JOURNAL_PENDING');
      expect(JSON.parse(await fs.readFile(f.journal, 'utf8')).state).toBe('superseded');
      expect((await fs.readdir(f.state)).filter(n => n.startsWith('update-journal-superseded-'))).toHaveLength(1);
    }
    result(await f.advance(), 'UPDATE_ADVANCED', 0);
    result(await run(['finish-done', f.newX], f.env), 'UPDATE_DONE', 0);
  });
  it('finish-done succeeds read-only with a done journal and held starting.lock', async () => {
    const f = await fixture(); result(await f.advance(), 'UPDATE_ADVANCED', 0);
    result(await run(['finish-done', f.newX], f.env), 'UPDATE_DONE', 0);
    const before = await snapshot(f.home), ready = path.join(f.dir, 'done-locked');
    const child = spawn(python, ['-I', '-c', 'import fcntl,sys,time; f=open(sys.argv[1],"a"); fcntl.flock(f,fcntl.LOCK_EX); open(sys.argv[2],"w").close(); time.sleep(90)', path.join(f.state, 'starting.lock'), ready]); children.push(child); await waitFile(ready);
    result(await run(['finish-done', f.newX], f.env), 'UPDATE_DONE', 0);
    expect(await snapshot(f.home)).toEqual(before);
    result(await run(['finish-done', f.oldX], f.env), 'UPDATE_JOURNAL', 20);
  });
  it('hands the updated checkout to the real clone as CLONE_PRESENT', async () => {
    const f = await fixture(); result(await f.advance(), 'UPDATE_ADVANCED', 0);
    const stage = path.join(f.home, '.campaign-board-stage-ijklmnop'); await fs.mkdir(stage, { mode: 0o700 });
    await fs.copyFile(path.join(root, 'install/wsl/clone.sh'), path.join(stage, 'clone.sh'));
    await fs.copyFile(f.newManifest, path.join(stage, 'MANIFEST.sha256'));
    const r = await exec('/bin/bash', [path.join(stage, 'clone.sh'), 'example/board', f.newX, f.newX], { env: { ...f.env, CAMPAIGN_BOARD_PYTHON: python, CAMPAIGN_BOARD_CLONE_HOME: f.home, CAMPAIGN_BOARD_CLONE_URL: `file://${f.bare}` } });
    expect(r.stderr).toBe(''); expect(r.stdout).toContain('@@board step=clone status=skip code=CLONE_PRESENT');
  });
  it('uses only the staged catalog and ignores home and stdin cwd catalogs', async () => {
    const f = await fixture(), stage = path.join(f.home, '.campaign-board-upd-tmp-Abcd1234'); await fs.mkdir(stage);
    await fs.copyFile(path.join(root, 'install/wsl/update.py'), path.join(stage, 'update.py'));
    await fs.writeFile(path.join(f.home, 'messages-he.json'), JSON.stringify({ UPDATE_AVAILABLE: 'HOSTILE' }));
    await fs.writeFile(path.join(stage, 'messages-he.json'), JSON.stringify({ UPDATE_AVAILABLE: 'STAGED' }));
    const args = ['check', 'example/board', f.newX, f.predecessors];
    const r = await exec(python, ['-I', '-S', path.join(stage, 'update.py'), ...args], {env:f.env});
    expect(r.stdout).toContain('STAGED'); expect(r.stdout).not.toContain('HOSTILE');
    await fs.writeFile(path.join(stage, 'messages-he.json'), JSON.stringify({ UPDATE_AVAILABLE: 'CWD' }));
    const child = spawn(python, ['-I', '-S', '-', ...args], {env:f.env, cwd:stage});
    let stdout = ''; child.stdout.on('data', b => stdout += b); child.stdin.end(await fs.readFile(path.join(stage, 'update.py')));
    await new Promise<void>(resolve => child.on('exit', () => resolve()));
    expect(stdout).not.toContain('CWD'); expect(stdout).not.toContain('HOSTILE');
  });
  it.each(['tracked', 'extra', 'empty', 'config', 'hooks', 'symlink'])('refuses %s changes without touching the live tree', async mode => {
    const f = await fixture();
    if (mode === 'tracked') await fs.writeFile(path.join(f.live, 'app.txt'), 'edited');
    if (mode === 'extra') await fs.writeFile(path.join(f.live, 'buyer.txt'), 'extra');
    if (mode === 'empty') await fs.mkdir(path.join(f.live, 'empty'));
    if (mode === 'config') await fs.appendFile(path.join(f.live, '.git/config'), '\n[alias]\n x = !false\n');
    if (mode === 'hooks') { await fs.mkdir(path.join(f.live, '.git/hooks'), { recursive: true }); await fs.writeFile(path.join(f.live, '.git/hooks/post-checkout'), 'bad'); }
    if (mode === 'symlink') { await fs.unlink(path.join(f.live, 'app.txt')); await fs.symlink('/etc/passwd', path.join(f.live, 'app.txt')); }
    const before = await snapshot(f.live); result(await f.advance(), mode === 'config' ? 'UPDATE_GIT_CONFIG' : 'UPDATE_LOCAL_CHANGES'); expect(await snapshot(f.live)).toEqual(before);
    await expect(fs.stat(f.journal)).rejects.toThrow();
  });
  it.each(['unignored', 'exact', 'ancestor', 'descendant'])('refuses %s carry collision before any move', async kind => {
    const f = await fixture(kind === 'unignored' ? '.env.local\nnode_modules/\n.next/\nignored/\n' : undefined,
      kind === 'exact' ? { 'runs/buyer.json': 'tracked' } : kind === 'ancestor' ? { runs: 'tracked' } : kind === 'descendant' ? { '.env.local/child': 'tracked' } : {});
    const before = await snapshot(f.live); result(await f.advance(), 'UPDATE_COLLISION'); expect(await snapshot(f.live)).toEqual(before); await expect(fs.stat(f.journal)).rejects.toThrow();
  });
  it.each([...steps.map(x => `phases/${x}.lock`), 'server.lock', 'starting.lock', 'maintenance.lock', 'phases/advance.lock'])('contends on the existing %s inode', async name => {
    const f = await fixture(), lock = path.join(f.state, name), ready = path.join(f.dir, 'locked'); await fs.mkdir(path.dirname(lock), { recursive: true });
    const child = spawn(python, ['-I', '-c', 'import fcntl,sys,time; f=open(sys.argv[1],"a"); fcntl.flock(f,fcntl.LOCK_EX); open(sys.argv[2],"w").close(); time.sleep(90)', lock, ready]); children.push(child); await waitFile(ready);
    result(await f.advance(), 'UPDATE_BUSY');
  });
  it('refuses a second advance and startup while maintenance is held', async () => {
    const f = await fixture(); await paused(f, 'planned'); result(await f.advance(), 'UPDATE_BUSY');
    const launch = await exec('/bin/bash', ['-c', `source "$1/install/lib/protocol.sh"; source "$1/install/lib/server.sh"; cb_account_home="$2"; cb_state="$2/.campaign-board"; cb_maintenance_lock shared no; printf '%s' "$?"`, '_', root, f.home]); expect(launch.stdout).toBe('30');
  });
  it.each(['planned', 'staged', 'moving:0', 'renamed:0', 'moved:0', 'moving:1', 'renamed:1', 'moved:1', 'moving:2', 'renamed:2', 'moved:2', 'moving:3', 'renamed:3', 'moved:3', 'swapping', 'exchanged', 'swapped', 'previous', 'done'])('recovers SIGKILL at %s using the recorded direction and retains staging', async point => {
    const f = await fixture(), before = await snapshot(f.live);
    if (point === 'done') { result(await f.advance(), 'UPDATE_ADVANCED', 0); const c = spawn('/bin/bash', [script, 'finish-done', f.newX], { env: { ...f.env, CAMPAIGN_BOARD_UPDATE_POINT: 'done', CAMPAIGN_BOARD_UPDATE_PAUSE: path.join(f.dir, 'pause') }, stdio: 'ignore' }); children.push(c); await waitFile(path.join(f.dir, 'pause.ready')); c.kill('SIGKILL'); await new Promise(r => c.once('exit', r)); }
    else await crash(f, point);
    const j = JSON.parse(await fs.readFile(f.journal, 'utf8'));
    result(await f.check(), point === 'done' ? 'UPDATE_NONE' : 'UPDATE_JOURNAL_PENDING', point === 'done' ? 0 : 10);
    const forward = ['exchanged', 'swapped', 'previous', 'done'].includes(point);
    result(await f.advance(), point === 'done' ? 'UPDATE_NONE' : forward ? 'UPDATE_ADVANCED' : 'UPDATE_ROLLED_BACK', forward ? 0 : 10);
    if (!forward) { expect(await snapshot(f.live)).toEqual(before); if (point !== 'planned') expect((await fs.stat(j.staging)).isDirectory()).toBe(true); }
    else expect(await fs.readFile(path.join(f.live, 'app.txt'), 'utf8')).toBe('new\n');
  });
  it('recovers its own pins when a different sentence is supplied', async () => {
    const f = await fixture(); await crash(f, 'exchanged');
    result(await run(['advance', 'example/board', 'e'.repeat(40), '/missing', '/missing', '/missing'], f.env), 'UPDATE_UNKNOWN');
    expect(await fs.readFile(path.join(f.live, '.git/HEAD'), 'utf8')).toBe(f.newX + '\n');
  });
  it('both-exist and neither-exist carry conflicts stop without overwriting', async () => {
    const f = await fixture(); await crash(f, 'moved:0');
    await fs.writeFile(path.join(f.live, '.env.local'), 'unexpected'); const before = await snapshot(f.home);
    result(await f.advance(), 'UPDATE_CONFLICT', 20); expect(await snapshot(f.home)).toEqual(before);
  });
  it('refuses stray staging and corrupt journals', async () => {
    const f = await fixture(); await fs.mkdir(path.join(f.home, '.campaign-board-update-stray')); result(await f.advance(), 'UPDATE_UNKNOWN');
    await fs.writeFile(f.journal, '{'); result(await f.advance(), 'UPDATE_JOURNAL', 20);
  });
  it('invokes Git only in isolated temporary repos, fetches each commit once, and clears hostile inherited settings', async () => {
    const f = await fixture(), trace = path.join(f.dir, 'git-trace'), shim = path.join(f.dir, 'git');
    await fs.writeFile(shim, '#!/bin/bash\nprintf "%s\\n" "$PWD $* GIT_DIR=${GIT_DIR-}" >> "' + trace + '"\nexec /usr/bin/git "$@"\n', { mode: 0o700 });
    result(await f.advance({ CAMPAIGN_BOARD_UPDATE_GIT: shim, GIT_DIR: f.live + '/.git', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: f.live }), 'UPDATE_ADVANCED', 0);
    const lines = (await fs.readFile(trace, 'utf8')).trim().split('\n'); expect(lines.filter(x => x.includes(' fetch '))).toHaveLength(2);
    for (const line of lines) { expect(line).toContain('.campaign-board-upd-tmp-'); expect(line).not.toContain(f.live); expect(line).toMatch(/GIT_DIR=$/); }
  });
});

// Synthetic /proc fixtures exercise the production scanner even on macOS.
// Native Linux smoke cases below additionally exercise kernel-owned entries.
async function fakeProc(f: { dir: string }) {
  const proc = path.join(f.dir, 'proc');
  await fs.mkdir(path.join(proc, 'sys/kernel/random'), { recursive: true });
  await fs.writeFile(path.join(proc, 'sys/kernel/random/boot_id'), 'test-boot\n');
  await fs.mkdir(path.join(proc, 'net'), { recursive: true });
  for (const name of ['tcp', 'tcp6', 'udp', 'udp6']) await fs.writeFile(path.join(proc, 'net', name), 'header\n');
  return proc;
}
async function procProcess(proc: string, pid: number, live: string, use = '', parent = 1) {
  const p = path.join(proc, String(pid)); await fs.mkdir(path.join(p, 'fd'), { recursive: true });
  await fs.writeFile(path.join(p, 'stat'), `${pid} (test process) S ${parent} ${'0 '.repeat(17)}50\n`);
  await fs.writeFile(path.join(p, 'comm'), 'editor\n');
  await fs.writeFile(path.join(p, 'cmdline'), 'editor\0');
  await fs.symlink(use === 'cwd' ? live : '/', path.join(p, 'cwd'));
  await fs.symlink(use === 'exe' ? path.join(live, 'program') : '/usr/bin/editor', path.join(p, 'exe'));
  await fs.writeFile(path.join(p, 'maps'), use === 'maps' ? `1000-2000 r--p 0000 00:00 0 ${live}/app.txt\n` : '');
  if (use === 'fd') await fs.symlink(path.join(live, 'app.txt'), path.join(p, 'fd/3'));
  if (use === 'port') {
    await fs.symlink('socket:[1234]', path.join(p, 'fd/3'));
    await fs.writeFile(path.join(proc, 'net/tcp'), `header\n0: 0100007F:10D6 00000000:0000 0A 0:0 0:0 0 ${process.getuid!()} 0 1234\n`);
  }
  return p;
}
async function systemdUser(proc: string, pid: number, live: string, use = '', parent = 1) {
  const p = await procProcess(proc, pid, live, use, parent);
  await fs.writeFile(path.join(p, 'comm'), 'systemd\n');
  await fs.writeFile(path.join(p, 'status'), `Name:\tsystemd\nPPid:\t${parent}\nUid:\t${Array(4).fill(process.getuid!()).join('\t')}\nCapPrm:\t0000000800000000\nCapEff:\t0000000800000000\n`);
  await fs.writeFile(path.join(p, 'cmdline'), '/usr/lib/systemd/systemd\0--user\0');
  return p;
}

describe.skipIf(!capable)('Update process checks and stop identity', { timeout: 120000 }, () => {
  it.each(['04', '06', '09', '0A'])('ignores orphaned inode zero in TCP state %s', async state => {
    const f = await fixture();
    await fs.writeFile(path.join(f.env.CAMPAIGN_BOARD_PROC_ROOT, 'net/tcp'), `header\n0: 0100007F:10D6 00000000:0000 ${state} 0:0 0:0 0 ${process.getuid!()} 0 0\n`);
    result(await f.advance(), 'UPDATE_ADVANCED', 0);
  });
  it.each(['06', '0C'])('ignores kernel-owned TCP state %s even with a synthetic inode', async state => {
    const f = await fixture();
    await fs.writeFile(path.join(f.env.CAMPAIGN_BOARD_PROC_ROOT, 'net/tcp'), `header\n0: 0100007F:10D6 00000000:0000 ${state} 0:0 0:0 0 ${process.getuid!()} 0 1234\n`);
    result(await f.advance(), 'UPDATE_ADVANCED', 0);
  });
  it('keeps unconnected UDP sockets attributable and logs unexpected scan errors without their message', async () => {
    const f = await fixture();
    await fs.writeFile(path.join(f.env.CAMPAIGN_BOARD_PROC_ROOT, 'net/udp'), `header\n0: 0100007F:10D6 00000000:0000 07 0:0 0:0 0 ${process.getuid!()} 0 1234\n`);
    result(await f.advance(), 'UPDATE_BUSY');
    const r = await patched(f, `
def broken(self): raise OSError('private path and user data')
u['Update'].bound_ports=broken`);
    result(r, 'UPDATE_BUSY');
    expect(r.stderr).toBe('@@diag update reason=exception:OSError pid=0 comm=unknown inode=0\n');
  });
  it.each(['01', '08', '0A'])('keeps unattributed live socket state %s fail-closed', async state => {
    const f = await fixture();
    await fs.writeFile(path.join(f.env.CAMPAIGN_BOARD_PROC_ROOT, 'net/tcp'), `header\n0: 0100007F:10D6 00000000:0000 ${state} 0:0 0:0 0 ${process.getuid!()} 0 1234\n`);
    const r = await f.advance(); result(r, 'UPDATE_BUSY');
    expect(r.stderr).toContain('reason=socket-unattributed pid=0 comm=unknown inode=1234');
  });
  it.each(['unrelated', 'node', 'next', 'folder', 'unreadable-command'])('fails closed before any move with hidden cwd in live (%s)', async mode => {
    const f = await fixture(), proc = await fakeProc(f), p = await procProcess(proc, 90001, f.live, 'cwd');
    const before = await snapshot(f.live), identity = (await fs.stat(path.join(f.live, '.env.local'))).ino;
    await fs.writeFile(path.join(p, 'cmdline'), mode === 'folder' ? `editor\0${f.live}/app.txt\0` : `${mode}\0`);
    await fs.writeFile(path.join(p, 'comm'), 'secret-name\n');
    if (mode === 'unreadable-command') await fs.chmod(path.join(p, 'cmdline'), 0);
    const r = await patched(f, `
original=os.readlink
def unreadable(p,*a,**kw):
    if str(p)==${JSON.stringify(path.join(p, 'cwd'))}: raise PermissionError('private user data')
    return original(p,*a,**kw)
os.readlink=unreadable`);
    result(r, 'UPDATE_BUSY');
    expect(r.stderr).toContain('reason=proc-unreadable pid=90001 comm=unknown');
    expect(r.stderr).not.toContain(f.live); expect(r.stderr).not.toContain('private user data');
    expect(await snapshot(f.live)).toEqual(before);
    expect((await fs.stat(path.join(f.live, '.env.local'))).ino).toBe(identity);
    await expect(fs.stat(f.journal)).rejects.toThrow();
    expect((await fs.readdir(f.home)).filter(n => n.startsWith('.campaign-board-update-'))).toEqual([]);
  });
  it.each(['usr-lib', 'lib', 'different-parent', 'parent-not-init', 'parent-wrong-name', 'parent-mixed-uids', 'extra-arg', 'joined-args', 'wrong-comm', 'padded-comm', 'other-uid', 'unreadable-parent', 'unreadable-stat', 'missing-parent'])('allows only the systemd user manager PAM helper (%s)', async mode => {
    const f = await fixture(), proc = await fakeProc(f);
    const parent = await systemdUser(proc, 90002, f.live, '', mode === 'parent-not-init' ? 42 : 1);
    if (['parent-wrong-name', 'parent-mixed-uids'].includes(mode)) {
      const status = await fs.readFile(path.join(parent, 'status'), 'utf8');
      await fs.writeFile(path.join(parent, 'status'), mode === 'parent-wrong-name'
        ? status.replace('Name:\tsystemd', 'Name:\teditor')
        : status.replace(/Uid:.*\n/, `Uid:\t${process.getuid!()}\t0\t${process.getuid!()}\t${process.getuid!()}\n`));
    }
    const p = await procProcess(proc, 90001, f.live, '', 90002);
    await fs.writeFile(path.join(p, 'comm'), mode === 'wrong-comm' ? 'helper\n' : mode === 'padded-comm' ? ' (sd-pam)\n' : '(sd-pam)\n');
    const command = mode === 'lib' ? '/lib/systemd/systemd\0--user\0' : mode === 'different-parent' ? '/usr/bin/sleep\0forever\0' : mode === 'extra-arg' ? '/usr/lib/systemd/systemd\0--user\0--extra\0' : mode === 'joined-args' ? '/usr/lib/systemd/systemd --user\0' : '/usr/lib/systemd/systemd\0--user\0';
    await fs.writeFile(path.join(parent, 'cmdline'), command);
    if (mode === 'unreadable-parent') await fs.chmod(path.join(parent, 'cmdline'), 0);
    if (mode === 'unreadable-stat') await fs.chmod(path.join(p, 'stat'), 0);
    if (mode === 'missing-parent') await fs.rm(parent, { recursive: true });
    const r = await patched(f, `
original_link=os.readlink
original_stat=Path.stat
def unreadable(p,*a,**kw):
    if str(p)==${JSON.stringify(path.join(p, 'cwd'))}: raise PermissionError()
    return original_link(p,*a,**kw)
def owner(p,*a,**kw):
    st=original_stat(p,*a,**kw)
    if ${mode === 'other-uid' ? 'True' : 'False'} and str(p)==${JSON.stringify(parent)}:
        values=list(st); values[4]=os.getuid()+1; return os.stat_result(values)
    return st
os.readlink=unreadable
Path.stat=owner`);
    const allowed = ['usr-lib', 'lib'].includes(mode);
    result(r, allowed ? 'UPDATE_ADVANCED' : 'UPDATE_BUSY', allowed ? 0 : 10);
    if (allowed) {
      expect(r.stderr).toContain('reason=proc-exempt-sd-pam pid=90001');
      expect(r.stderr).not.toContain('reason=proc-unreadable');
    } else if (['parent-not-init', 'parent-wrong-name', 'parent-mixed-uids'].includes(mode)) {
      expect(r.stderr).toContain('reason=proc-unreadable pid=90001');
    }
  });
  it.each(['usr-lib', 'lib', 'manager-only', 'user-owned-status', 'root-owned-status', 'parent-not-init', 'extra-arg', 'joined-args', 'wrong-name', 'padded-name', 'generic', 'mixed-uids', 'missing-status', 'unreadable-status', 'unreadable-command', 'cwd', 'exe', 'fd', 'maps', 'port'])('checks a capability-holding systemd user manager and PAM child (%s)', async mode => {
    const f = await fixture(), proc = await fakeProc(f);
    const manager = await systemdUser(proc, 90002, f.live, mode, mode === 'parent-not-init' ? 42 : 1);
    const pam = await procProcess(proc, 90001, f.live, '', 90002);
    await fs.writeFile(path.join(pam, 'comm'), '(sd-pam)\n');
    if (['manager-only', 'generic', 'user-owned-status', 'root-owned-status'].includes(mode)) await fs.rm(pam, { recursive: true });
    if (['wrong-name', 'padded-name', 'generic', 'mixed-uids'].includes(mode)) {
      let status = await fs.readFile(path.join(manager, 'status'), 'utf8');
      if (mode === 'mixed-uids') status = status.replace(/Uid:.*\n/, `Uid:\t${process.getuid!()}\t0\t${process.getuid!()}\t${process.getuid!()}\n`);
      else status = status.replace('Name:\tsystemd\n', `Name:\t${mode === 'padded-name' ? ' systemd' : 'editor'}\n`);
      await fs.writeFile(path.join(manager, 'status'), status);
    }
    if (mode === 'lib') await fs.writeFile(path.join(manager, 'cmdline'), '/lib/systemd/systemd\0--user\0');
    if (mode === 'extra-arg') await fs.appendFile(path.join(manager, 'cmdline'), '--extra\0');
    if (mode === 'joined-args') await fs.writeFile(path.join(manager, 'cmdline'), '/usr/lib/systemd/systemd --user\0');
    if (mode === 'generic') await fs.writeFile(path.join(manager, 'cmdline'), 'editor\0');
    if (mode === 'missing-status') await fs.rm(path.join(manager, 'status'));
    const denied = [path.join(pam, 'cwd')];
    if (mode !== 'cwd') denied.push(path.join(manager, 'cwd'));
    if (!['fd', 'port'].includes(mode)) denied.push(path.join(manager, 'fd'));
    if (mode !== 'maps') denied.push(path.join(manager, 'maps'));
    if (mode === 'unreadable-status') denied.push(path.join(manager, 'status'));
    if (mode === 'unreadable-command') denied.push(path.join(manager, 'cmdline'));
    const before = await snapshot(f.live);
    const r = await patched(f, `
denied=${JSON.stringify(denied)}
def deny(original):
    def read(p,*a,**kw):
        if str(p) in denied: raise PermissionError()
        return original(p,*a,**kw)
    return read
os.readlink=deny(os.readlink)
Path.iterdir=deny(Path.iterdir)
Path.read_text=deny(Path.read_text)
Path.read_bytes=deny(Path.read_bytes)
original_stat=Path.stat
def owner(p,*a,**kw):
    st=original_stat(p,*a,**kw)
    if str(p)==${JSON.stringify(path.join(manager, 'status'))}:
        values=list(st); values[4]=${mode === 'root-owned-status' ? '0' : 'os.getuid()'}; return os.stat_result(values)
    return st
Path.stat=owner`);
    const allowed = ['usr-lib', 'lib', 'manager-only', 'user-owned-status'].includes(mode);
    result(r, allowed ? 'UPDATE_ADVANCED' : 'UPDATE_BUSY', allowed ? 0 : 10);
    if (allowed) {
      const reasons = ['proc-exempt-systemd-user pid=90002'];
      if (!['manager-only', 'user-owned-status'].includes(mode)) reasons.push('proc-exempt-sd-pam pid=90001');
      for (const reason of reasons) {
        expect(r.stderr.split('\n').filter(line => line.includes(`reason=${reason}`))).toHaveLength(1);
      }
      expect(r.stderr).not.toContain('reason=proc-unreadable');
    } else {
      expect(await snapshot(f.live)).toEqual(before);
      await expect(fs.stat(f.journal)).rejects.toThrow();
    }
  });
  it.each(['fd', 'maps'])('fails closed when readable cwd is in live and later %s is denied', async entry => {
    const f = await fixture(), proc = await fakeProc(f), p = await procProcess(proc, 90001, f.live, 'cwd', 90002);
    // Even the PAM allowlist must not override positive folder-use evidence.
    await fs.writeFile(path.join(p, 'comm'), '(sd-pam)\n');
    const parent = await systemdUser(proc, 90002, f.live);
    await fs.writeFile(path.join(parent, 'cmdline'), '/usr/lib/systemd/systemd\0--user\0');
    const r = await patched(f, `
original_read=Path.read_text
original_iter=Path.iterdir
def unreadable(p,*a,**kw):
    if str(p)==${JSON.stringify(path.join(p, entry))}: raise PermissionError()
    return original_read(p,*a,**kw)
def unlistable(p,*a,**kw):
    if str(p)==${JSON.stringify(path.join(p, entry))}: raise PermissionError()
    return original_iter(p,*a,**kw)
Path.read_text=unreadable
Path.iterdir=unlistable`);
    result(r, 'UPDATE_BUSY');
    expect(r.stderr).toContain('reason=proc-unreadable pid=90001');
  });
  it('fails closed when a PAM helper has an attributed socket but unreadable cmdline', async () => {
    const f = await fixture(), proc = await fakeProc(f), p = await procProcess(proc, 90001, f.live, 'port', 90002);
    const parent = await systemdUser(proc, 90002, f.live);
    await fs.writeFile(path.join(parent, 'cmdline'), '/usr/lib/systemd/systemd\0--user\0');
    await fs.writeFile(path.join(p, 'comm'), '(sd-pam)\n');
    await fs.chmod(path.join(p, 'cmdline'), 0);
    const r = await f.advance(); result(r, 'UPDATE_BUSY');
    expect(r.stderr).toContain('reason=proc-unreadable pid=90001');
  });
  it('prints the defensive inode-zero diagnostic once per scan across all tables', async () => {
    const f = await fixture();
    for (const table of ['tcp', 'tcp6', 'udp', 'udp6']) {
      await fs.writeFile(path.join(f.env.CAMPAIGN_BOARD_PROC_ROOT, 'net', table), 'header\n' + `0: 0100007F:10D6 00000000:0000 06 0:0 0:0 0 ${process.getuid!()} 0 0\n`.repeat(3));
    }
    const r = await patched(f, `u['Update'](home).closed_processes(None, False)`, ['check', 'example/board', f.newX, f.predecessors]);
    result(r, 'UPDATE_AVAILABLE', 0);
    expect(r.stderr).toBe('@@diag update reason=socket-orphan pid=0 comm=unknown inode=0\n');
  });
  it.skipIf(process.platform !== 'linux' || !canBind)('advances with every real same-uid process and its own ancestors', async () => {
    const f = await fixture();
    // Enumerate inside the updater so its own PID and current ancestors are included.
    // Keep network tables synthetic and restore real bind probes on a private port.
    const r = await patched(f, `
proc=Path(os.environ['CAMPAIGN_BOARD_PROC_ROOT'])
unreadable=[]
for entry in Path('/proc').iterdir():
    if entry.name.isdigit():
        try:
            if entry.stat().st_uid==os.getuid():
                (proc/entry.name).symlink_to(entry)
                try:
                    comm=(entry/'comm').read_text().strip()
                except PermissionError:
                    comm='<unreadable>'
                _,denied=u['proc_paths'](entry)
                if denied or comm=='<unreadable>':
                    unreadable.append({'pid':entry.name,'comm':comm})
        except (FileNotFoundError, ProcessLookupError): pass
(home/'unreadable-procs.json').write_text(json.dumps(unreadable))
(proc/'self').symlink_to('/proc/self')
reservation=socket.socket()
reservation.bind(('127.0.0.1',0))
private_port=reservation.getsockname()[1]
reservation.close()
${privatePortProbes}`);
    const exemptPids = new Set([...r.stderr.matchAll(/reason=proc-exempt-(?:systemd-user|sd-pam) pid=(\d+) /g)].map(match => match[1]));
    const unreadable: { pid: string; comm: string }[] = JSON.parse(await fs.readFile(path.join(f.home, 'unreadable-procs.json'), 'utf8'));
    const blocking = unreadable.filter(entry => !exemptPids.has(entry.pid));
    expect(r.code, r.stdout + r.stderr + '\nNon-exempt unreadable same-uid processes: ' + JSON.stringify(blocking)).toBe(0);
    result(r, 'UPDATE_ADVANCED', 0);
  });
  it.each(['cwd', 'exe', 'fd', 'maps', 'port'])('identifies the non-board program using %s without signalling it', async use => {
    const f = await fixture(), proc = await fakeProc(f); await procProcess(proc, 90001, f.live, use);
    const r = await f.advance({ CAMPAIGN_BOARD_PROC_ROOT: proc }, ['--stop-board']); result(r, use === 'port' ? 'UPDATE_PORT_IN_USE' : 'UPDATE_FOLDER_IN_USE'); if (use !== 'port') expect(r.stdout).toContain('editor');
  });
  it('recognizes a next process and refuses stop without a verified server record', async () => {
    const f = await fixture(), proc = await fakeProc(f), p = await procProcess(proc, 90001, f.live, 'fd');
    await fs.writeFile(path.join(p, 'cmdline'), 'node\0next\0dev\0');
    result(await f.advance({ CAMPAIGN_BOARD_PROC_ROOT: proc }), 'UPDATE_BOARD_OPEN');
    result(await f.advance({ CAMPAIGN_BOARD_PROC_ROOT: proc }, ['--stop-board']), 'UPDATE_STOP_FAILED');
  });
  it('fails closed on an unreadable process entry', async () => {
    const f = await fixture(), proc = await fakeProc(f), p = await procProcess(proc, 90001, f.live);
    await fs.chmod(path.join(p, 'maps'), 0); result(await f.advance({ CAMPAIGN_BOARD_PROC_ROOT: proc }), 'UPDATE_BUSY');
  });
  it.each(['TERM', 'KILL', 'active', 'ambiguous-data-path', 'mismatch'])('stops only the recorded identity, with %s behavior', async mode => {
    const f = await fixture(), proc = await fakeProc(f), ready = path.join(f.dir, 'server-ready');
    const child = spawn(python, ['-I', '-c', `import signal,time,sys; ${mode === 'KILL' ? 'signal.signal(signal.SIGTERM,signal.SIG_IGN); ' : ''}open(sys.argv[1],"w").close(); time.sleep(90)`, ready], { stdio: 'ignore' }); children.push(child); await waitFile(ready);
    const p = await procProcess(proc, child.pid!, f.live);
    const exited = new Promise<string | null>(resolve => child.once('exit', async (_, sig) => { await fs.rm(p, { recursive: true, force: true }); resolve(sig); }));
    await fs.writeFile(path.join(f.state, 'server.json'), JSON.stringify({ pid: child.pid, started: `start=test-boot:${mode === 'mismatch' ? '51' : '50'}`, port: 4310, boardRoot: f.live }));
    if (mode !== 'mismatch') result(await f.advance({ CAMPAIGN_BOARD_PROC_ROOT: proc }), 'UPDATE_BOARD_OPEN');
    if (mode === 'active' || mode === 'ambiguous-data-path') {
      const data = path.join(f.dir, 'business'); await fs.mkdir(path.join(data, 'runs/one'), { recursive: true });
      await fs.writeFile(path.join(data, 'runs/one/run.json'), JSON.stringify({ stages: [{ status: 'running' }] }));
      await fs.writeFile(path.join(f.live, '.env.local'), `CAMPAIGN_COUNCIL_DATA_DIR="${data}"\n`);
      if (mode === 'ambiguous-data-path') await fs.writeFile(path.join(f.live, '.env.local'), 'CAMPAIGN_COUNCIL_DATA_DIR="/ambiguous\\path"\n');
      result(await f.advance({ CAMPAIGN_BOARD_PROC_ROOT: proc }, ['--stop-board']), 'UPDATE_RUN_ACTIVE'); expect(child.exitCode).toBeNull(); expect(child.signalCode).toBeNull();
    } else {
      result(await f.advance({ CAMPAIGN_BOARD_PROC_ROOT: proc }, ['--stop-board']), 'UPDATE_ADVANCED', 0);
      if (mode !== 'mismatch') expect(await exited).toBe('SIG' + mode);
      else expect(child.signalCode).toBeNull();
    }
  });
  it.each(['staged', 'moved:3'])('rechecks open programs at %s before moving or swapping', async point => {
    const f = await fixture(), proc = await fakeProc(f), pause = path.join(f.dir, 'pause');
    const child = spawn('/bin/bash', [script, ...f.args], { env: { ...f.env, CAMPAIGN_BOARD_PROC_ROOT: proc, CAMPAIGN_BOARD_UPDATE_POINT: point, CAMPAIGN_BOARD_UPDATE_PAUSE: pause } }); children.push(child);
    let output = ''; child.stdout!.on('data', b => output += b);
    const ended = new Promise<number | null>(r => child.once('exit', r));
    await waitFile(pause + '.ready'); await procProcess(proc, 90001, f.live, 'fd'); await fs.writeFile(pause + '.resume', '');
    expect(await ended).toBe(10); expect(output).toContain('UPDATE_FOLDER_IN_USE'); expect(await fs.readFile(path.join(f.live, '.git/HEAD'), 'utf8')).toBe(f.oldX + '\n');
  });
  it('excludes its own process tree from the scan', async () => {
    const f = await fixture(), proc = await fakeProc(f), pause = path.join(f.dir, 'pause');
    const child = spawn('/bin/bash', [script, ...f.args], { env: { ...f.env, CAMPAIGN_BOARD_PROC_ROOT: proc, CAMPAIGN_BOARD_UPDATE_POINT: 'staged', CAMPAIGN_BOARD_UPDATE_PAUSE: pause }, stdio: 'ignore' }); children.push(child);
    const ended = new Promise<number | null>(r => child.once('exit', r)); await waitFile(pause + '.ready');
    await procProcess(proc, child.pid!, f.live, 'fd'); await procProcess(proc, 90001, f.live, 'maps', child.pid);
    await fs.writeFile(pause + '.resume', ''); expect(await ended).toBe(0);
  });
});

describe.skipIf(!capable)('Update recovery validation', { timeout: 120000 }, () => {
  it('does not roll back or reject dependencies legitimately rebuilt after swapped', async () => {
    const f = await fixture(); result(await f.advance(), 'UPDATE_ADVANCED', 0);
    await fs.rm(path.join(f.live, 'node_modules'), { recursive: true }); await fs.mkdir(path.join(f.live, 'node_modules'));
    await fs.writeFile(path.join(f.live, '.env.local'), 'NEW_CONFIG=1\n');
    result(await f.advance(), 'UPDATE_ADVANCED', 0);
  });
  it('refuses a missing carried entry and a replacement directory inode', async () => {
    const f = await fixture(); await crash(f, 'moved:0'); const j = JSON.parse(await fs.readFile(f.journal, 'utf8'));
    await fs.unlink(path.join(j.staging, '.env.local')); const before = await snapshot(f.home);
    result(await f.advance(), 'UPDATE_CONFLICT', 20); expect(await snapshot(f.home)).toEqual(before);
  });
  it.each(['newX', 'staging', 'state', 'carry', 'owner-mode', 'symlink'])('fails closed on invalid journal %s', async kind => {
    const f = await fixture(); await crash(f, 'planned'); const j = JSON.parse(await fs.readFile(f.journal, 'utf8'));
    if (kind === 'owner-mode') await fs.chmod(f.journal, 0o644);
    else if (kind === 'symlink') { const backup = f.journal + '.backup'; await fs.rename(f.journal, backup); await fs.symlink(backup, f.journal); }
    else { if (kind === 'newX') j.newX = 'invalid'; if (kind === 'staging') j.staging = '/tmp/other'; if (kind === 'state') j.state = 'moved:999'; if (kind === 'carry') j.carry[0].path = '../other'; await fs.writeFile(f.journal, JSON.stringify(j)); }
    result(await f.check(), 'UPDATE_JOURNAL', 20); result(await f.advance(), 'UPDATE_JOURNAL', 20);
  });
  it('finish-done can run under the doctor step lock', async () => {
    const f = await fixture(); result(await f.advance(), 'UPDATE_ADVANCED', 0);
    const ready = path.join(f.dir, 'doctor-ready'), child = spawn(python, ['-I', '-c', 'import fcntl,sys,time; f=open(sys.argv[1],"a"); fcntl.flock(f,fcntl.LOCK_EX); open(sys.argv[2],"w").close(); time.sleep(90)', path.join(f.state, 'phases/doctor.lock'), ready]); children.push(child); await waitFile(ready);
    result(await run(['finish-done', f.newX], f.env), 'UPDATE_DONE', 0);
  });
  it('allows a new transaction after verified rollback without deleting its retained staging', async () => {
    const f = await fixture(); await crash(f, 'moved:0'); const j = JSON.parse(await fs.readFile(f.journal, 'utf8'));
    result(await f.advance(), 'UPDATE_ROLLED_BACK', 10); result(await f.advance(), 'UPDATE_ADVANCED', 0);
    expect((await fs.stat(j.previous)).isDirectory()).toBe(true);
  });
  it('retains nested caches in previous while moving ignored buyer siblings', async () => {
    const f = await fixture(); await fs.mkdir(path.join(f.live, 'ignored/__pycache__')); await fs.writeFile(path.join(f.live, 'ignored/__pycache__/cache'), 'cache');
    result(await f.advance(), 'UPDATE_ADVANCED', 0); const j = JSON.parse(await fs.readFile(f.journal, 'utf8'));
    expect(await fs.readFile(path.join(j.previous, 'ignored/__pycache__/cache'), 'utf8')).toBe('cache');
    expect(await fs.readlink(path.join(f.live, 'ignored/link'))).toBe('/does/not/exist');
  });
});

async function launchHarness(f: Awaited<ReturnType<typeof fixture>>) {
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  const binary = async (name: string, body: string) => { const p = path.join(f.dir, name); await fs.writeFile(p, '#!/bin/bash\n' + body + '\n', { mode: 0o700 }); return p; };
  const cli = await binary('claude', 'exit 0');
  await fs.writeFile(path.join(f.state, 'env'), `export CAMPAIGN_COUNCIL_CLAUDE_BIN=${quote(cli)}\n`);
  const version = JSON.parse(await fs.readFile(path.join(root, 'install/tools.lock.json'), 'utf8')).node.version;
  const node = path.join(f.state, `tools/node-v${version}-linux-x64/bin/node`); await fs.mkdir(path.dirname(node), { recursive: true });
  await fs.writeFile(node, `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2);
if (args[0] === '--input-type=module') console.log('/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe');
else if (args[1] === 'port') console.log('4310');
else if (args[1] === 'preview') { if (!fs.existsSync(args[2])) process.exit(1); console.log('4326'); }
else if (!args[0].endsWith('/doctor.mjs')) process.exit(1);
`, { mode: 0o700 });
  await fs.mkdir(path.join(f.live, 'node_modules/.bin'), { recursive: true });
  await fs.writeFile(path.join(f.live, 'node_modules/.bin/next'), `#!/bin/bash\ntouch ${quote(path.join(f.dir, 'server-started'))}\nwhile :; do /bin/sleep .1; done\n`, { mode: 0o700 });
  const osRelease = path.join(f.dir, 'os-release'); await fs.writeFile(osRelease, 'ID=ubuntu\nVERSION_ID="24.04"\n');
  const env = { ...f.env, CAMPAIGN_BOARD_STATE_DIR: f.state, CAMPAIGN_BOARD_HTTP_SECONDS: '1', CAMPAIGN_BOARD_OS_RELEASE: osRelease,
    CAMPAIGN_BOARD_UNAME: await binary('uname', 'case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac'),
    CAMPAIGN_BOARD_CLAUDE: cli, CAMPAIGN_BOARD_CLAUDE_CHECK: await binary('claude-check', '[ -x "$1" ]'),
    CAMPAIGN_BOARD_CURL: await binary('curl', 'echo 200'), CAMPAIGN_BOARD_BROWSER: await binary('browser', 'exit 0') };
  const shell = 'function read() { if [ "$*" = "-r -t 600" ]; then return 0; fi; builtin read "$@"; }; source "$1/install/wsl/launch.sh" --test';
  const launch = async () => {
    try { return { ...await exec('/bin/bash', ['--norc', '-p', '-c', shell, '_', f.live], { env, timeout: 15000 }), code: 0 }; }
    catch (e: any) { return { stdout: e.stdout, stderr: e.stderr, code: e.code }; }
  };
  const start = () => { const child = spawn('/bin/bash', ['--norc', '-p', '-c', shell, '_', f.live], { env, stdio: 'ignore' }); children.push(child); return child; };
  return { launch, start };
}

describe.skipIf(!capable)('Update launcher compatibility', { timeout: 120000 }, () => {
  it('v0.1.0 fails closed after .env.local moves, then starts after rollback (C3)', async () => {
    const f = await fixture(undefined, {}, true), h = await launchHarness(f);
    await crash(f, 'moved:0'); const j = JSON.parse(await fs.readFile(f.journal, 'utf8'));
    expect(j.carry[0].path).toBe('.env.local');
    const r = await h.launch(); expect(r.code, r.stdout + r.stderr).toBe(20);
    expect(r.stdout).toContain(JSON.parse(await fs.readFile(path.join(root, 'install/messages-he.json'), 'utf8'))['launcher.failed']);
    await expect(fs.stat(path.join(f.dir, 'server-started'))).rejects.toThrow();
    result(await f.advance(), 'UPDATE_ROLLED_BACK', 10);
    const child = h.start(); await waitFile(path.join(f.dir, 'server-started'));
    child.kill('SIGTERM'); await new Promise(r => child.once('exit', r));
  });
  it('new launcher blocks swapped/corrupt journals and starts only after matching finish-done', async () => {
    const f = await fixture(undefined, {}, true), h = await launchHarness(f);
    result(await f.advance(), 'UPDATE_ADVANCED', 0);
    const valid = await fs.readFile(f.journal);
    for (const body of [valid, Buffer.from('{'), Buffer.from('{"state":"done"}')]) {
      await fs.writeFile(f.journal, body); const r = await h.launch(); expect(r.code, r.stdout + r.stderr).toBe(10);
      expect(r.stdout).toContain(JSON.parse(await fs.readFile(path.join(root, 'install/messages-he.json'), 'utf8')).UPDATE_STARTUP_BLOCKED);
      await expect(fs.stat(path.join(f.dir, 'server-started'))).rejects.toThrow();
    }
    await fs.writeFile(f.journal, valid); result(await run(['finish-done', f.newX], f.env), 'UPDATE_DONE', 0);
    const child = h.start(); await waitFile(path.join(f.dir, 'server-started')); child.kill('SIGTERM'); await new Promise(r => child.once('exit', r));
  });
  it('the frozen v0.1.0 launcher started during advance refuses at the maintenance gate', async () => {
    // During the update away from v0.1.0 the live folder still holds the old launcher,
    // whose generic line cannot change for installed buyers.
    const f = await fixture(undefined, {}, true), h = await launchHarness(f); await paused(f, 'planned');
    const r = await h.launch(); expect(r.code, r.stdout + r.stderr).toBe(10);
    expect(r.stdout).toContain(JSON.parse(await fs.readFile(path.join(root, 'install/messages-he.json'), 'utf8'))['ops.uninstall_in_progress']);
    await expect(fs.stat(path.join(f.dir, 'server-started'))).rejects.toThrow();
  });
  it('the current launcher shows the update line while the update holds the maintenance gate', async () => {
    const f = await fixture(undefined, {}, true), h = await launchHarness(f);
    result(await f.advance(), 'UPDATE_ADVANCED', 0); result(await run(['finish-done', f.newX], f.env), 'UPDATE_DONE', 0);
    // Hold the updater's first exclusive lock (the account home inode), as advance does.
    const holder = spawn('/usr/bin/perl', ['-MFcntl=:flock', '-e', 'open(my $f,"<",$ARGV[0]) or die; flock($f,LOCK_EX) or die; $|=1; print "locked\\n"; sleep 60', f.home], { stdio: ['ignore', 'pipe', 'ignore'] });
    children.push(holder);
    await new Promise<void>((resolve, reject) => { holder.stdout!.once('data', () => resolve()); holder.once('exit', c => reject(new Error('lock holder exited ' + c))); });
    const r = await h.launch(); expect(r.code, r.stdout + r.stderr).toBe(10);
    const catalog = JSON.parse(await fs.readFile(path.join(root, 'install/messages-he.json'), 'utf8'));
    expect(r.stdout).toContain(catalog['launcher.win.update_in_progress']);
    expect(r.stdout).not.toContain(catalog['ops.uninstall_in_progress']);
    await expect(fs.stat(path.join(f.dir, 'server-started'))).rejects.toThrow();
  });
});

describe.skipIf(!capable || !canBind || process.platform !== 'linux')('Native Linux /proc update guards', { timeout: 120000 }, () => {
  it.each(['cwd', 'fd', 'maps', 'port', 'bound-port'])('detects a real process using %s', async use => {
    const f = await fixture(), ready = path.join(f.dir, 'native-ready'), proc = f.env.CAMPAIGN_BOARD_PROC_ROOT;
    const code = `import os,sys,time,socket,mmap\np=sys.argv[1]\nport=0\n` + ({
      cwd: 'os.chdir(p)\n', fd: 'f=open(p+"/app.txt")\n', maps: 'f=open(p+"/app.txt"); m=mmap.mmap(f.fileno(),0,access=mmap.ACCESS_READ); f.close()\n',
      port: 's=socket.socket(); s.bind(("127.0.0.1",0)); port=s.getsockname()[1]; s.listen()\n',
      'bound-port': 's=socket.socket(); s.bind(("127.0.0.1",0)); port=s.getsockname()[1]\n',
    }[use]) + 'open(sys.argv[2]+".tmp","w").write(str(port)); os.rename(sys.argv[2]+".tmp",sys.argv[2]); time.sleep(90)';
    const child = spawn(python, ['-I', '-c', code, f.live, ready]); children.push(child); await waitFile(ready);
    // Scan real kernel entries for this child only, not Vitest or other files.
    await fs.symlink(`/proc/${child.pid}`, path.join(proc, String(child.pid)));
    const privatePort = Number(await fs.readFile(ready, 'utf8'));
    if (use === 'port') {
      const entries = (await fs.readFile('/proc/net/tcp', 'utf8')).split('\n').slice(1)
        .filter(line => parseInt(line.trim().split(/\s+/)[1]?.split(':')[1] ?? '', 16) === privatePort)
        .map(line => line.replace(/^(\s*\d+:\s+[0-9A-F]+:)[0-9A-F]+/, (_match, prefix) => prefix + '10DF'));
      expect(entries).toHaveLength(1);
      await fs.writeFile(path.join(proc, 'net/tcp'), 'header\n' + entries.join('\n') + '\n');
    }
    const r = ['port', 'bound-port'].includes(use)
      ? await patched(f, `private_port=${privatePort}\n${privatePortProbes}`)
      : await f.advance();
    result(r, ['port', 'bound-port'].includes(use) ? 'UPDATE_PORT_IN_USE' : 'UPDATE_FOLDER_IN_USE');
  });
});

describe.skipIf(!capable)('Update terminal-state interruptions', { timeout: 120000 }, () => {
  it('doctor finishes archiving an old tree left at swapped by a crash', async () => {
    const f = await fixture(); await crash(f, 'swapped'); const j = JSON.parse(await fs.readFile(f.journal, 'utf8'));
    result(await run(['finish-done', f.newX], f.env), 'UPDATE_DONE', 0);
    expect((await fs.stat(j.previous)).isDirectory()).toBe(true); await expect(fs.stat(j.staging)).rejects.toThrow();
    result(await f.advance(), 'UPDATE_NONE', 0);
  });
  it('resumes after SIGKILL of the terminal rolled-back write', async () => {
    const f = await fixture(), before = await snapshot(f.live); await crash(f, 'moved:0');
    await crash(f, 'rolled-back');
    expect(await snapshot(f.live)).toEqual(before);
    result(await f.advance(), 'UPDATE_ADVANCED', 0);
  });
  it('detects a replacement live inode at swapping even with identical HEAD bytes', async () => {
    const f = await fixture(); await crash(f, 'swapping');
    await fs.rename(f.live, f.live + '-replacement'); await fs.cp(f.live + '-replacement', f.live, { recursive: true });
    result(await f.advance(), 'UPDATE_CONFLICT', 20);
  });
  it('ignores no test override outside explicit test mode', async () => {
    const f = await fixture(); result(await run(['check', 'example/board', f.newX, f.predecessors], { ...f.env, CAMPAIGN_BOARD_TEST: '0' }), 'UPDATE_FAILED', 20);
  });
});

it.skipIf(!python || process.getuid?.() !== 0)('refuses the real root UID before looking at the home or journal', async () => {
  result(await run(['check', 'example/board', 'a'.repeat(40), '/missing'], { ...process.env, CAMPAIGN_BOARD_TEST: '1', CAMPAIGN_BOARD_PYTHON: python, CAMPAIGN_BOARD_UPDATE_HOME: '/missing' }), 'RUN_AS_ROOT', 20);
});

it.skipIf(!capable)('carries unusual Linux buyer filenames and nested repository data literally', async () => {
  const f = await fixture(), unusual = 'ignored/line\nbreak:back\\slash';
  await fs.writeFile(path.join(f.live, unusual), 'literal buyer filename');
  await fs.mkdir(path.join(f.live, 'ignored/.git'));
  await fs.writeFile(path.join(f.live, 'ignored/.git/config'), 'nested buyer repository');
  result(await f.advance(), 'UPDATE_ADVANCED', 0);
  expect(await fs.readFile(path.join(f.live, unusual), 'utf8')).toBe('literal buyer filename');
  expect(await fs.readFile(path.join(f.live, 'ignored/.git/config'), 'utf8')).toBe('nested buyer repository');
}, 120000);

// Inject faults in the loaded module, without adding production environment hooks.
async function patched(f: Awaited<ReturnType<typeof fixture>>, patch: string, args = f.args) {
  const code = `import runpy,sys,os,json,types,errno,socket\nfrom pathlib import Path\nfrom unittest.mock import patch\nu=runpy.run_path(sys.argv[1])['main'].__globals__\nhome=Path(sys.argv[2]); live=home/'campaign-board'\n${socketHarness}\nu['Update'].bound_ports=lambda self: False\n${patch}\nsys.exit(u['main'](sys.argv[3:]))`;
  try { return { ...await exec(python, ['-I', '-c', code, path.join(root, 'install/wsl/update.py'), f.home, ...args], { env: f.env, timeout: 90000 }), code: 0 }; }
  catch (e: any) { if (typeof e.code !== 'number') throw e; return { stdout: e.stdout, stderr: e.stderr, code: e.code }; }
}

describe.skipIf(!capable)('Review r4 detached telemetry regressions', { timeout: 120000 }, () => {
  it.each(['exiting', 'persistent', 'no-stop', 'no-server'])('advances only after detached-flush exits within the post-stop grace (%s)', async mode => {
    const f = await fixture(), proc = await fakeProc(f);
    const detached = await procProcess(proc, 12345, f.live, 'cwd');
    await fs.writeFile(path.join(detached, 'cmdline'), ['node', `${f.live}/node_modules/next/dist/telemetry/detached-flush.js`, 'dev', f.live, ''].join('\0'));
    if (mode !== 'no-server') await procProcess(proc, 12346, f.live, 'cwd');
    await fs.writeFile(path.join(f.state, 'server.json'), JSON.stringify({ pid: 12346, started: 'start=test-boot:50', port: 4310, boardRoot: f.live }));
    f.env.CAMPAIGN_BOARD_PROC_ROOT = proc;
    const code = `
import shutil
clock = [0.0]; signals = []; checks = []
def kill(pid, sig):
    assert pid == 12346, 'must never signal detached-flush'
    signals.append((pid, sig))
    shutil.rmtree(Path(${JSON.stringify(proc)}) / str(pid))
def sleep(seconds):
    clock[0] += seconds
    if ${mode === 'exiting' ? 'True' : 'False'} and clock[0] >= .3:
        shutil.rmtree(${JSON.stringify(detached)}, ignore_errors=True)
u['os'].kill = kill
u['time'].monotonic = lambda: clock[0]
u['time'].sleep = sleep
u['Update'].bound_ports = lambda self: False
original_closed = u['Update'].closed
def closed(self, stop=False):
    first = not checks; checks.append(stop)
    try:
        return original_closed(self, stop)
    finally:
        if first:
            assert signals == ${['exiting', 'persistent'].includes(mode) ? "[(12346, u['signal'].SIGTERM)]" : '[]'}, signals
            assert ${mode === 'exiting' ? '.3 <= clock[0] <= 5' : mode === 'persistent' ? '5 <= clock[0] <= 5.1' : 'clock[0] == 0'}, clock
u['Update'].closed = closed
`;
    result(await patched(f, code, [...f.args, ...(mode === 'no-stop' ? [] : ['--stop-board'])]),
      mode === 'exiting' ? 'UPDATE_ADVANCED' : mode === 'no-stop' ? 'UPDATE_BOARD_OPEN' : 'UPDATE_STOP_FAILED', mode === 'exiting' ? 0 : 10);
    expect(await fs.readFile(path.join(f.live, '.git/HEAD'), 'utf8')).toBe((mode === 'exiting' ? f.newX : f.oldX) + '\n');
  });
});

describe.skipIf(!capable)('Review r2 regressions', { timeout: 120000 }, () => {
  it('keeps a rolled-back journal gated while its staging folder remains', async () => {
    const f = await fixture(); await crash(f, 'moved:0');
    result(await f.advance(), 'UPDATE_ROLLED_BACK');
    const journal = await fs.readFile(f.journal, 'utf8');
    await fs.access(JSON.parse(journal).staging);
    result(await run(['finish-done', f.oldX], f.env), 'UPDATE_JOURNAL', 20);
    expect(await fs.readFile(f.journal, 'utf8')).toBe(journal);
    result(await patched(f, "assert not u['journal_gate'](home,live)", ['check', 'example/board', f.newX, f.predecessors]), 'UPDATE_JOURNAL_PENDING');
  });
  it.each(['exiting', 'persistent', 'no-stop', 'no-server'])('bounds the post-stop folder wait (%s)', async mode => {
    const f = await fixture(), proc = await fakeProc(f);
    const entry = await procProcess(proc, 12345, f.live, 'cwd');
    const code = `
import shutil
up = u['Update'](home); up.proc = Path(${JSON.stringify(proc)})
up.bound_ports = lambda: False
up.server = lambda: {'pid': 12346}
alive = [${mode === 'no-server' ? 'False' : 'True'}]; stopped = []
up.server_live = lambda server: alive[0]
def stop(server):
    stopped.append(server); alive[0] = False
up.stop = stop
clock = [0.0]
def sleep(seconds):
    clock[0] += seconds
    if ${mode === 'exiting' ? 'True' : 'False'} and clock[0] >= .3:
        shutil.rmtree(${JSON.stringify(entry)})
with patch.object(u['time'], 'monotonic', lambda: clock[0]), patch.object(u['time'], 'sleep', sleep):
    try:
        up.closed(${mode === 'no-stop' ? 'False' : 'True'})
        assert ${mode === 'exiting' ? 'True' : 'False'}, 'unexpected success'
    except u['Refused'] as error:
        assert error.code == '${mode === 'no-stop' ? 'UPDATE_BOARD_OPEN' : 'UPDATE_FOLDER_IN_USE'}', error.code
        assert ${mode !== 'exiting' ? 'True' : 'False'}, 'exiting process was not given time'
assert bool(stopped) == ${['exiting', 'persistent'].includes(mode) ? 'True' : 'False'}
assert ${mode === 'exiting' ? '.3 <= clock[0] <= 5' : mode === 'persistent' ? '5 <= clock[0] <= 5.1' : 'clock[0] == 0'}, clock
`;
    result(await patched(f, code, ['check', 'example/board', f.newX, f.predecessors]), 'UPDATE_AVAILABLE', 0);
  });
});

describe.skipIf(!capable)('Review r1 regressions', { timeout: 120000 }, () => {
  it.each(['moved:0', 'exchanged', 'done'])('survives current device renumbering after %s without durable device IDs', async point => {
    const f = await fixture();
    if (point === 'done') { result(await f.advance(), 'UPDATE_ADVANCED', 0); result(await run(['finish-done', f.newX], f.env), 'UPDATE_DONE', 0); }
    else await crash(f, point);
    const r = await patched(f, `original=os.lstat
def changed(*a,**kw):
    st=original(*a,**kw)
    return types.SimpleNamespace(**{n: (getattr(st,n)+100 if n=='st_dev' else getattr(st,n)) for n in dir(st) if n.startswith('st_')})
os.lstat=changed
assert u['journal_gate'](home,live) == ${point === 'done' ? 'True' : 'False'}`);
    result(r, point === 'done' ? 'UPDATE_NONE' : point === 'exchanged' ? 'UPDATE_ADVANCED' : 'UPDATE_ROLLED_BACK', point === 'moved:0' ? 10 : 0);
    if (point !== 'done') {
      const j = JSON.parse(await fs.readFile(f.journal, 'utf8'));
      expect(typeof j.liveInode).toBe('number'); expect(typeof j.stageInode).toBe('number');
      expect(JSON.stringify(j)).not.toContain('"dev":');
    }
  });
  it('recovers a pre-1970 ignored file after .env.local moved', async () => {
    const f = await fixture();
    await exec(python, ['-I', '-c', 'import os,sys; os.utime(sys.argv[1], ns=(-123456789000000000,-123456789000000000))', path.join(f.live, '.env.local')]);
    await crash(f, 'moved:0'); result(await f.advance(), 'UPDATE_ROLLED_BACK', 10);
    expect(await fs.readFile(path.join(f.live, '.env.local'), 'utf8')).toBe('PRIVATE=preserve\n');
  });
  it('validates generated journals before publication and permits the next advance', async () => {
    const f = await fixture(), before = await snapshot(f.live);
    result(await patched(f, `original=u['carry_plan']
def invalid(*a):
    plan=original(*a)
    entries=plan[0] if isinstance(plan,tuple) else plan
    entries[-1]['mtime']='invalid'
    return plan
u['carry_plan']=invalid`), 'UPDATE_JOURNAL', 20);
    expect(await snapshot(f.live)).toEqual(before);
    expect((await fs.readdir(f.home)).filter(n => n.startsWith('.campaign-board-update-'))).toEqual([]);
    await expect(fs.lstat(f.journal)).rejects.toThrow();
    expect((await fs.readdir(f.state)).filter(n => n.startsWith('.update-journal-'))).toEqual([]);
    result(await f.advance(), 'UPDATE_ADVANCED', 0);
  });
  it.each(['moved:0', 'staged'])('PROBE_A permits buyer writes after %s and after rollback', async point => {
    const f = await fixture(); await crash(f, point);
    await fs.writeFile(path.join(f.live, 'runs/after-crash'), 'new run');
    result(await f.advance(), 'UPDATE_ROLLED_BACK', 10);
    await fs.writeFile(path.join(f.live, 'runs/after-rollback'), 'another run');
    result(await f.advance(), 'UPDATE_ADVANCED', 0);
    expect(await fs.readFile(path.join(f.live, 'runs/after-rollback'), 'utf8')).toBe('another run');
  });
  it.each(['exchanged', 'moved:0'])('PROBE_B reports the remaining work for a different X after %s', async point => {
    const f = await fixture(); await crash(f, point);
    const r = await run(['advance', 'example/board', 'e'.repeat(40), '/missing', '/missing', '/missing'], f.env);
    result(r, point === 'exchanged' ? 'UPDATE_UNKNOWN' : 'UPDATE_ROLLED_BACK', 10);
    if (point === 'exchanged') result(await run(['finish-done', f.newX], f.env), 'UPDATE_DONE', 0);
    else { expect(r.stdout).toContain('ממשיכים לנסות שוב'); result(await f.advance(), 'UPDATE_ADVANCED', 0); }
  });
  it('skips a vanished fd on a live process', async () => {
    const entry = 'fd';
    const f = await fixture(), proc = await fakeProc(f), p = await procProcess(proc, 90001, f.live);
    await fs.mkdir(path.join(p, entry), { recursive: true }); await fs.symlink('/tmp/closed', path.join(p, entry, '3'));
    result(await patched(f, `os.environ['CAMPAIGN_BOARD_PROC_ROOT']=${JSON.stringify(proc)}
original=os.readlink
def vanished(p,*a,**kw):
    if str(p)==${JSON.stringify(path.join(p, entry, '3'))}: raise FileNotFoundError()
    return original(p,*a,**kw)
os.readlink=vanished`), 'UPDATE_ADVANCED', 0);
  });
  it.each(['maps', 'map_files'])('handles unreadable %s without scanning redundant mappings', async entry => {
    const f = await fixture(), proc = await fakeProc(f), p = await procProcess(proc, 90001, f.live);
    result(await patched(f, `os.environ['CAMPAIGN_BOARD_PROC_ROOT']=${JSON.stringify(proc)}
original_read=Path.read_text
original_iter=Path.iterdir
def unreadable(p,*a,**kw):
    if str(p)==${JSON.stringify(path.join(p, entry))}: raise PermissionError()
    return original_read(p,*a,**kw)
def unlistable(p,*a,**kw):
    if str(p)==${JSON.stringify(path.join(p, entry))}: raise PermissionError()
    return original_iter(p,*a,**kw)
Path.read_text=unreadable
Path.iterdir=unlistable`), entry === 'maps' ? 'UPDATE_BUSY' : 'UPDATE_ADVANCED', entry === 'maps' ? 10 : 0);
  });
  it.skipIf(!canBind).each(['127.0.0.1', '0.0.0.0', '::1', '::'])('detects a bound-only socket on %s', async address => {
    const f = await fixture(), proc = await fakeProc(f);
    result(await patched(f, `os.environ['CAMPAIGN_BOARD_PROC_ROOT']=${JSON.stringify(proc)}
s=socket.socket(socket.AF_INET6 if ':' in ${JSON.stringify(address)} else socket.AF_INET)
s.bind((${JSON.stringify(address)},0))
private_port=s.getsockname()[1]
${privatePortProbes}`), 'UPDATE_PORT_IN_USE', 10);
  });
  it.skipIf(!canBind || process.platform !== 'linux')('advances immediately after a real server closes with TIME_WAIT', async () => {
    const f = await fixture(), proc = await fakeProc(f);
    result(await patched(f, `os.environ['CAMPAIGN_BOARD_PROC_ROOT']=${JSON.stringify(proc)}
listener=socket.socket()
listener.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
listener.bind(('127.0.0.1',0))
private_port=listener.getsockname()[1]
listener.listen(1)
client=socket.create_connection(('127.0.0.1',private_port),timeout=5)
connection,_=listener.accept()
connection.shutdown(socket.SHUT_WR)
assert client.recv(1)==b''
client.close()
connection.close()
listener.close()
assert any(int(line.split()[1].split(':')[1],16)==private_port and line.split()[3]=='06' for line in Path('/proc/net/tcp').read_text().splitlines()[1:])
${privatePortProbes}
updater=object.__new__(u['Update'])
assert not updater.bound_ports()`), 'UPDATE_ADVANCED', 0);
  });
  it('refuses another uid port with the dedicated message without inspecting that process', async () => {
    const f = await fixture(), proc = await fakeProc(f), p = await procProcess(proc, 90001, f.live, 'port');
    await fs.writeFile(path.join(proc, 'net/tcp'), `header\n0: 0100007F:10D6 00000000:0000 0A 0:0 0:0 0 ${process.getuid!() + 1} 0 1234\n`);
    const r = await patched(f, `os.environ['CAMPAIGN_BOARD_PROC_ROOT']=${JSON.stringify(proc)}
original_stat=Path.stat
original_readlink=os.readlink
def other_uid(path,*a,**kw):
    st=original_stat(path,*a,**kw)
    if str(path)==${JSON.stringify(p)}: return types.SimpleNamespace(st_uid=os.getuid()+1)
    return st
def no_inspection(path,*a,**kw):
    assert not str(path).startswith(${JSON.stringify(p + '/')})
    return original_readlink(path,*a,**kw)
Path.stat=other_uid
os.readlink=no_inspection
u['Update'].bound_ports=lambda self: True`);
    result(r, 'UPDATE_PORT_IN_USE', 10);
    expect(r.stdout.split('\n')[0]).toBe('תוכנה אחרת במחשב תופסת את החיבור שהבורד צריך. סגור תוכנות פתוחות או הפעל מחדש את המחשב, ואז נמשיך.');
    await expect(fs.lstat(f.journal)).rejects.toThrow();
  });
  it('fails before publishing a journal when atomic rename is unavailable', async () => {
    const f = await fixture();
    result(await patched(f, `class Missing:
    def __getattr__(self,name): raise AttributeError(name)
u['ctypes'].CDLL=lambda *a,**kw: Missing()`), 'UPDATE_FAILED', 20);
    await expect(fs.stat(f.journal)).rejects.toThrow();
  });
  it('allows 120 seconds for checkout', async () => {
    const f = await fixture();
    result(await patched(f, `original=u['Repository'].git
def checked(self,*a,**kw):
    if a[0]=='checkout' and kw.get('timeout',30)!=120: u['refuse']('UPDATE_FAILED')
    return original(self,*a,**kw)
u['Repository'].git=checked`), 'UPDATE_ADVANCED', 0);
  });
  it('rejects check-ignore responses naming a different queried path', async () => {
    const f = await fixture();
    result(await patched(f, `repo=object.__new__(u['Repository'])
repo.tree={'.gitignore':{}}
repo.git=lambda *a,**kw: b'.gitignore\\0' + b'1\\0ignored/\\0different/\\0'
try: repo.ignored({'ignored': {'type':'directory'}})
except ValueError: pass
else: raise AssertionError('accepted a mismatched check-ignore path')`, ['check', 'example/board', f.newX, f.predecessors]), 'UPDATE_AVAILABLE', 0);
  });
  it.each(['127.0.0.1', '0.0.0.0', '::1', '::'])('probes bound-only address %s with socket reuse', async address => {
    const f = await fixture(), proc = await fakeProc(f);
    result(await patched(f, `os.environ['CAMPAIGN_BOARD_PROC_ROOT']=${JSON.stringify(proc)}
class Probe:
    def __init__(self,*a): self.reuse=None
    def __enter__(self): return self
    def __exit__(self,*a): pass
    def setsockopt(self,level,option,value):
        if option==socket.SO_REUSEADDR: self.reuse=value
    def bind(self,address):
        assert self.reuse==1
        if address==(${JSON.stringify(address)},4319): raise OSError(errno.EADDRINUSE,'bound')
socket.socket=Probe
u['Update'].bound_ports=runpy.run_path(sys.argv[1])['Update'].bound_ports`), 'UPDATE_PORT_IN_USE', 10);
  });
  it('refuses roots that currently occupy different filesystems', async () => {
    const f = await fixture(); await crash(f, 'moved:0');
    result(await patched(f, `original=u['directory']
def different(p):
    st=original(p)
    if str(p)==str(live): return types.SimpleNamespace(st_dev=st.st_dev+1,st_ino=st.st_ino)
    return st
u['directory']=different`), 'UPDATE_CONFLICT', 20);
  });
  it.each(['moved:3', 'swapping'].flatMap(point => ['late.txt', '.next/late.txt', 'new/deep/file'].map(name => [point, name])))('rolls back when a file appears at %s: %s', async (point, name) => {
    const f = await fixture(), { child, pause } = await paused(f, point, 'pipe');
    let output = ''; child.stdout!.on('data', chunk => output += chunk);
    const ended = new Promise<number | null>(r => child.once('exit', r));
    await fs.mkdir(path.dirname(path.join(f.live, name)), { recursive: true }); await fs.writeFile(path.join(f.live, name), 'late buyer data');
    await fs.writeFile(pause + '.resume', ''); expect(await ended).toBe(10);
    expect(output).toContain('status=need-user code=UPDATE_ROLLED_BACK');
    expect(output).toContain('ממשיכים לנסות שוב');
    expect(await fs.readFile(path.join(f.live, '.git/HEAD'), 'utf8')).toBe(f.oldX + '\n');
    expect(await fs.readFile(path.join(f.live, '.env.local'), 'utf8')).toBe('PRIVATE=preserve\n');
    expect(await fs.readFile(path.join(f.live, name), 'utf8')).toBe('late buyer data');
    expect(JSON.parse(await fs.readFile(f.journal, 'utf8')).state).toBe('rolled-back');
    if (name.startsWith('.next/')) result(await f.advance(), 'UPDATE_ADVANCED', 0);
  });
  it.each(['outside', 'stage', 'live'])('excludes ancestors only with safe %s cwd', async cwd => {
    const f = await fixture(), proc = await fakeProc(f);
    const parent = await procProcess(proc, 90001, f.live, 'fd', 90002);
    const grandparent = await procProcess(proc, 90002, f.live, 'fd', 1);
    const stage = path.join(f.home, '.campaign-board-stage-abcdefgh');
    for (const p of [parent, grandparent]) { await fs.unlink(path.join(p, 'cwd')); await fs.symlink(cwd === 'live' ? f.live : cwd === 'stage' ? stage : '/', path.join(p, 'cwd')); }
    result(await patched(f, `os.environ['CAMPAIGN_BOARD_PROC_ROOT']=${JSON.stringify(proc)}
os.getppid=lambda:90001`), cwd === 'live' ? 'UPDATE_FOLDER_IN_USE' : 'UPDATE_ADVANCED', cwd === 'live' ? 10 : 0);
  });
  it.each(['check', 'advance', 'finish-done'])('fallback retains the %s subcommand', async command => {
    const f = await fixture();
    for (const py of ['relative', '/missing/python']) {
      const r = await run([command], { ...f.env, CAMPAIGN_BOARD_PYTHON: py }); result(r, 'UPDATE_FAILED', 20);
      expect(r.stdout).toContain(`step=${command === 'check' ? 'update-check' : command} `);
    }
  });
  it.each(['carry', 'negated-file', 'negated-directory'])('honors real wildcard and negation rules: %s', async mode => {
    const rules = '.env*\n!.env.example\n.yarn/*\n!.yarn/patches\nruns/\nnode_modules/\n.next/\nignored/\n';
    const f = await fixture(rules, { '.yarn/patches/keep': 'tracked', '.env.example': 'tracked' }, false, rules, { '.yarn/patches/keep': 'tracked', '.env.example': 'tracked' });
    await fs.mkdir(path.join(f.live, '.yarn/cache'), { recursive: true }); await fs.writeFile(path.join(f.live, '.yarn/cache/item'), 'cache');
    await fs.writeFile(path.join(f.live, '.env.extra'), 'secret');
    if (mode === 'negated-file') await fs.writeFile(path.join(f.live, '.env.example'), 'buyer');
    if (mode === 'negated-directory') { await fs.mkdir(path.join(f.live, '.yarn/patches'), { recursive: true }); await fs.writeFile(path.join(f.live, '.yarn/patches/custom'), 'buyer'); }
    result(await f.advance(), mode === 'carry' ? 'UPDATE_ADVANCED' : 'UPDATE_LOCAL_CHANGES', mode === 'carry' ? 0 : 10);
    if (mode === 'carry') expect(await fs.readFile(path.join(f.live, '.yarn/cache/item'), 'utf8')).toBe('cache');
  });
  it('refuses a changed carried entry while recovering an exchanged swapping journal', async () => {
    const f = await fixture(); await crash(f, 'exchanged'); await fs.appendFile(path.join(f.live, '.env.local'), 'CHANGED=1\n');
    result(await f.advance(), 'UPDATE_CONFLICT', 20);
  });
  it('trims done journals and gates startup by done plus plain HEAD', async () => {
    const f = await fixture(); result(await f.advance(), 'UPDATE_ADVANCED', 0); result(await run(['finish-done', f.newX], f.env), 'UPDATE_DONE', 0);
    const j = JSON.parse(await fs.readFile(f.journal, 'utf8'));
    expect(j.carry).toBeUndefined(); expect(j.oldTree).toBeUndefined(); expect(j.oldConfig).toBeUndefined();
    result(await patched(f, `original=u['inode']
u['inode']=lambda p: -1
assert u['journal_gate'](home,live)
u['inode']=original`, ['check', 'example/board', f.newX, f.predecessors]), 'UPDATE_NONE', 0);
  });
});

it.skipIf(!capable)('checks IPv4 ports when IPv6 is unavailable', async () => {
  const f = await fixture(), proc = await fakeProc(f);
  await fs.unlink(path.join(proc, 'net/tcp6')); await fs.unlink(path.join(proc, 'net/udp6'));
  result(await patched(f, `os.environ['CAMPAIGN_BOARD_PROC_ROOT']=${JSON.stringify(proc)}
class IPv4Only:
    def __init__(self,family,*a):
        if family==socket.AF_INET6: raise OSError(errno.EAFNOSUPPORT,'no IPv6')
    def __enter__(self): return self
    def __exit__(self,*a): pass
    def setsockopt(self,*a): pass
    def bind(self,address): pass
socket.socket=IPv4Only
u['Update'].bound_ports=runpy.run_path(sys.argv[1])['Update'].bound_ports`), 'UPDATE_ADVANCED', 0);
}, 120000);

it.skipIf(!capable)('CI-only crash kills real advance after env move, then recovers its bytes', { timeout: 120000 }, async () => {
  const f = await fixture();
  const before = await fs.readFile(path.join(f.live, '.env.local'));
  const child = spawn('/bin/bash', [script, ...f.args], { env: { ...f.env,
    CAMPAIGN_BOARD_CI_RUNNER: '1', CAMPAIGN_BOARD_CI_UPDATE_CRASH: 'after-env' }, stdio: 'ignore' });
  children.push(child);
  const signal = await new Promise(resolve => child.once('exit', (_code, signal) => resolve(signal)));
  expect(signal).toBe('SIGKILL');
  const journal = JSON.parse(await fs.readFile(f.journal, 'utf8'));
  expect(journal.state).toBe('moving:0');
  expect(journal.carry[0].path).toBe('.env.local');
  await expect(fs.stat(path.join(f.live, '.env.local'))).rejects.toThrow();
  expect(await fs.readFile(path.join(journal.staging, '.env.local'))).toEqual(before);
  result(await f.advance(), 'UPDATE_ROLLED_BACK');
  expect(await fs.readFile(path.join(f.live, '.env.local'))).toEqual(before);
  expect(await fs.readFile(path.join(f.live, '.git/HEAD'), 'utf8')).toBe(f.oldX + '\n');
});
