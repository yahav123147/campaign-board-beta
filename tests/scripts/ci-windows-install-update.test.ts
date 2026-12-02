import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import yaml from 'js-yaml';
import { selectMode, runInstallation } from '../../scripts/ci-windows-install.mjs';
import { PUBLISHED, verifyPublishedZip, publishedBootstrap, assertSnapshot, assertPreserved,
  createUpdateActions, runPublishedUpdate, crashEnvironment, runUpdateLeg, downloadSpec,
  unreadablePids, probeUnreadable } from '../../scripts/ci-windows-install-update.mjs';

it('extracts only bounded positive PIDs from proc-unreadable diagnostic lines', () => {
  const line = '@@diag update reason=proc-unreadable pid=6514 comm=unknown inode=0';
  expect(unreadablePids(line + '\r\n' + line + '\n@@diag update reason=proc-unreadable pid=1')).toEqual([6514, 1]);
  for (const invalid of ['0', '-1', '01', '2147483648', '9007199254740993', '12;id', '12x']) {
    expect(unreadablePids(line.replace('6514', invalid))).toEqual([]);
  }
  expect(unreadablePids('prefix ' + line + '\n' + line.replace('proc-unreadable', 'folder-use'))).toEqual([]);
});

it.each(['ok', 'timeout', 'exit', 'throw'])('probes unreadable processes as root over stdin (%s)', async mode => {
  const calls: any[] = [], logs: string[] = [];
  await probeUnreadable({ root: process.cwd(), env: {}, name: 'runner', pid: 6514,
    emit: (line: string) => logs.push(line), capture: async (spec: any) => {
      calls.push(spec);
      if (mode === 'throw') throw Error('capture failed');
      return {stdout:'@@ci unreadable pid=6514 Name=(sd-pam)\n', exitCode:mode === 'exit' ? 1 : 0, timedOut:mode === 'timeout'};
    } });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ executable:'wsl.exe', timeoutMs:60000,
    args:['-d','Ubuntu-24.04','-u','root','--exec','/usr/bin/env','-i','/usr/bin/python3','-I','-','6514','runner'],
    env:{WSL_UTF8:'1',WSLENV:''} });
  expect(calls[0].stdin).toBe(await fs.readFile('scripts/ci-windows-install-unreadable-probe.py','utf8'));
  if (mode === 'ok') expect(logs).toEqual(['@@ci unreadable pid=6514 Name=(sd-pam)']);
  else expect(logs.at(-1)).toBe('@@ci unreadable pid=6514 probe=unavailable');
});

it('collects worker stderr evidence before propagating the original diagnostics error', async () => {
  const f = await actionFixture();
  try {
    await fs.mkdir(f.directory + '/CampaignBoard');
    await fs.writeFile(f.directory + '/CampaignBoard/advance.stderr.log', '@@diag update reason=proc-unreadable pid=6514 comm=unknown inode=0\n');
    f.options.base = async () => { throw Error('original failure'); };
    await expect(createUpdateActions(f.options)('advance-diagnostics', f.context)).rejects.toThrow('original failure');
    expect(f.calls.map(c => c.step)).toEqual(['unreadable-probe']);
    expect(f.calls[0].args.at(-2)).toBe('6514');
  } finally { await fs.rm(f.directory, {recursive:true,force:true}); }
});

it('prints process and ancestor evidence, counts only board fds, and tolerates vanished processes', async () => {
  const code = String.raw`
import pathlib,runpy,tempfile,types
from unittest.mock import patch
probe=runpy.run_path('scripts/ci-windows-install-unreadable-probe.py')['probe']
with tempfile.TemporaryDirectory() as tmp:
    root=pathlib.Path(tmp); proc=root/'proc'; board=root/'home with spaces/campaign-board'
    proc.mkdir(); (proc/'uptime').write_text('12345.67 999.00\n')
    for pid,parent in ((6514,12),(12,1),(1,0)):
        p=proc/str(pid); (p/'fd').mkdir(parents=True)
        (p/'status').write_text(f'Name:\t(sd-pam)\nPPid:\t{parent}\nUid:\t1000 1000 1000 1000\nGid:\t1000 1000 1000 1000\nNoNewPrivs:\t0\nSeccomp:\t2\nCapInh:\t0000\nCapPrm:\t0001\nCapEff:\t0001\nCapBnd:\tffff\nCapAmb:\t0000\n')
        (p/'stat').write_text(f'{pid} (name with ) space) S {parent} 0 0 0 0 4194560 ' + '0 '*12 + '777\n')
        (p/'ns').mkdir(); (p/'ns/user').symlink_to('user:[4026531837]'); (p/'ns/pid').symlink_to('pid:[4026531836]')
        (p/'comm').write_text('(sd-pam)\n')
        (p/'cmdline').write_bytes(b'program\0--argument\0line\nbreak\0')
        (p/'exe').symlink_to('/usr/bin/program'); (p/'cwd').symlink_to(board)
        for fd,target in enumerate([str(board/'file'),str(board/'removed')+' (deleted)',str(board)+'-other/file','socket:[1]']):
            (p/'fd'/str(fd)).symlink_to(target)
    lines=[]; probe(6514,board,proc,lines.append)
    for pid in (6514,12,1):
        prefix=f'@@ci unreadable pid={pid} '
        assert prefix+'board_fds=2' in lines, lines
        assert prefix+'stat_flags=4194560' in lines
        assert prefix+'stat_starttime=777' in lines
        assert prefix+'uptime=12345.67 999.00' in lines
        assert prefix+'ns_user=user:[4026531837]' in lines
        assert prefix+'ns_pid=pid:[4026531836]' in lines
        for field in ('proc_uid','proc_gid','status_uid','status_gid','CapInh','CapPrm','CapEff','CapBnd','CapAmb'):
            assert any(line.startswith(prefix+field+'=') for line in lines)
        assert not any(' Dumpable=' in line for line in lines)
        assert prefix+'cmdline=program --argument line\\nbreak ' in lines
        for field in ('Name','PPid','Uid','Gid','NoNewPrivs','Seccomp','comm','exe','cwd'):
            assert any(line.startswith(prefix+field+'=') for line in lines)
    assert all('\n' not in line for line in lines)
    lines=[]; probe(999,board,proc,lines.append)
    assert '@@ci unreadable pid=999 gone=1' in lines
    assert '@@ci unreadable pid=6514 CapPrm=0001' in lines
    assert '@@ci unreadable pid=12 PPid=1' in lines
    # Root-owned status alone qualifies; effective root and ordinary users do not.
    for pid,uid,caps in ((20,1000,'0'),(21,0,'1'),(22,1000,'0')):
        p=proc/str(pid); p.mkdir()
        (p/'status').write_text(f'Name: candidate\nPPid: 1\nUid: 1000 {uid} 1000 1000\nCapPrm: {caps}\n')
    original=pathlib.Path.stat
    def owner(p,*args,**kwargs):
        if p == proc/'20': return types.SimpleNamespace(st_uid=1000,st_gid=1000,st_mode=0o40755)
        if p.name=='status': return types.SimpleNamespace(st_uid=0 if p.parent.name=='20' else 1000,st_gid=0)
        return original(p,*args,**kwargs)
    with patch.object(pathlib.Path,'stat',owner):
        lines=[]; probe(999,board,proc,lines.append)
    assert '@@ci unreadable pid=20 status_uid=0' in lines
    assert '@@ci unreadable pid=20 status_gid=0' in lines
    assert '@@ci unreadable pid=20 proc_uid=1000' in lines
    assert '@@ci unreadable pid=20 proc_gid=1000' in lines
    assert not any('pid=21 ' in line or 'pid=22 ' in line for line in lines)
    for pid in range(30,50):
        p=proc/str(pid); p.mkdir(); (p/'status').write_text('PPid: 1\nUid: 1000 1000 1000 1000\nCapPrm: 1\n')
    lines=[]; probe(999,board,proc,lines.append)
    detailed={line.split()[2] for line in lines if ' gone=' in line}
    assert len(detailed)==8, detailed
    assert any('limit=pids' in line for line in lines), lines
    # The cooperative deadline also bounds a long sweep.
    tick=iter(range(1000))
    lines=[]; probe(999,board,proc,lines.append,clock=lambda:next(tick),budget=2)
    assert any('limit=time' in line for line in lines), lines
print('ok')
`;
  const result = await promisify(execFile)('python3', ['-I','-c',code]);
  expect(result.stdout).toBe('ok\n');
});


it('uses one bounded invocation for all unreadable refusals', async () => {
  const f = await actionFixture();
  try {
    await fs.mkdir(f.directory + '/CampaignBoard');
    await fs.writeFile(f.directory + '/CampaignBoard/advance.stderr.log', Array.from({length:20}, (_, i) =>
      `@@diag update reason=proc-unreadable pid=${100 + i}`).join('\n'));
    await createUpdateActions(f.options)('advance-diagnostics', f.context);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].timeoutMs).toBe(60000);
    expect(f.calls[0].args.at(-2)).toBe('100,101,102,103,104,105,106,107');
  } finally { await fs.rm(f.directory, {recursive:true,force:true}); }
});

it('parses update modes strictly without changing Job A', () => {
  expect(selectMode([])).toBe('a');
  expect(selectMode(['--update-from-published'])).toBe('update-from-published');
  expect(selectMode(['--cleanup-update'])).toBe('cleanup-update');
  for (const args of [['--update-from-published', '--a2'], ['--update-from-published', 'extra']]) expect(() => selectMode(args)).toThrow('CI_ARGUMENT_INVALID');
});
it('pins published bytes, X and Y, rejecting a corrupt ZIP before staging', () => {
  expect(PUBLISHED).toEqual({ tag: 'win-v0.1.0', commit: '24430100cbccdaa3e6c7d95d66a04252bf5e89bc',
    guide: '9b5dfd0cee4357515ffa750fdd54609cff9a793d', sha256: 'bb52be78e728bcd92646c8e507e3db1a10b0680162e4246c87a5d92f1f318294' });
  expect(() => verifyPublishedZip(Buffer.from('corrupt'))).toThrow('CI_PUBLISHED_SHA256');
  const bytes = Buffer.from('zip fixture');
  expect(verifyPublishedZip(bytes, createHash('sha256').update(bytes).digest('hex'))).toBeUndefined();
  expect(() => verifyPublishedZip(bytes, 'A'.repeat(64))).toThrow('CI_PUBLISHED_SHA256');
  const spec = downloadSpec({ SystemRoot: 'C:\\Windows' }, 'https://github.com/o/r/releases/download/win-v0.1.0/board.zip', 'old.zip');
  expect(spec.executable).toBe('C:\\Windows\\System32\\curl.exe');
  expect(spec.args).toContain('--fail');
  expect(spec.args).toContain('--proto-redir');
});
it('extracts the published bootstrap verbatim and checks all pins and block uniqueness', () => {
  const body = `$BoardZipUrl = 'https://github.com/o/r/releases/download/${PUBLISHED.tag}/board.zip'\n$BoardZipSha256 = '${PUBLISHED.sha256}'\n$BoardCommit = '${PUBLISHED.commit}'\n`;
  const guide = 'guide\n```powershell bootstrap\n' + body + '```\n';
  expect(publishedBootstrap(guide, 'o/r')).toBe(body);
  expect(() => publishedBootstrap(guide, 'o/other')).toThrow('CI_PUBLISHED_GUIDE');
  expect(() => publishedBootstrap(guide + guide, 'o/r')).toThrow('CI_PUBLISHED_GUIDE');
  expect(() => publishedBootstrap(guide.replace(PUBLISHED.commit, 'a'.repeat(40)), 'o/r')).toThrow('CI_PUBLISHED_GUIDE');
});
const snapshot = () => ({ head: PUBLISHED.commit, trackedClean: true, data: 'a'.repeat(64), runs: 'b'.repeat(64),
  env: 'c'.repeat(64), modules: 'd'.repeat(64), modulesExpected: 'd'.repeat(64), previous: false, journal: null, noUpdateFolders:true });
it('rejects HEAD mismatch, tracked mutations, carry loss and a closed launch gate', () => {
  const before = snapshot(), after = { ...before, head: 'e'.repeat(40), previous: true, journal: 'done' };
  expect(() => assertSnapshot(before, PUBLISHED.commit)).not.toThrow();
  expect(() => assertSnapshot({ ...before, trackedClean: false }, PUBLISHED.commit)).toThrow('CI_TRACKED_CHANGED_AFTER_RUN');
  expect(() => assertSnapshot(before, after.head)).toThrow('CI_HEAD_MISMATCH');
  expect(() => assertPreserved(before, after, after.head)).not.toThrow();
  for (const key of ['data', 'runs', 'env']) expect(() => assertPreserved(before, { ...after, [key]: '0'.repeat(64) }, after.head)).toThrow('CI_BUYER_DATA_CHANGED');
  for (const change of [{ previous: false }, { journal: 'swapped' }, { noUpdateFolders:false }, { modules: '0'.repeat(64) }]) expect(() => assertPreserved(before, { ...after, ...change }, after.head)).toThrow();
  // Dependency rebuilds are permitted when the new lockfile changes.
  expect(() => assertPreserved(before, { ...after, modules: 'f'.repeat(64), modulesExpected: 'f'.repeat(64) }, after.head)).not.toThrow();
});
it('requires an explicit runner guard when arming the crash', () => {
  const env = { CAMPAIGN_BOARD_CI_RUNNER: '1' };
  expect(crashEnvironment(env, true)).toEqual({ ...env, CAMPAIGN_BOARD_TEST: '1', CAMPAIGN_BOARD_CI_UPDATE_CRASH: 'after-env' });
  expect(crashEnvironment(env, false)).toEqual(env);
  expect(() => crashEnvironment({}, true)).toThrow('CI_CRASH_GUARD');
});
function harness(crash = false) {
  const events: string[] = [], context: any = { repository: 'o/r', commit: PUBLISHED.commit, nextCommit: 'e'.repeat(40), name: 'runner' };
  return { events, options: { context, crash,
    effect: async (name: string) => { events.push(name); },
    product: async (_kind: string, step: string) => { events.push(step); return {code:'STATUS_READY'}; },
    worker: async (step: string, accepted: string[]) => { events.push(step + ':' + accepted[0]); return { code: crash && step === 'advance' && accepted.includes('need-user/UPDATE_ROLLED_BACK') ? 'UPDATE_ROLLED_BACK' : 'UPDATE_ADVANCED' }; },
  } };
}
it('keeps the old board open for refusal, then finishes every new guide phase', async () => {
  const h = harness(); await runUpdateLeg(h.options);
  expect(h.events.indexOf('advance:need-user/UPDATE_BOARD_OPEN')).toBeLessThan(h.events.indexOf('stop-board'));
  expect(h.events.indexOf('stop-board')).toBeLessThan(h.events.indexOf('advance:ok/UPDATE_ADVANCED'));
  expect(h.events.slice(0, 13)).toEqual(['buyer-markers','next-release','bootstrap','status','enable-wsl','distro','network','provision:skip/WSLCONF_PRESENT','net-probe:ok/NET_OK','source','update-check','advance:need-user/UPDATE_BOARD_OPEN','stop-board']);
  expect(h.events).toContain('clone:skip/CLONE_PRESENT');
  expect(h.events).toContain('configure:ok/CONFIGURE_PRESENT');
  for (const step of ['node', 'python', 'claude-install', 'deps', 'browser', 'configure', 'doctor']) expect(h.events.some(e => e.startsWith(step + ':'))).toBe(true);
  expect(h.events.indexOf('assert-done')).toBeLessThan(h.events.lastIndexOf('launch-board'));
  expect(h.events.at(-1)).toBe('assert-preserved');
});
it('verifies the moved env before the old shortcut gate, then recovers and opens', async () => {
  const h = harness(true); await runUpdateLeg(h.options);
  expect(h.events).toContain('arm-crash');
  expect(h.events.indexOf('assert-env-moved')).toBeLessThan(h.events.indexOf('crash-launch-gate'));
  expect(h.events.indexOf('crash-launch-gate')).toBeLessThan(h.events.indexOf('advance:need-user/UPDATE_ROLLED_BACK'));
  expect(h.events).toContain('assert-rollback');
  expect(h.events.at(-1)).toBe('assert-preserved');
  expect(h.events.filter(e => e === 'update-check')).toHaveLength(2);
  expect(h.events).toContain('advance:ok/UPDATE_ADVANCED');
});
it('does not launch when the doctor journal gate remains closed', async () => {
  const h = harness(); h.options.effect = async name => { h.events.push(name); if (name === 'assert-done') throw new Error('closed'); };
  await expect(runUpdateLeg(h.options)).rejects.toThrow('closed');
  expect(h.events).not.toContain('launch-board');
});
it('uses the existing dispatchable workflow, free public runner, no secrets, and always cleanup', async () => {
  const workflow: any = yaml.load(await fs.readFile('.github/workflows/windows-install.yml', 'utf8'));
  const job = workflow.jobs['windows-update'];
  expect(workflow.on.workflow_dispatch.inputs.job).toMatchObject({default:'update-also', options:['install','update-also'],
    description: 'Job A (install) always runs; update-also adds the update job'});
  expect(job.if).toBe("github.event.repository.private == false && inputs.job != 'install'");
  expect(job['runs-on']).toBe('windows-2025');
  expect(job['timeout-minutes']).toBe(120);
  expect(workflow.jobs['windows-install'].if).toBe("github.event.repository.private == false");
  expect(workflow.jobs['windows-install'].steps.some((s:any)=>s.run==='node scripts/ci-windows-install.mjs')).toBe(true);
  expect(workflow.permissions).toEqual({ contents: 'read' });
  expect(JSON.stringify(job)).not.toMatch(/secrets\.|self-hosted|large|xlarge/i);
  expect(job.steps.some((s: any) => s.run === 'node scripts/ci-windows-install.mjs --update-from-published')).toBe(true);
  expect(job.steps.at(-1).if).toBe('always()');
  expect(job.steps.at(-1).run).toContain('--cleanup-update');
  expect(job.steps.at(-1).run).toContain('GITHUB_STEP_SUMMARY');
});
it.each([['1', '1', true], ['1', '', false], ['', '1', false], ['', '', false]])('crash gates test=%s runner=%s', async (test, runner, killed) => {
  const code = "import runpy; m=runpy.run_path('install/wsl/update.py'); m['fault']('renamed:0'); print('survived')";
  const result: any = await promisify(execFile)('python3', ['-I', '-c', code], { env: { ...process.env,
    CAMPAIGN_BOARD_TEST: test as string, CAMPAIGN_BOARD_CI_RUNNER: runner as string, CAMPAIGN_BOARD_CI_UPDATE_CRASH: 'after-env' } }).catch(e => e);
  if (killed) expect(result.signal).toBe('SIGKILL'); else expect(result.stdout).toBe('survived\n');
});

it('executes the evidence probe against real files, including tracked bytes and the crash boundary', async () => {
  const code = String.raw`
import hashlib,json,os,pathlib,runpy,tempfile
m=runpy.run_path('scripts/ci-windows-install-update-probe.py')
probe=m['probe']; sha=m['sha']
with tempfile.TemporaryDirectory() as tmp:
    home=pathlib.Path(tmp); live=home/'campaign-board'; state=home/'.campaign-board'
    old='a'*40; new='b'*40
    for p in (live/'.git', live/'install', live/'node_modules', state, home/'business/data'): p.mkdir(parents=True,exist_ok=True)
    (live/'.git/HEAD').write_text(old+'\n')
    (live/'.env.local').write_text('CAMPAIGN_COUNCIL_DATA_DIR='+json.dumps(str(home/'business/data'))+'\n')
    (live/'package-lock.json').write_text('{}')
    (live/'install/tools.lock.json').write_text('{"node":{"version":"24.0.0"}}')
    (live/'node_modules/.campaign-board-lock.sha256').write_text(sha(b'{}')+' 24.0.0\n')
    (live/'tracked.txt').write_text('release bytes')
    tree={'tracked.txt':[sha(b'release bytes'),False]}
    (state/('ci-tracked-'+old+'.json')).write_text(json.dumps(tree))
    os.umask(0o022)
    before=probe('seed',home,'o/r',old,old)
    assert (live/'runs').stat().st_mode & 0o777 == 0o700
    assert (live/'runs/ci-update-finished/run.json').stat().st_mode & 0o777 == 0o600
    assert before['head']==old and before['trackedClean'] and before['modules']==before['modulesExpected']
    assert before['noUpdateFolders']
    assert json.loads((live/'runs/ci-update-finished/run.json').read_text())['stages'][0]['status']=='done'
    (live/'tracked.txt').write_text('Next modified this')
    assert not probe('rollback',home,'o/r',old,old)['trackedClean']
    (live/'tracked.txt').write_text('release bytes'); (live/'tracked.txt').chmod(0o700)
    assert not probe('rollback',home,'o/r',old,old)['trackedClean']
    (live/'tracked.txt').chmod(0o600)
    stage=home/'.campaign-board-update-fixture'; stage.mkdir()
    assert not probe('rollback',home,'o/r',old,old)['noUpdateFolders']
    j={'state':'moving:0','staging':str(stage),'newX':new,'carry':[{'path':'.env.local'}]}
    (state/'update-journal.json').write_text(json.dumps(j))
    assert not probe('env-moved',home,'o/r',new,old)['moved']
    (live/'.env.local').rename(stage/'.env.local')
    assert probe('env-moved',home,'o/r',new,old)['moved']
    (stage/'.env.local').write_text('corrupted')
    assert not probe('env-moved',home,'o/r',new,old)['moved']
    (state/'update-journal.json').write_text(json.dumps({'state':'done','newX':new}))
    assert probe('journal',home,'o/r',new,old)['journal'] is None
    (live/'.git/HEAD').write_text(new+'\n')
    assert probe('journal',home,'o/r',new,old)['journal']=='done'
print('ok')
`;
  const result = await promisify(execFile)('python3', ['-I', '-c', code]);
  expect(result.stdout).toBe('ok\n');
});

it.each(['normal','fail','crash','survivor','survivor-gone','doctor-fail','doctor-timeout'])('runs the shared installation driver with real update orchestration (%s)', async mode => {
  const doctorFailure=mode.startsWith('doctor-');
  const fail=mode==='fail' || doctorFailure, crash=mode==='crash', survivor=mode.startsWith('survivor'); let armed=false;
  const events: string[] = [], calls: any[] = [], rows: any[] = [];
  let time = 0, doctor = 0, advance = 0, clone = 0, answers = 0, provision = 0, checks = 0;
  const advances=crash?['need-user/UPDATE_BOARD_OPEN','fail/PROTOCOL_ERROR','need-user/UPDATE_ROLLED_BACK','ok/UPDATE_ADVANCED']:survivor?['need-user/UPDATE_BOARD_OPEN','need-user/UPDATE_BOARD_OPEN','ok/UPDATE_ADVANCED']:['need-user/UPDATE_BOARD_OPEN','ok/UPDATE_ADVANCED'];
  const pairs: Record<string,string> = { status:'ok/STATUS_READY', bootstrap: 'ok/BOOT_OK', network: 'ok/NET_CLEAN', 'enable-wsl': 'skip/WSL_PRESENT',
    distro: 'ok/DISTRO_OK', source: 'ok/SOURCE_SAVED', 'linux-name': 'ok/LINUX_NAME_SAVED', provision: 'ok/WSLCONF_UPDATED',
    'net-probe': 'ok/NET_OK', node: 'ok/NODE_OK', python: 'ok/PYTHON_OK', 'claude-install': 'ok/CLAUDE_INSTALLED',
    deps: 'ok/DEPS_OK', browser: 'ok/BROWSER_OK', configure: 'ok/CONFIGURE_PRESENT', shortcut: 'ok/SHORTCUT_CREATED',
    'login-wait': 'ok/CLAUDE_READY', 'update-check': 'ok/UPDATE_AVAILABLE' };
  const result = await runInstallation({ platform: 'win32', mode: 'update',
    env: { RUNNER_ENVIRONMENT: 'github-hosted', GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: 'e'.repeat(40),CAMPAIGN_BOARD_CI_RUNNER:'1' },
    clock: { now: () => time, sleep: async (ms: number) => { time += ms; } }, emit: () => {}, record: async (r: any) => { rows.push(r); },
    diagnose: async () => { events.push('diagnose'); },
    runner: async (spec: any) => {
      spec={...spec,env:crashEnvironment(spec.env,armed && spec.step==='advance' && spec.operation==='start')};
      calls.push(spec); time += 10;
      let pair = pairs[spec.step];
      if (spec.operation === 'start') pair = 'start/WORKER_STARTED';
      else if (spec.step === 'doctor') pair = doctor++ === 0 ? 'fail/DOCTOR_FAIL' : doctorFailure && doctor > 2 ? (mode === 'doctor-timeout' ? 'fail/STEP_TIMEOUT' : 'fail/DOCTOR_FAIL') : 'ok/DOCTOR_OK';
      else if (spec.step === 'advance') pair = advances[advance++];
      else if (spec.step === 'update-check') pair = crash && checks++ > 0 ? 'need-user/UPDATE_JOURNAL_PENDING' : 'ok/UPDATE_AVAILABLE';
      else if (spec.step === 'provision') pair = provision++===0?'ok/WSLCONF_UPDATED':'skip/WSLCONF_PRESENT';
      else if (spec.step === 'clone') pair = clone++ === 0 ? 'ok/CLONE_OK' : 'skip/CLONE_PRESENT';
      else if (spec.step === 'answers-ready') pair = answers++ === 0 ? 'need-user/ANSWERS_NONE' : 'ok/CONFIGURE_READY';
      else if (spec.step === 'claude-status') pair = spec.kind === 'phase' ? 'need-user/CLAUDE_LOGIN' : 'ok/CLAUDE_READY';
      const [status, code] = pair.split('/');
      return { stdout: `@@board step=${spec.step} status=${status} code=${code}\n`, exitCode: { start: 0, ok: 0, skip: 0, fail: 20, 'need-user': 10 }[status] };
    },
    actions: async (action: string) => {
      events.push(action);
      if(action==='arm-crash')armed=true; if(action==='disarm-crash')armed=false;
      if (mode === 'fail' && action === 'assert-done') throw new Error('CI_LAUNCH_GATE_CLOSED');
      if (action === 'release') return { commit: PUBLISHED.commit, nextCommit: 'e'.repeat(40), curlPrefix: 'fake' };
      if (action === 'linux-user') return 'runner';
      if (action === 'assert-server') return {server:mode === 'survivor-gone' ? 'gone' : 'running'};
    },
    afterLaunch: (helpers: any) => runUpdateLeg({...helpers,crash,survivor}),
  });
  expect(result).toBe(fail ? 1 : 0);
  expect(events.at(-1)).toBe('cleanup');
  expect(events.filter(e => e === 'doctor-diagnostics')).toHaveLength(doctorFailure ? 2 : 1);
  if (doctorFailure) {
    expect(events).not.toContain('assert-done');
    expect(events.lastIndexOf('doctor-diagnostics')).toBeLessThan(events.indexOf('cleanup'));
  }
  expect(events.filter(e => e === 'advance-diagnostics')).toHaveLength(crash ? 3 : survivor ? 2 : 1);
  expect(events).not.toContain('preview-fixture');
  expect(calls.filter(c => c.step === 'source').map(c => c.args.at(-1))).toEqual([
    expect.stringContaining(PUBLISHED.commit), expect.stringContaining('e'.repeat(40)),
  ]);
  expect(events.filter(e => e === 'launch-board')).toHaveLength(fail ? 1 : mode === 'survivor-gone' ? 3 : 2);
  const armedCalls=calls.filter(c=>c.env.CAMPAIGN_BOARD_CI_UPDATE_CRASH==='after-env');
  expect(armedCalls).toHaveLength(crash?1:0);
  if(crash)expect(armedCalls[0]).toMatchObject({step:'advance',operation:'start'});
  if(survivor)expect(calls.filter(c=>c.args.some((a:string)=>a.includes('--stop-board')))).toHaveLength(1);
  if (mode === 'fail') expect(rows.at(-1).got).toBe('CI_LAUNCH_GATE_CLOSED');
  if (doctorFailure) expect(rows.at(-1).got).toBe(mode === 'doctor-timeout' ? 'fail/STEP_TIMEOUT' : 'fail/DOCTOR_FAIL');
});

it('rejects forward recovery at the pre-swap crash boundary', async () => {
  const h = harness(true);
  h.options.worker = async (step, accepted) => { h.events.push(step); return {code:'UPDATE_ADVANCED'}; };
  await expect(runUpdateLeg(h.options)).rejects.toThrow('CI_CRASH_RECOVERY');
  expect(h.events).not.toContain('assert-done');
});
it.each(['running', 'gone'])('exercises explicit stop-board recovery with server %s', async server => {
  const h = harness(); const calls: any[] = [];
  h.options.worker = async (...args) => { calls.push(args); h.events.push(args[0]); return {code:'UPDATE_ADVANCED'}; };
  const effect = h.options.effect;
  await runUpdateLeg({...h.options, survivor:true, effect: async (...args) => {
    await effect(...args);
    if (args[0] === 'assert-server') return {server};
  }});
  const launches = h.events.flatMap((event, index) => event === 'launch-board' ? [index] : []);
  expect(launches).toHaveLength(server === 'gone' ? 2 : 1);
  if (server === 'gone') {
    expect(launches[0]).toBeGreaterThan(h.events.indexOf('assert-server'));
    expect(launches[0]).toBeLessThan(h.events.indexOf('advance'));
  }
  expect(h.events).toContain('doctor');
  expect(h.events).toContain('assert-done');
  expect(h.events.indexOf('kill-launcher')).toBeLessThan(h.events.indexOf('assert-server'));
  expect(h.events.indexOf('assert-server')).toBeLessThan(h.events.indexOf('advance'));
  expect(calls.filter(c => c[0] === 'advance')).toEqual([
    ['advance',['need-user/UPDATE_BOARD_OPEN']], ['advance',['need-user/UPDATE_BOARD_OPEN']],
    ['advance',['ok/UPDATE_ADVANCED'],['--stop-board']],
  ]);
  expect(h.events).not.toContain('stop-board');
  expect(h.events.at(-1)).toBe('assert-preserved');
});

async function actionFixture() {
  const directory = await fs.mkdtemp('/tmp/board-update-actions-');
  const env = {LOCALAPPDATA:directory, SystemRoot:'C:\\Windows', CAMPAIGN_BOARD_CI_RUNNER:'1'};
  const events: string[] = [], calls: any[] = [], logs: string[] = [];
  const assets: any = {directory}; const crashState = {armed:false};
  const context: any = {repository:'o/r',commit:'e'.repeat(40),nextCommit:'e'.repeat(40),name:'runner'};
  const capture = async (spec: any) => {
    calls.push(spec); events.push(spec.step);
    if (spec.step === 'download-published') await fs.writeFile(spec.args.at(-2), 'fixture');
    if (spec.step === 'download-guide') await fs.writeFile(spec.args.at(-2), '```powershell bootstrap\n' + (await fs.readFile('install/windows/bootstrap.ps1','utf8')).split('\n').find(line=>line.trim().startsWith('$tokens =')) + '\n' +
      `$BoardZipUrl = 'https://github.com/o/r/releases/download/${PUBLISHED.tag}/board.zip'\n$BoardZipSha256 = '${PUBLISHED.sha256}'\n$BoardCommit = '${PUBLISHED.commit}'\n` + '```\n');
    return {exitCode:0, stdout:'{"noServer":true}'};
  };
  const options: any = {root:process.cwd(), directory,env,capture,emit:(s:string)=>logs.push(s),base:async()=>{},assets,crashState,
    request:async()=>{throw Error('closed')}, verifyZip:()=>events.push('sha')};
  return {directory,env,events,calls,logs,assets,context,options};
}
it('downloads then verifies sha and guide pins before staging any published bytes', async () => {
  const f = await actionFixture();
  try {
    const action = createUpdateActions(f.options);
    await action('release',f.context);
    expect(f.events).toEqual(['download-published','sha','download-guide']);
    expect(await fs.readFile(f.directory+'/CampaignBoard/bootstrap.ps1','utf8')).toContain(PUBLISHED.commit);
    await fs.rm(f.directory+'/CampaignBoard',{recursive:true});
    f.assets.published=undefined;
    f.options.verifyZip=()=>{throw Error('CI_PUBLISHED_SHA256')};
    await expect(createUpdateActions(f.options)('release',f.context)).rejects.toThrow('CI_PUBLISHED_SHA256');
    await expect(fs.access(f.directory+'/CampaignBoard')).rejects.toThrow();
    f.options.verifyZip=()=>{};
    const capture=f.options.capture;
    f.options.capture=async (spec:any)=>{const result=await capture(spec); if(spec.step==='download-guide') await fs.writeFile(spec.args.at(-2),'invalid guide'); return result;};
    await expect(createUpdateActions(f.options)('release',f.context)).rejects.toThrow('CI_PUBLISHED_GUIDE');
    await expect(fs.access(f.directory+'/CampaignBoard')).rejects.toThrow();
  } finally { await fs.rm(f.directory,{recursive:true,force:true}); }
});
it('stages the next release with the requested X', async () => {
  const f=await actionFixture();
  try {
    f.assets.next={sha256:'a'.repeat(64),zip:f.directory+'/next.zip'};
    await createUpdateActions(f.options)('next-release',f.context);
    expect(await fs.readFile(f.directory+'/CampaignBoard/bootstrap.ps1','utf8')).toContain(`$BoardCommit = '${f.context.nextCommit}'`);
  } finally {await fs.rm(f.directory,{recursive:true,force:true});}
});
it.each(['closed','http','redirect','cancel-fails'])('assertStopped requires every port closed (%s)',async mode=>{
  const f=await actionFixture();
  try {
    let count=0;
    f.options.request=async()=>{count++; if(mode==='closed')throw Error('closed'); return {status:mode==='http'?200:302,body:{cancel:async()=>{if(mode==='cancel-fails')throw Error('cancel');}}};};
    const pending=createUpdateActions(f.options)('assert-stopped',f.context);
    if(mode==='closed')await pending; else await expect(pending).rejects.toThrow('CI_BOARD_STILL_OPEN');
    expect(count).toBe(10);
  }finally{await fs.rm(f.directory,{recursive:true,force:true});}
});
it.each(['ok','exit','text','timeout','truncated','windows','linux'])('checks all crash launch gate evidence (%s)',async mode=>{
  const f=await actionFixture();
  try {
    const catalog=f.directory+'/CampaignBoard/releases/'+PUBLISHED.commit+'/install';
    await fs.mkdir(catalog,{recursive:true}); await fs.writeFile(catalog+'/messages-he.json',JSON.stringify({'launcher.failed':'Failed safely'}));
    f.options.capture=async(spec:any)=>{
      f.calls.push(spec);
      if(spec.step==='crash-launch-gate'){
        await fs.writeFile(f.directory+'/crash-launch.stdout',mode==='text'?'wrong':'Failed safely');
        return {exitCode:mode==='exit'?0:20,timedOut:mode==='timeout',truncated:mode==='truncated'};
      }
      return {exitCode:0,stdout:JSON.stringify({noServer:mode!=='linux'})};
    };
    if(mode==='windows')f.options.request=async()=>({body:{cancel:async()=>{}}});
    const pending=createUpdateActions(f.options)('crash-launch-gate',f.context);
    if(mode==='ok'){
      await pending;
      const probe=f.calls.at(-1); expect(probe.args).toContain('-'); expect(probe.args).not.toContain('-c'); expect(probe.stdin).toContain('def probe(');
    }else await expect(pending).rejects.toThrow(/^CI_/);
  }finally{await fs.rm(f.directory,{recursive:true,force:true});}
});
it.each(['ok','first-fails','ownership','pins','shortcut','distro','state','cleanup'])('records all leg and transition outcomes (%s)',async mode=>{
  const directory=await fs.mkdtemp('/tmp/board-update-driver-'), events:string[]=[], logs:string[]=[];
  const env={RUNNER_TEMP:directory,LOCALAPPDATA:directory+'/local',SystemRoot:'C:\\Windows',RUNNER_ENVIRONMENT:'github-hosted',GITHUB_ACTIONS:'true',CAMPAIGN_BOARD_CI_RUNNER:'1',GITHUB_REPOSITORY:'o/r',GITHUB_SHA:mode==='pins'?'bad':'e'.repeat(40)};
  await fs.mkdir(env.LOCALAPPDATA);
  try {
    const code=await runPublishedUpdate({platform:'win32',env,emit:(s:string)=>logs.push(s),cleanup:mode==='cleanup',
      captureFactory:()=>({last:()=>undefined,capture:async(spec:any)=>{events.push(spec.step);return {exitCode:spec.step.endsWith(mode)?1:0};}}),
      actionsFactory:({directory:legDir}:any)=>async(action:string)=>{if(action==='cleanup')events.push('cleanup/'+legDir.split('/').at(-1));},
      install:async(options:any)=>{
        const leg=options.leg; events.push('install/'+leg);
        if(mode!=='state')await fs.mkdir(env.LOCALAPPDATA+'/CampaignBoard');
        if(mode!=='ownership')await fs.writeFile(directory+'/job-update/'+leg+'/distro-registered','Ubuntu-24.04\n');
        return mode==='first-fails'?1:0;
      },
    });
    if(mode==='cleanup'){expect(code).toBe(0);expect(events).toEqual(['cleanup/update','cleanup/crash','cleanup/survivor']);return;}
    if(mode==='ok'){
      expect(code).toBe(0);expect(events).toEqual(['install/update','update-shortcut','update-distro','install/crash','crash-shortcut','crash-distro','install/survivor']);
      expect((await fs.readdir(env.LOCALAPPDATA)).filter(n=>n.startsWith('CampaignBoard-ci-'))).toHaveLength(2);
    }else{
      expect(code).not.toBe(0);expect(events).not.toContain('install/crash');
      const summary=await fs.readFile(directory+'/job-update/summary.md','utf8');
      expect(summary).toContain('windows-update');expect(summary).toContain('ci-windows-install-update.mjs');
      if(mode!=='first-fails')expect(summary).toContain('transition/');
    }
  }finally{await fs.rm(directory,{recursive:true,force:true});}
});

it('arms only the crashing advance start through the actual published-driver wiring', async () => {
  const directory=await fs.mkdtemp('/tmp/board-update-wiring-'), calls:any[]=[];
  const env={RUNNER_TEMP:directory,LOCALAPPDATA:directory+'/local',RUNNER_ENVIRONMENT:'github-hosted',GITHUB_ACTIONS:'true',CAMPAIGN_BOARD_CI_RUNNER:'1',GITHUB_REPOSITORY:'o/r',GITHUB_SHA:'e'.repeat(40)};
  try {
    await runPublishedUpdate({platform:'win32',env,emit:()=>{},
      captureFactory:()=>({last:()=>undefined,capture:async(spec:any)=>{calls.push(spec);return {exitCode:0};}}),
      actionsFactory:()=>async()=>{},
      install:async({actions,runner}:any)=>{
        const context={}; const clean={CAMPAIGN_BOARD_CI_RUNNER:'1'};
        await actions('arm-crash',context);
        for(const [step,operation] of [['advance','start'],['advance','wait'],['clone','start']]) await runner({step,operation,env:clean});
        await actions('disarm-crash',context);
        await runner({step:'advance',operation:'start',env:clean});
        return 1; // Stop before transitions; this test isolates driver wiring.
      },
    });
    expect(calls.map(c=>c.env.CAMPAIGN_BOARD_CI_UPDATE_CRASH)).toEqual(['after-env',undefined,undefined,undefined]);
    expect(calls.map(c=>c.env.CAMPAIGN_BOARD_TEST)).toEqual(['1',undefined,undefined,undefined]);
  }finally{await fs.rm(directory,{recursive:true,force:true});}
});
it('feeds multiline probe source over capture stdin without argv quoting', async () => {
  const directory=await fs.mkdtemp('/tmp/board-update-stdin-');
  try {
    const {createCapture}=await import('../../scripts/ci-windows-install.mjs');
    const {capture}=createCapture(directory,process.env);
    const stdin='first "quoted" line\nsecond \'quoted\' line\n';
    const result=await capture({step:'stdin',executable:process.execPath,args:['-e','process.stdin.pipe(process.stdout)'],stdin,timeoutMs:10000});
    expect(result).toMatchObject({exitCode:0,stdout:stdin,timedOut:false});
  }finally{await fs.rm(directory,{recursive:true,force:true});}
});
it.each(['ok', 'http', 'launcher', 'identity', 'replaced'])('requires WSL launcher and server identity evidence (%s)', async mode => {
  const f = await actionFixture();
  try {
    let probes = 0;
    f.options.capture = async (spec: any) => {
      f.calls.push(spec); probes++;
      return {exitCode:0, stdout:JSON.stringify({launcherGone:mode !== 'launcher', pid:42,
        started: mode === 'identity' ? null : mode === 'replaced' && probes > 1 ? 'start=boot:51' : 'start=boot:50', port:4313})};
    };
    f.options.request = async (url: string) => {
      expect(url).toBe('http://127.0.0.1:4313');
      return {status:200,text:async()=>mode === 'http' ? 'another app' : '<html lang="he" dir="rtl"> --font-heebo /_next/'};
    };
    const action = createUpdateActions(f.options);
    const pending = async () => { await action('kill-launcher', f.context); await action('assert-server', f.context); };
    if (mode === 'ok') await pending(); else await expect(pending()).rejects.toThrow(/^CI_/);
    expect(f.calls[0].executable).toBe('wsl.exe');
    expect(f.calls[0].args).toContain('kill-launcher');
    expect(f.calls[0].args.slice(0,4)).toEqual(['-d','Ubuntu-24.04','-u','runner']);
    expect(f.calls[0].stdin).toContain('signal.SIGKILL');
    expect(f.calls.some(c => c.executable === 'taskkill.exe')).toBe(false);
  } finally { await fs.rm(f.directory,{recursive:true,force:true}); }
});
it.each(['kill-launcher', 'survivor'])('reports a server that disappears during %s', async goneAt => {
  const f = await actionFixture();
  try {
    f.options.capture = async (spec: any) => {
      f.calls.push(spec);
      return {exitCode:0, stdout:JSON.stringify({launcherGone:true, pid:42,
        started:'start=boot:50', port:4313,
        ...(spec.step === goneAt || spec.step === 'survivor' ? {server:'gone'} : {})})};
    };
    f.options.request = async () => { throw Error('must not probe HTTP for a gone server'); };
    const action = createUpdateActions(f.options);
    await action('kill-launcher', f.context);
    expect(await action('assert-server', f.context)).toMatchObject({server:'gone'});
    expect(f.logs).toContain('@@ci survivor=not-reproducible server-died-with-launcher=1');
  } finally { await fs.rm(f.directory,{recursive:true,force:true}); }
});
it('prints Job A redacted tails for update failures and labels the correct driver',async()=>{
  const directory=await fs.mkdtemp('/tmp/board-update-diagnostics-'),logs:string[]=[];
  const env={RUNNER_TEMP:directory,LOCALAPPDATA:directory+'/local',RUNNER_ENVIRONMENT:'github-hosted',GITHUB_ACTIONS:'true',CAMPAIGN_BOARD_CI_RUNNER:'1',GITHUB_REPOSITORY:'o/r',GITHUB_SHA:'e'.repeat(40)};
  const stdoutFile=directory+'/phase.stdout.log',stderrFile=directory+'/phase.stderr.log';
  try{
    await fs.writeFile(stdoutFile,'safe progress\nAuthorization: private-value\n'+JSON.stringify({env:'c'.repeat(64)})+'\n');await fs.writeFile(stderrFile,'token=private-value\n');
    await runPublishedUpdate({platform:'win32',env,emit:(line:string)=>logs.push(line),
      captureFactory:()=>({capture:async()=>({exitCode:1}),last:()=>({step:'next-release',stdoutFile,stderrFile})}),
      actionsFactory:()=>async()=>{},
      install:async({diagnose}:any)=>{await diagnose('next-release');return 1;},
    });
    expect(logs.join('\n')).toContain('safe progress');expect(logs.join('\n')).toContain('[redacted]');
    expect(logs.join('\n')).not.toContain('private-value');
    expect(logs.join('\n')).not.toContain('c'.repeat(64));
    expect(logs.join('\n')).toContain('windows-update driver=ci-windows-install-update.mjs');
  }finally{await fs.rm(directory,{recursive:true,force:true});}
});

it('kills exactly the owned launch.sh and validates surviving server start time', async () => {
  const code = String.raw`
import json,os,pathlib,runpy,shutil,signal,tempfile,types
from unittest.mock import patch
u=runpy.run_path('scripts/ci-windows-install-update-probe.py')
with tempfile.TemporaryDirectory() as tmp:
    home=pathlib.Path(tmp); live=home/'campaign-board'; state=home/'.campaign-board'; proc=home/'proc'
    state.mkdir(); (proc/'sys/kernel/random').mkdir(parents=True)
    (proc/'sys/kernel/random/boot_id').write_text('boot\n')
    def process(pid, command):
        p=proc/str(pid); p.mkdir(exist_ok=True)
        (p/'stat').write_text(str(pid)+' (test) S 1 '+'0 '*17+'50\n')
        (p/'cmdline').write_bytes(b'\0'.join(os.fsencode(v) for v in command)+b'\0')
    launcher=str(live/'install/wsl/launch.sh')
    process(41, ['/usr/bin/bash', '--norc', '-p', launcher]); process(42, ['node', 'next', 'dev'])
    process(43, ['/bin/bash', '/other/launch.sh'])
    process(44, ['/bin/echo', launcher])
    process(45, ['/usr/bin/bash', '--norc', '-p', launcher])
    (state/'server.json').write_text(json.dumps(dict(pid=42,started='start=boot:50',port=4313,boardRoot=str(live))))
    original=pathlib.Path.stat
    def owner(p,*args,**kwargs):
        if p == proc/'45': return types.SimpleNamespace(st_uid=os.getuid()+1)
        return original(p,*args,**kwargs)
    kills=[]
    def kill(pid,sig):
        kills.append((pid,sig)); shutil.rmtree(proc/str(pid))
    with patch.object(pathlib.Path,'stat',owner), patch.object(u['os'],'kill',kill):
        proof=u['survivor'](home,kill_launcher=True,proc=proc)
        assert kills == [(41,signal.SIGKILL)], kills
        assert proof == dict(launcherGone=True,pid=42,started='start=boot:50',port=4313), proof
        assert u['survivor'](home,proc=proc) == proof
        process(41, ['/usr/bin/bash', '--norc', '-p', launcher])
        try: u['survivor'](home,proc=proc); assert False, 'launcher remains'
        except ValueError: pass
        process(46, ['/usr/bin/bash', '--norc', '-p', launcher])
        try: u['survivor'](home,kill_launcher=True,proc=proc); assert False, 'ambiguous launcher'
        except ValueError: pass
        assert len(kills)==1
        shutil.rmtree(proc/'41'); shutil.rmtree(proc/'46')
        (proc/'42/stat').write_text('42 (test) S 1 '+'0 '*17+'51\n')
        try: u['survivor'](home,proc=proc); assert False, 'stale server'
        except ValueError: pass
        # A zombie (exited, not yet reaped) is reported as gone, not a survivor.
        (proc/'42/stat').write_text('42 (test) Z 1 '+'0 '*17+'50\n')
        assert u['survivor'](home,proc=proc) == dict(proof,server='gone')
        shutil.rmtree(proc/'42')
        gone=dict(proof,server='gone')
        assert u['survivor'](home,proc=proc) == gone
        process(42, ['node', 'next', 'dev'])
        process(41, ['/usr/bin/bash', '--norc', '-p', launcher])
        def kill_session(pid,sig):
            kill(pid,sig); shutil.rmtree(proc/'42')
        with patch.object(u['os'],'kill',kill_session):
            assert u['survivor'](home,kill_launcher=True,proc=proc) == gone
print('ok')
`;
  const result = await promisify(execFile)('python3', ['-I', '-c', code]);
  expect(result.stdout).toBe('ok\n');
});
