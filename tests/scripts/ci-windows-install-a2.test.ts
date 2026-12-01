import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { powershells } from '../install/shells';
import { evidenceLines, stageEvidenceSnapshot } from '../../scripts/ci-windows-a2-evidence.mjs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { runInstallation, selectMode, productCommand, WSL_CONF, BOARD_MARKER } from '../../scripts/ci-windows-install.mjs';
import { a2Scripts, createController, createA2Actions, createA2Runner, closeA2, requestLine, runA2, A2_STEPS } from '../../scripts/ci-windows-install-a2.mjs';
const yaml = createRequire(import.meta.url)('js-yaml');
const env = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', GITHUB_REPOSITORY: 'fixture-owner/fixture-project', GITHUB_SHA: 'a'.repeat(40) };
const roots: string[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });
const temp = async () => { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'a2-install-')); roots.push(root); return root; };
const publicLine = /^@@ci (?:step=[a-z0-9-]+ result=(?:unexpected\/)?(?:[a-z-]+|[A-Z0-9_]+)(?:\/[A-Z0-9_]+)? seconds=\d+|worker step=[a-z-]+ start=-?\d+ waits=\d+ got=[a-z-]+\/[A-Z0-9_]+|a2-[a-z-]+=(?:[a-z0-9_-]+|\d+))$/;
function harness(overrides: Record<string, string[]> = {}) {
  const events: string[] = [], output: string[] = [];
  let doctors = 0;
  const pairs: Record<string, string> = { bootstrap: 'ok/BOOT_OK', network: 'ok/NET_CLEAN', 'enable-wsl': 'skip/WSL_PRESENT', distro: 'ok/DISTRO_OK', ca: 'skip/NET_CLEAN', source: 'ok/SOURCE_SAVED', 'linux-name': 'ok/LINUX_NAME_SAVED', provision: 'ok/WSLCONF_UPDATED', 'net-probe': 'ok/NET_OK', clone: 'ok/CLONE_OK', node: 'ok/NODE_OK', python: 'ok/PYTHON_OK', 'claude-install': 'ok/CLAUDE_INSTALLED', 'claude-status': 'need-user/CLAUDE_LOGIN', deps: 'ok/DEPS_OK', browser: 'ok/BROWSER_OK', 'answers-ready': 'need-user/ANSWERS_NONE', 'login-wait': 'ok/CLAUDE_READY', configure: 'ok/CONFIGURE_OK', shortcut: 'ok/SHORTCUT_CREATED' };
  const options = { mode: 'a2', platform: 'win32', env, clock: { now: () => 0, sleep: async () => {} },
    runner: async (spec: { step: string; operation?: string }) => {
      events.push(spec.operation ? `${spec.operation}-${spec.step}` : spec.step);
      if (spec.operation === 'start') return { stdout: `@@board step=${spec.step} status=start code=WORKER_STARTED\n`, exitCode: 0 };
      const [status, code] = (overrides[spec.step]?.shift() ?? (spec.step === 'doctor' ? doctors++ ? 'ok/DOCTOR_OK' : 'fail/DOCTOR_FAIL' : pairs[spec.step])).split('/');
      return { stdout: `private Hebrew path\n@@board step=${spec.step} status=${status} code=${code}\n`, exitCode: ({ ok: 0, skip: 0, 'need-user': 10, fail: 20, running: 30 } as Record<string, number>)[status] };
    }, actions: async (step: string) => { events.push(step); if (step === 'linux-user') return 'board'; if (step === 'release') return { curlPrefix: 'C:/temp/fake-curl.mjs' }; },
    emit: (line: string) => output.push(line), record: async () => {}, diagnose: vi.fn(),
  };
  return { options, events, output };
}
it('selects only the supported modes', () => {
  expect(selectMode([])).toBe('a'); expect(selectMode(['--a2'])).toBe('a2');
  expect(selectMode(['--cleanup'])).toBe('cleanup'); expect(selectMode(['--build-zip'])).toBe('build-zip');
  for (const argv of [['a2'], ['--a2', '--cleanup'], ['--a2', 'extra']]) expect(() => selectMode(argv)).toThrow();
});
it.each(['darwin', 'linux', 'win32'])('refuses unsupported A2 execution before any writes or spawn: %s', async platform => {
  const spawnProcess = vi.fn(); const output: string[] = [];
  expect(await runA2({ platform, env: platform === 'win32' ? { ...env, RUNNER_ENVIRONMENT: 'self-hosted' } : env, spawnProcess, emit: (line: string) => output.push(line) })).toBe(2);
  expect(spawnProcess).not.toHaveBeenCalled(); expect(output).toEqual(['@@ci a2-refused=1']);
});
it('reuses Job A phases with import before enable, native Desktop, login and HTTP, without preview', async () => {
  const h = harness(); expect(await runInstallation(h.options)).toBe(0);
  expect(h.events).toEqual(['preflight', 'release', 'bootstrap', 'network', 'network', 'a2-import', 'enable-wsl', 'record-distro', 'distro', 'source', 'seed-wslconf', 'linux-name', 'linux-user', 'start-provision', 'wait-provision', 'linux-user', 'check-wslconf', 'start-net-probe', 'wait-net-probe', 'start-clone', 'wait-clone', 'start-node', 'wait-node', 'start-python', 'wait-python', 'start-claude-install', 'wait-claude-install', 'claude-status', 'start-deps', 'wait-deps', 'start-browser', 'wait-browser', 'answers-ready', 'answers', 'start-configure', 'wait-configure', 'answers-gone', 'doctor-baseline', 'start-doctor', 'wait-doctor', 'doctor-report', 'native-desktop', 'shortcut', 'check-shortcut', 'launch-gate', 'stand-in-login', 'start-login-wait', 'wait-login-wait', 'doctor-baseline', 'start-doctor', 'wait-doctor', 'doctor-report', 'launch-board', 'stop-board', 'cleanup']);
  for (const line of h.output) expect(line).toMatch(publicLine);
  expect(h.output).toContain('@@ci a2-preview=skipped');
});
it.each(['ok/WSL_ENABLED', 'running/UAC_STARTED', 'need-user/ADMIN_REQUIRED'])('requires skip/WSL_PRESENT after import, rejects %s without runner evidence probes', async pair => {
  const h = harness({ 'enable-wsl': [pair] }); expect(await runInstallation(h.options)).toBe(1);
  expect(h.events).not.toContain('distro'); expect(h.events).not.toContain('wsl-install-evidence');
  expect(h.options.diagnose).not.toHaveBeenCalled(); expect(h.events.at(-1)).toBe('cleanup');
  expect(h.output).toContain(`@@ci step=enable-wsl result=unexpected/${pair} seconds=0`);
  for (const line of h.output) expect(line).toMatch(publicLine);
});
it('bounds first-run retries and requires final DISTRO_OK', async () => {
  const h = harness({ distro: ['need-user/DISTRO_FIRST_RUN', 'ok/DISTRO_OK'] });
  expect(await runInstallation(h.options)).toBe(0); expect(h.events.filter(x => x === 'distro')).toHaveLength(2);
  const fail = harness({ distro: Array(4).fill('need-user/DISTRO_FIRST_RUN') });
  expect(await runInstallation(fail.options)).toBe(1); expect(fail.events.filter(x => x === 'distro')).toHaveLength(4);
});
it('constrains the controller protocol to fixed steps and numeric ASCII identifiers', () => {
  for (const step of A2_STEPS) expect(requestLine(1, step, 1000)).toMatch(/^1 [a-z-]+ 1000\n$/);
  for (const step of ['password', '../bootstrap', 'bootstrap\nshutdown', '\u05d3\u05e0\u05d4']) expect(() => requestLine(1, step, 1000)).toThrow();
  for (const id of [0, -1, 1.5, Infinity]) expect(() => requestLine(id, 'bootstrap', 1000)).toThrow();
  for (const bound of [0, -1, Infinity, 3600001]) expect(() => requestLine(1, 'bootstrap', bound)).toThrow();
});
it('keeps credentials inside one controller, uses only Start-Process, and preserves exact Job A product text', () => {
  const scripts = a2Scripts({ repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA, node: 'C:/node/node.exe' });
  const all = Object.values(scripts).join('\n'); const controller = scripts['controller.ps1'];
  expect(all).not.toMatch(/[^\x00-\x7f]|[\u2013\u2014]/);
  expect(controller).toContain('RandomNumberGenerator'); expect(controller).toContain('New-Object Security.SecureString');
  expect(controller).toContain('-Password $credential.Password'); expect(controller).toContain('-Credential $credential -LoadUserProfile');
  expect(controller).toContain("Get-LocalGroup -SID 'S-1-5-32-545'");
  expect(controller).toContain('[char]1491, [char]1504, [char]1492, [char]32, [char]1499, [char]1492, [char]1503');
  expect(all).not.toMatch(/ScheduledTask|GetNetworkCredential|ConvertFrom-SecureString|Export-Clixml|Start-Transcript|--unregister/);
  expect(all).toContain("@('--install', '-d', 'Ubuntu-24.04', '--no-launch', '--web-download')");
  expect(all).toContain("@('--import', 'Ubuntu-24.04', $destination");
  expect(all).toContain("@('-d', 'Ubuntu-24.04', '-u', 'root', '--', '/usr/bin/true')");
  expect(all).not.toContain('CAMPAIGN_BOARD_WINDOWS_NAME');
  for (const [kind, step, args] of [['bootstrap', 'bootstrap', []], ['board', 'source', [env.GITHUB_REPOSITORY, env.GITHUB_SHA]], ['board', 'start', ['node']], ['board', 'wait', ['node']]] as const) {
    expect(scripts['worker.ps1']).toContain(productCommand(kind, step, [...args]).args.at(-1)!.replaceAll("'", "''"));
  }
  expect(scripts['worker.ps1']).toContain('[Environment]::GetFolderPath');
  expect(scripts['worker.ps1']).toContain('Invoke-WebRequest');
  expect(scripts['worker.ps1']).toContain('MaximumRedirection 0');
});
it('sends only fixed requests to one long-lived process with no credentials in spawn arguments, environment or files', async () => {
  const directory = await temp(); const calls: unknown[] = [];
  const child = Object.assign(new EventEmitter(), { pid: 321, kill: vi.fn() });
  const bridge = await createController({ directory, env, spawnProcess: (exe: string, args: string[], options: unknown) => { calls.push({ exe, args, options }); return child; } });
  const pending = bridge.request('network', 1000);
  let request = '';
  for (let i = 0; i < 100 && !request; i++) { request = await fs.readFile(path.join(directory, 'request.txt'), 'utf8').catch(() => ''); if (!request) await new Promise(r => setTimeout(r, 5)); }
  expect(request).toBe('1 network 1000\n');
  await fs.writeFile(path.join(directory, 'shared', '1.stdout'), '@@board step=network status=ok code=NET_CLEAN\n');
  await fs.writeFile(path.join(directory, 'shared', '1.stderr'), 'private diagnostic');
  await fs.writeFile(path.join(directory, '1.result'), '0\n');
  expect(await pending).toMatchObject({ exitCode: 0, timedOut: false });
  expect(calls).toHaveLength(1); expect(JSON.stringify(calls)).not.toMatch(/password|credential|secure/i);
  child.emit('exit', 0); await bridge.close();
});
it('pins the dispatch-only public workflow and excludes raw evidence publication', async () => {
  const source = await fs.readFile('.github/workflows/windows-install-a2.yml', 'utf8'); const doc = yaml.load(source);
  const existing = yaml.load(await fs.readFile('.github/workflows/windows-install.yml', 'utf8'));
  expect(doc.on).toEqual({ workflow_dispatch: null }); expect(doc.permissions).toEqual({ contents: 'read' });
  const job = doc.jobs['windows-install-a2']; expect(Object.keys(doc.jobs)).toHaveLength(1);
  expect(job.if).toBe('github.event.repository.private == false'); expect(job['runs-on']).toBe('windows-2025'); expect(job['timeout-minutes']).toBe(60);
  expect(job.steps.filter((step: { uses?: string }) => step.uses)).toEqual(existing.jobs['windows-install'].steps.filter((step: { uses?: string }) => step.uses));
  expect(job.steps.at(-1).run).toBe('node scripts/ci-windows-install.mjs --a2');
  expect(source).not.toMatch(/upload-artifact|secrets\.|Get-Content|GITHUB_STEP_SUMMARY/);
});

function actionHarness(values: Record<string, string> = {}) {
  const steps: string[] = [], output: string[] = [];
  const bridge = { request: vi.fn(async (step: string, ms: number) => {
    expect(ms).toBeGreaterThan(0); steps.push(step);
    return { stdout: values[step] ?? '', exitCode: 0, timedOut: false, truncated: false };
  }) };
  let time = 0;
  const clock = { now: () => time, sleep: async (ms: number) => { time += ms; } };
  const request = vi.fn(async () => { time += 1000; throw new Error('private session URL'); });
  const actions = createA2Actions({ bridge, directory: '/unused', root: '/unused', env, capture: vi.fn(),
    emit: (line: string) => output.push(line), request, clock });
  return { actions, steps, output, bridge, request };
}
it('does not send arbitrary action names or unsafe derived names to the controller or public log', async () => {
  const h = actionHarness({ 'linux-user': '\u05d3\u05e0\u05d4 password@example.invalid' });
  await expect(h.actions('linux-user', {})).rejects.toThrow();
  expect(h.output).toEqual(['@@ci a2-linux-name-length=28']);
  await expect(h.actions('injected-command', {})).rejects.toThrow(); expect(h.steps).toEqual(['linux-user']);
});
it('uses account requests for state, doctor, wsl.conf and the native Desktop checks', async () => {
  const values: Record<string, string> = { 'linux-user': 'board', 'seed-original': Buffer.from('[boot]\nsystemd=true\n').toString('base64'), 'doctor-log': '' };
  values['check-wslconf'] = Buffer.from('[boot]\nsystemd=true\n' + WSL_CONF + '[user]\ndefault=board\n').toString('base64');
  const h = actionHarness(values); const context = { name: 'board', standInLogin: false };
  for (const step of ['seed-wslconf', 'linux-user', 'check-wslconf', 'answers', 'native-desktop', 'check-shortcut', 'doctor-baseline']) await h.actions(step, context);
  values['doctor-log'] = JSON.stringify({ checks: [{ id: 'claude-oauth', status: 'fail' }] }) + '\n';
  await h.actions('doctor-report', context);
  await h.actions('doctor-baseline', context);
  values['doctor-log'] += JSON.stringify({ checks: [{ id: 'claude-oauth', status: 'pass' }, { id: 'claude-max-subscription', status: 'pass' }] }) + '\n';
  await h.actions('doctor-report', { ...context, standInLogin: true });
  expect(h.steps).toEqual(['seed-original', 'seed-wslconf', 'linux-user', 'check-wslconf', 'answers', 'native-desktop', 'check-shortcut', 'doctor-log', 'doctor-log', 'doctor-log', 'doctor-log']);
  for (const line of h.output) expect(line).toMatch(publicLine);
});
it.each(['stale', 'multiple', 'other-failure'])('rejects a %s doctor report', async kind => {
  const values = { 'doctor-log': '' }; const h = actionHarness(values);
  await h.actions('doctor-baseline', { name: 'board' });
  const report = JSON.stringify({ checks: [{ id: kind === 'other-failure' ? 'node' : 'claude-oauth', status: 'fail' }] }) + '\n';
  values['doctor-log'] = kind === 'stale' ? '' : kind === 'multiple' ? report + report : report;
  await expect(h.actions('doctor-report', { name: 'board' })).rejects.toThrow();
});
it('confirms the user session before probing and separately reports runner failure', async () => {
  const h = actionHarness({ 'linux-user': 'board', 'fetch-board': '4312' });
  await h.actions('linux-user', {}); await h.actions('launch-board', { name: 'board' });
  expect(h.steps).toContain('fetch-board'); expect(h.request).toHaveBeenCalled();
  expect(h.steps.at(-1)).toBe('launch-status');
  expect(h.output).toContain('@@ci a2-fetch-user=1'); expect(h.output).toContain('@@ci a2-fetch-runner=0'); expect(h.output).toContain('@@ci a2-board-port=4312');
});
it.each([4310, 4312])('counts runner responses only on the user board port %s and keeps checking the launcher', async boardPort => {
  const calls: string[] = [], output: string[] = [];
  const request = vi.fn(async () => {
    expect(calls).toContain('fetch-board');
    return { status: 200, text: async () => BOARD_MARKER + '--font-heebo /_next/' };
  });
  const actions = createA2Actions({ bridge: { request: async (step: string) => { calls.push(step); return { stdout: step === 'linux-user' ? 'board' : step === 'fetch-board' ? String(boardPort) : '', exitCode: 0 }; } },
    emit: (line: string) => output.push(line), request, clock: { now: () => 0, sleep: async () => {} } });
  await actions('linux-user', {}); await actions('launch-board', { name: 'board' });
  expect(request).toHaveBeenCalledTimes(11); expect(calls).toContain('fetch-board');
  expect(calls.filter(step => step === 'launch-status').length).toBeGreaterThanOrEqual(3);
  expect(output).toContain('@@ci a2-fetch-user=1'); expect(output).toContain(`@@ci a2-fetch-runner=${Number(boardPort === 4310)}`);
});
it('does not turn an exited launcher into an HTTP fallback success', async () => {
  const h = actionHarness({ 'linux-user': 'board', 'fetch-board': '4310' });
  await h.actions('linux-user', {});
  h.bridge.request.mockImplementation(async step => ({ stdout: '', exitCode: step === 'launch-status' ? 125 : 0, timedOut: false, truncated: false }));
  await expect(h.actions('launch-board', { name: 'board' })).rejects.toThrow();
  expect(h.output).not.toContain('@@ci a2-fetch-runner=1');
  await expect(h.actions('stop-board', {})).rejects.toThrow('CI_LAUNCH_EXITED');
});
it('bounds an unacknowledged request and controller shutdown, with no further requests accepted', async () => {
  const directory = await temp(); let time = 0;
  const child = Object.assign(new EventEmitter(), { pid: 444, kill: vi.fn() });
  const calls: { exe: string; args: string[] }[] = [];
  const bridge = await createController({ directory, env, clock: { now: () => time, sleep: async (ms: number) => { time += ms; } },
    spawnProcess: (exe: string, args: string[]) => {
      calls.push({ exe, args });
      if (exe === 'powershell.exe') return child;
      const killer = Object.assign(new EventEmitter(), { kill: vi.fn() });
      queueMicrotask(() => { child.emit('exit', 1); killer.emit('exit', 0); }); return killer;
    } });
  await expect(bridge.request('identity', 100)).rejects.toThrow('CI_A2_TIMEOUT');
  await expect(bridge.request('network', 100)).rejects.toThrow('CI_A2_CONTROLLER');
  expect(await bridge.close()).toEqual({ user: -1, runner: -1, complete: false });
  expect(calls.at(-1)).toEqual({ exe: 'taskkill.exe', args: ['/PID', '444', '/T', '/F'] });
  expect(await fs.readFile(path.join(directory, 'stop'), 'utf8')).toBe('1');
  expect(time).toBeLessThan(111000);
});
it.each(['throw', 'error'])('handles controller spawn %s without exposing exception text', async failure => {
  const directory = await temp();
  const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
  const pending = createController({ directory, env, spawnProcess: () => {
    if (failure === 'throw') throw new Error('private');
    queueMicrotask(() => child.emit('error', new Error('private'))); return child;
  } });
  if (failure === 'throw') await expect(pending).rejects.toThrow('private');
  else {
    const bridge = await pending;
    await expect(bridge.request('identity', 1000)).rejects.toThrow('CI_A2_CONTROLLER');
    await bridge.close();
  }
});
it('retains bounded cleanup, PID cancellation, registration ownership and protected script ACLs', () => {
  const { 'controller.ps1': controller, 'worker.ps1': worker } = a2Scripts({ repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA, node: 'C:/node/node.exe' });
  expect(controller).toContain('$ps.BeginStop($null, $null)');
  expect(controller).toContain('Stop-A2Worker ((Join-Path $shared $Id)'); expect(worker).toContain("'.pid.cancel'");
  expect(controller).toContain('$acl.SetAccessRuleProtection($true, $false)');
  expect(controller).toContain("'ReadAndExecute'"); expect(controller).toContain("'Modify'");
  expect(controller).toContain('if ($runnerOwned)'); expect(controller).toContain("if (Runner-Registered) { throw 'DISTRO_PREEXISTING' }");
  expect(worker).toContain("if (Registered) { throw 'DISTRO_PREEXISTING' }");
  expect(worker).toContain("if ([IO.File]::Exists((Join-Path $shared 'user-owned')))");
  expect(controller).toContain("Run-User 'cleanup' '99999' 45000"); expect(controller).toContain('[Environment]::Exit(0)');
  expect(worker).toContain('$p.StartTime.ToUniversalTime().Ticks -ne $record.ticks');
  expect(controller.indexOf("[IO.File]::Move($temporary")).toBeGreaterThan(controller.indexOf("@('--export'"));
  expect(controller).toContain("$step -eq 'import' -and !$exported");
});

it.each([[], ['--a2'], ['--a2', '--cleanup']].map(argv => ({ argv })))('the real CLI refuses unsupported execution without an import deadlock: $argv', ({ argv }) => {
  const result = spawnSync(process.execPath, ['scripts/ci-windows-install.mjs', ...argv], {
    env: { ...process.env, RUNNER_ENVIRONMENT: 'self-hosted' }, encoding: 'utf8', timeout: 5000,
  });
  expect(result.status).toBe(2); expect(result.stderr).toBe('');
  if (argv.includes('--a2')) expect(result.stdout).toBe('@@ci a2-refused=1\n');
});

it.each(['pending', 'resolved', 'rejected', 'explicit-exit'])('keeps the CLI exit red until main settles: %s', kind => {
  const body = kind === 'pending' ? '() => new Promise(() => {})'
    : kind === 'resolved' ? 'async () => 0'
    : kind === 'rejected' ? 'async () => { throw Error("private"); }'
    : '() => { process.exit(0); }';
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { startMain } from './scripts/ci-windows-install.mjs'; startMain(${body});`],
  { encoding: 'utf8', timeout: 5000 });
  expect(result.status).toBe(kind === 'resolved' ? 0 : kind === 'rejected' ? 1 : 13);
  expect(result.stderr).not.toContain('private');
});
it('preserves Job A invalid-argument and refusal messages', () => {
  for (const hosted of [true, false]) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { main } from './scripts/ci-windows-install.mjs';
      Object.defineProperty(process, 'platform', { value: 'win32' });
      process.exitCode = await main(['--invalid']);
    `], { encoding: 'utf8', timeout: 5000, env: { ...process.env, ...env, RUNNER_ENVIRONMENT: hosted ? 'github-hosted' : 'self-hosted' } });
    expect(result.status).toBe(2);
    expect(result.stdout).not.toContain('a2-refused');
    if (hosted) expect(result.stdout).toBe('Job A: invalid arguments.\n');
    else expect(result.stdout).toContain('github-hosted');
  }
});
it.each(['runnername', 'board2'])('rejects valid but unexpected derived Linux name %s', async name => {
  const h = actionHarness({ 'linux-user': name });
  await expect(h.actions('linux-user', {})).rejects.toThrow('CI_A2_LINUX_NAME');
  expect(h.output.join('\n')).not.toContain(`a2-linux-name=${name}`);
});
it('ignores unused import progress truncation but rejects truncated evidence', async () => {
  const h = actionHarness();
  h.bridge.request.mockImplementation(async () => ({ stdout: 'progress', exitCode: 0, truncated: true, timedOut: false }));
  await h.actions('a2-import', {});
  expect(h.steps).toEqual([]);
  expect(h.bridge.request.mock.calls.map(call => call[0])).toEqual(['runner-install', 'runner-export', 'import']);
  await expect(h.actions('linux-user', {})).rejects.toThrow();
  h.bridge.request.mockImplementation(async () => ({ stdout: '', exitCode: 104, truncated: true, timedOut: false }));
  await expect(h.actions('a2-import', {})).rejects.toThrow();
  expect(h.output).toContain('@@ci a2-worker-exit=104');
});
it('does not probe the runner before the user has confirmed the board', async () => {
  const h = actionHarness({ 'linux-user': 'board', 'fetch-board': 'invalid' });
  await h.actions('linux-user', {});
  await expect(h.actions('launch-board', { name: 'board' })).rejects.toThrow();
  expect(h.request).not.toHaveBeenCalled();
  expect(h.output).toContain('@@ci a2-fetch-user=0');
});
it.each([
  { user: 0, runner: 0, complete: true, expected: 0 },
  { user: 0, runner: 0, complete: false, expected: 1 },
  { user: -1, runner: -1, complete: false, expected: 1 },
  { user: 124, runner: 0, complete: true, expected: 1 },
  { user: 0, runner: 1, complete: true, expected: 1 },
])('decides A2 success after shutdown: %j', async ({ expected, ...result }) => {
  const output: string[] = [];
  const bridge = { close: async () => result };
  expect(await closeA2(bridge, 0, (line: string) => output.push(line))).toBe(expected);
  expect(await closeA2(bridge, 1, () => {})).toBe(1);
  expect(output).toContain(`@@ci a2-user-cleanup=${result.user}`);
  expect(output).toContain(`@@ci a2-runner-cleanup=${result.runner}`);
});
it('makes a shutdown exception red without exposing raw text', async () => {
  const output: string[] = [];
  expect(await closeA2({ close: async () => { throw Error('private'); } }, 0, (line: string) => output.push(line))).toBe(1);
  expect(output).toEqual(['@@ci a2-cleanup=failed']);
});

it.each(['nonzero', 'error', 'hung', 'zero-without-controller-exit', 'throw'])('uses and confirms direct-kill fallback when taskkill is %s', async failure => {
  const directory = await temp(); let time = 0;
  const child = Object.assign(new EventEmitter(), { pid: 444, kill: vi.fn(() => { child.emit('exit', 1); }), unref: vi.fn() });
  const killer = Object.assign(new EventEmitter(), { kill: vi.fn(), unref: vi.fn() });
  const bridge = await createController({ directory, env, clock: { now: () => time, sleep: async (ms: number) => { time += ms; } },
    spawnProcess: (exe: string) => {
      if (exe === 'powershell.exe') return child;
      if (failure === 'throw') throw Error('private');
      queueMicrotask(() => {
        if (failure === 'error') killer.emit('error', Error('private'));
        if (failure === 'nonzero') killer.emit('exit', 1);
        if (failure === 'zero-without-controller-exit') killer.emit('exit', 0);
      });
      return killer;
    } });
  // Even a cleanup file cannot make a forced shutdown green.
  await fs.writeFile(path.join(directory, 'cleanup.result'), '0 0\n');
  expect(await bridge.close()).toEqual({ user: 0, runner: 0, complete: false });
  expect(child.kill).toHaveBeenCalledOnce();
  expect(child.unref).not.toHaveBeenCalled();
  expect(time).toBeLessThanOrEqual(100000);
  if (failure === 'hung') expect(killer.kill).toHaveBeenCalledOnce();
});
it('fails bounded shutdown if neither taskkill nor direct kill terminates the controller', async () => {
  const directory = await temp(); let time = 0;
  const child = Object.assign(new EventEmitter(), { pid: 444, kill: vi.fn(), unref: vi.fn() });
  const bridge = await createController({ directory, env, clock: { now: () => time, sleep: async (ms: number) => { time += ms; } },
    spawnProcess: (exe: string) => {
      if (exe === 'powershell.exe') return child;
      const killer = Object.assign(new EventEmitter(), { kill: vi.fn() });
      queueMicrotask(() => killer.emit('exit', 1)); return killer;
    } });
  await expect(bridge.close()).rejects.toThrow('CI_A2_CONTROLLER_TERMINATION');
  expect(child.kill).toHaveBeenCalledOnce(); expect(child.unref).toHaveBeenCalledOnce();
  expect(time).toBeLessThanOrEqual(100000);
});
it.each(['0 0\n', '', 'private', '0 0\nextra'])('requires valid completion evidence after natural controller exit: %j', async result => {
  const directory = await temp();
  const child = Object.assign(new EventEmitter(), { pid: 444, kill: vi.fn() });
  const bridge = await createController({ directory, env, spawnProcess: () => child });
  if (result) await fs.writeFile(path.join(directory, 'cleanup.result'), result);
  child.emit('exit', 0);
  expect((await bridge.close()).complete).toBe(result === '0 0\n');
  expect(child.kill).not.toHaveBeenCalled();
});
it('guards PID-file kills and preserves worker fixture details in generated scripts', () => {
  const scripts = a2Scripts({ repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA, node: 'C:/node/node.exe' });
  const common = scripts['common.ps1'].split('function Stop-A2Worker')[1];
  const kill = common.indexOf('Stop-Tree $workerId');
  for (const guard of ["$process.Name -ine 'powershell.exe'", '$process.CreationDate.ToUniversalTime() -lt $Started', '$owner.Sid -cne $OwnerSid']) {
    expect(common.indexOf(guard)).toBeGreaterThan(0); expect(common.indexOf(guard)).toBeLessThan(kill);
  }
  expect(common).toContain("$result = 'skipped'"); expect(common).toContain("$PidFile + '.stop'");
  expect(scripts['controller.ps1']).not.toMatch(/\bStop-Worker\b|\$args\s*=/);
  expect(scripts['controller.ps1']).toContain('$workerArgs');
  const worker = scripts['worker.ps1'];
  expect(worker.indexOf('try {')).toBeLessThan(worker.indexOf("if ([IO.File]::Exists($log + '.pid.cancel'))"));
  expect(worker).toContain("finally { Remove-Item -LiteralPath ($log + '.pid')");
  const desktop = worker.split('function Desktop {')[1].split('function Shortcut')[0];
  expect(desktop.indexOf('CreateDirectory')).toBeLessThan(desktop.indexOf("GetFolderPath('Desktop')"));
  expect(worker).toMatch(/'answers' \{[^\n]+\+ \[char\]10\), \$utf8/);
});

it('reports a bootstrap PROFILE worker failure before the protocol failure', async () => {
  const h = harness();
  const bridge = { request: vi.fn(async () => ({ stdout: '', stderr: 'private profile path', exitCode: 102, timedOut: false, truncated: false })) };
  const runner = createA2Runner({ bridge, emit: h.options.emit });
  expect(await runInstallation({ ...h.options, runner })).toBe(1);
  expect(bridge.request).toHaveBeenCalledWith('bootstrap', expect.any(Number));
  const diagnostic = '@@ci a2-worker-exit step=bootstrap code=102';
  const failure = '@@ci step=bootstrap result=PROTOCOL_ERROR seconds=0';
  expect(h.output).toContain(diagnostic);
  expect(h.output).toContain(failure);
  expect(h.output.indexOf(diagnostic)).toBeLessThan(h.output.indexOf(failure));
  expect(h.output.join('\n')).not.toContain('private');
});
it.each([0, 10, 20, 30])('does not label product exit %s as a worker failure', async exitCode => {
  const h = harness();
  const runner = createA2Runner({ bridge: { request: async () => ({ stdout: '', exitCode }) }, emit: h.options.emit });
  await runInstallation({ ...h.options, runner });
  expect(h.output.join('\n')).not.toContain('a2-worker-exit');
});
it('maps shortcut validation failures to distinct worker codes', () => {
  const worker = a2Scripts({ repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA, node: 'C:/node/node.exe' })['worker.ps1'];
  for (const [token, code] of [['CI_SHORTCUT_PATH', 116], ['CI_SHORTCUT_TARGET', 117]]) {
    expect(worker).toContain(`throw '${token}'`);
    expect(worker).toContain(`${token} = ${code}`);
  }
  expect(worker).toContain('$code = $codes[$_.Exception.Message]');
  expect(worker).toContain('if ($null -ne $code) { exit $code }');
});
it('guards each Stop-A2Worker file operation so cleanup IO failures cannot escape', () => {
  const common = a2Scripts({ repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA, node: 'C:/node/node.exe' })['common.ps1'].split('function Stop-A2Worker')[1];
  expect(common).toContain("try { [IO.File]::WriteAllText($PidFile + '.cancel', '') } catch {}");
  expect(common).toContain("try { [IO.File]::WriteAllText($PidFile + '.stop', $result) } catch {}");
  expect(common).toContain('try { Remove-Item -LiteralPath $PidFile -Force -ErrorAction Stop } catch {}');
  expect(common).toContain("} catch { $result = 'skipped' }");
});

const evidenceLine = /^@@ci a2-evidence (?:step=[a-z-]+ fn=[A-Za-z]+ ok=[01] type=[A-Za-z0-9_.]{1,120} hresult=-?\d+ line=\d+ file=(?:native|entry|phases|network|board|evidence|other)(?: fqid=[A-Za-z0-9_.,]{1,120})?|admin=[01] elevated=[01] default-owner=(?:user|admins|other))(?: runner=1)?$/;
it.each(['network', 'bootstrap', 'source', 'node', 'doctor'])('collects unexpected %s failure evidence once, before cleanup, and stays red', async phase => {
  const h = harness({ [phase]: ['fail/ENTRY_STATE'] });
  const base = h.options.actions;
  const observed: string[] = [];
  const actions = async (action: string, context: { failedPhase?: string }) => {
    if (action === 'a2-evidence') observed.push(context.failedPhase!);
    return base(action);
  };
  expect(await runInstallation({ ...h.options, actions })).toBe(1);
  expect(observed).toEqual([phase]);
  expect(h.events.slice(-3)).toEqual([['node', 'doctor'].includes(phase) ? `wait-${phase}` : phase, 'a2-evidence', 'cleanup']);
  expect(h.output).toContain(`@@ci step=${phase} result=unexpected/fail/ENTRY_STATE seconds=0`);
});
it.each(['ok/UNEXPECTED', 'need-user/NET_BLOCKED'])('does not collect failure evidence for unexpected %s', async pair => {
  const h = harness({ network: [pair] });
  expect(await runInstallation(h.options)).toBe(1);
  expect(h.events).not.toContain('a2-evidence');
});
it('does not collect evidence for expected doctor failure, successful phases, or action failure', async () => {
  const h = harness();
  expect(await runInstallation(h.options)).toBe(0);
  expect(h.events).not.toContain('a2-evidence');
  const failed = harness();
  expect(await runInstallation({ ...failed.options, actions: async (step: string) => {
    failed.events.push(step); if (step === 'preflight') throw Error('private');
  } })).toBe(1);
  expect(failed.events).toEqual(['preflight', 'cleanup']);
});
it('keeps the original result and cleanup when the evidence action throws', async () => {
  const h = harness({ network: ['fail/NET_UNTRUSTED'] });
  const actions = async (action: string) => {
    if (action === 'a2-evidence') { h.events.push(action); throw Error('C:\\Users\\private דנה'); }
    return h.options.actions(action);
  };
  expect(await runInstallation({ ...h.options, actions })).toBe(1);
  expect(h.events.slice(-3)).toEqual(['network', 'a2-evidence', 'cleanup']);
  expect(h.output).toContain('@@ci step=network result=unexpected/fail/NET_UNTRUSTED seconds=0');
  expect(h.output.join('\n')).not.toMatch(/private|Users|ד/);
});
it.each(['ok', 'timeout', 'exception', 'truncated'])('runs each evidence identity once with two-minute bounds when user evidence is %s', async failure => {
  const h = actionHarness();
  h.bridge.request.mockImplementation(async step => {
    if (step === 'evidence-network' && failure === 'exception') throw Error('private');
    const runner = step === 'runner-evidence-network';
    return { stdout: `@@ci a2-evidence step=network fn=GetEntryRoot ok=1 type=none hresult=0 line=0 file=other${runner ? ' runner=1' : ''}\n`,
      exitCode: !runner && failure === 'timeout' ? 124 : 0, timedOut: !runner && failure === 'timeout', truncated: !runner && failure === 'truncated' };
  });
  await h.actions('a2-evidence', { failedPhase: 'network' });
  await h.actions('a2-evidence', { failedPhase: 'network' });
  await h.actions('a2-evidence', { failedPhase: 'node' });
  expect(h.bridge.request.mock.calls).toEqual([['evidence-network', 120000], ['runner-evidence-network', 120000]]);
  expect(h.output).toContain(`@@ci a2-evidence step=network fn=EvidenceProcess ok=${failure === 'ok' ? 1 : 0} type=none hresult=0 line=0 file=other`);
  expect(h.output).toContain('@@ci a2-evidence step=network fn=EvidenceProcess ok=1 type=none hresult=0 line=0 file=other runner=1');
  for (const line of h.output) expect(line).toMatch(evidenceLine);
});
it('drops hostile captures, types, fqids, extra fields, phase names and identity markers', async () => {
  const h = actionHarness();
  const safe = '@@ci a2-evidence step=network fn=SetNetworkPrivateFile ok=0 type=System.UnauthorizedAccessException hresult=-2147024891 line=299 file=network fqid=System.UnauthorizedAccessException,Microsoft.PowerShell.Commands.SetAclCommand';
  const token = '@@ci a2-evidence admin=0 elevated=0 default-owner=user';
  const unsafe = [
    'C:\\Users\\דנה secret',
    safe.replace('System.UnauthorizedAccessException hresult', 'C:\\Users\\דנה hresult'),
    safe.replace('System.UnauthorizedAccessException hresult', 'Unsafe+Nested hresult'),
    safe.replace('System.UnauthorizedAccessException hresult', `${'X'.repeat(121)} hresult`),
    safe.replace('line=299', 'line=-1'), safe.replace('-2147024891', '2147483648'),
    safe.replace('network', 'C:/private'), safe.replace('SetNetworkPrivateFile', 'LeakedUsername'),
    safe.replace('file=network', 'file=C:/private'), safe.replace('file=network', 'file=secret'),
    safe.replace('fqid=System.', 'fqid=bad/path.'), safe + ' message=C:\\Users\\private',
    token.replace('user', 'דנה'), token.replace('admin=0', 'admin=2'),
    safe + ' runner=1', token + ' runner=1',
    safe + '\rprivate', '\x1b[31m' + safe,
  ];
  h.bridge.request.mockImplementation(async step => ({ stdout: step === 'evidence-network' ? [...unsafe, safe, token].join('\n') : '', exitCode: 0, timedOut: false, truncated: false }));
  await h.actions('a2-evidence', { failedPhase: 'network' });
  expect(h.output).toEqual([safe, token,
    '@@ci a2-evidence step=network fn=EvidenceProcess ok=1 type=none hresult=0 line=0 file=other',
    '@@ci a2-evidence step=network fn=EvidenceProcess ok=1 type=none hresult=0 line=0 file=other runner=1']);
  for (const line of h.output) expect(line).toMatch(evidenceLine);
});
it('generates fixed ASCII evidence scripts with current-release libraries, safe writes and credential routing', () => {
  const scripts = a2Scripts({ repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA, node: 'C:/node/node.exe' });
  const evidence = scripts['evidence.ps1'];
  expect(evidence).not.toMatch(/[^\x00-\x7f]|[\u2013\u2014]|-Command/);
  const worker = scripts['worker.ps1'];
  const payloads = [...worker.matchAll(/\$command = '((?:[^']|'')*)'/g)];
  expect(payloads.length).toBeGreaterThan(0);
  for (const [, payload] of payloads) expect(payload.replaceAll("''", "'")).toMatch(/^\$ProgressPreference="SilentlyContinue";/);
  expect(worker).toContain('-EncodedCommand $encoded');
  expect(worker).not.toContain('-Command $command');
  expect(worker).toContain("'evidence-network' {\n        & (Join-Path $PSScriptRoot 'evidence.ps1') -Phase 'network'");
  expect(worker.indexOf('$env:LOCALAPPDATA = $local')).toBeLessThan(worker.indexOf("'evidence-network' {"));
  expect(evidence).toContain("'current.json'");
  expect(evidence).toContain("'releases') $current.commit");
  expect(evidence).toContain("@('LoadNative', 'native.ps1'), @('LoadEntry', 'entry.ps1'), @('LoadPhases', 'phases.ps1'), @('LoadNetwork', 'network.ps1')");
  expect(evidence).toContain('. (Join-Path $library $item[1])');
  expect(evidence).toContain("$candidate -cmatch '\\A[A-Za-z0-9_.]{1,120}\\z'");
  expect(evidence).toContain("$Record.FullyQualifiedErrorId -cmatch '\\A[A-Za-z0-9_.,]{1,120}\\z'");
  expect(evidence).not.toMatch(/\.ScriptStackTrace|\.PositionMessage|Write-Host/);
  expect(evidence.slice(evidence.indexOf('function Write-Evidence'), evidence.indexOf('function Test-Evidence'))).not.toContain('.Message');
  expect(evidence).toContain('$Record.Exception.GetBaseException()');
  expect(evidence).toContain('catch { Write-Evidence $Name $false $_; return $false }');
  expect(evidence).toContain("'a2-evidence-test-' + [Guid]::NewGuid()");
  expect(evidence).toContain('function Get-EntryRoot { return $recordScratch }');
  expect(evidence).not.toContain('CAMPAIGN_BOARD_LOCALAPPDATA');
  expect(evidence).toContain('[Security.Claims.ClaimTypes]::DenyOnlySid');
  expect(evidence).toContain('$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)');
  expect(evidence).not.toContain('$identity.Groups');
  expect(evidence).not.toContain('Open-EntryLock');
  expect(evidence).not.toContain("Join-Path $stateRoot 'phases'");
  expect(evidence.indexOf("Test-Evidence 'TokenFacts'")).toBeLessThan(evidence.indexOf("Test-CompilerEvidence 'AddTypeNetworkProbe'"));
  expect(evidence).not.toContain('GetTokenInformation');
  expect(evidence).toContain('[IO.Path]::GetFileName($Record.InvocationInfo.ScriptName)');
  expect(evidence).toContain("Write-Evidence 'SkippedMutating' $true");
  const runnerEnvironment = evidence.slice(evidence.indexOf('if ($Runner)'), evidence.indexOf('foreach ($entry'));
  expect(runnerEnvironment).toContain("$env:LOCALAPPDATA = Join-Path $PSScriptRoot 'runner-evidence'");
  expect(runnerEnvironment).not.toMatch(/account.json|USERPROFILE|TEMP =|Get-Content/);
  expect(evidence).toContain(`if ($Runner) { $current = [pscustomobject]@{ commit = '${env.GITHUB_SHA}' } }`);
  for (const fn of ['GetNetworkHosts', 'GetEntryOptionalField', 'GetBoardMessage', 'GetBoardErrorMessage', 'WriteNetworkPrivateBytesStateRoot', 'GetNetworkObservation', 'GetNetworkDecision', 'SetNetworkPrivateFile', 'WriteAllBytes', 'Replace', 'Move', 'WriteNetworkPrivateBytesFirst', 'WriteNetworkPrivateBytesSecond', 'SaveNetworkRecord']) {
    expect(evidence).toContain(`Test-Evidence '${fn}'`);
  }
  const controller = scripts['controller.ps1'];
  expect(controller).toContain('-Credential $credential -LoadUserProfile');
  expect(controller).toContain('$code = Run-User $step $id $milliseconds');
  expect(controller).toContain("'evidence.ps1'), '-Phase', $failedPhase, '-Runner'");
  expect(controller).toContain('[Math]::Min($milliseconds, 120000)');
  expect(controller).toContain('($isRunner -and $evidenceRunnerDone)');
  expect(controller).toContain('(!$isRunner -and $evidenceUserDone)');
  expect(controller).toContain('$failedPhase -cne $evidencePhase');
});

it.each([false, true])('caps each evidence capture at 60 accepted lines with one truncation marker (runner=%s)', runner => {
  const suffix = runner ? ' runner=1' : '';
  const line = '@@ci a2-evidence step=network fn=GetEntryRoot ok=1 type=none hresult=0 line=0 file=other' + suffix;
  const facts = '@@ci a2-evidence admin=0 elevated=0 default-owner=user' + suffix;
  expect(evidenceLines(Array(60).fill(line).join('\n'), 'network', runner)).toHaveLength(60);
  expect(evidenceLines([facts, ...Array(10000).fill(line)].join('\n'), 'network', runner))
    .toEqual([facts, ...Array(59).fill(line), '@@ci a2-evidence truncated=1']);
  expect(evidenceLines([...Array(100).fill('private'), line].join('\n'), 'network', runner)).toEqual([line]);
});

it('stages only pinned committed code and state, ignoring modified checkout files and rejecting a mismatched HEAD', async () => {
  const workspace = await temp(), directory = await temp();
  const runGit = (...args: string[]) => {
    const result = spawnSync('git', ['-C', workspace, ...args], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  runGit('init');
  const files = ['native', 'entry', 'phases', 'network'].map(name => `install/windows/lib/${name}.ps1`)
    .concat(['install/messages-he.json', 'install/endpoints.txt', 'install/mozilla-roots.txt']);
  for (const file of files) {
    await fs.mkdir(path.dirname(path.join(workspace, file)), { recursive: true });
    await fs.writeFile(path.join(workspace, file), `committed ${file}\n`);
  }
  runGit('add', 'install');
  runGit('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture');
  const commit = runGit('rev-parse', 'HEAD');
  for (const file of files) await fs.writeFile(path.join(workspace, file), 'untrusted replacement');
  await stageEvidenceSnapshot(directory, workspace, commit);
  const state = path.join(directory, 'runner-evidence', 'CampaignBoard');
  const release = path.join(state, 'releases', commit);
  const pointer = JSON.parse(await fs.readFile(path.join(state, 'current.json'), 'utf8'));
  expect(pointer.commit).toBe(commit);
  const manifest = await fs.readFile(path.join(release, 'MANIFEST.sha256'));
  expect(pointer.manifestSha256).toBe(createHash('sha256').update(manifest).digest('hex'));
  for (const file of files) {
    const bytes = await fs.readFile(path.join(release, file));
    expect(bytes.toString()).toBe(`committed ${file}\n`);
    expect(manifest.toString()).toContain(`${createHash('sha256').update(bytes).digest('hex')}  ${file}\n`);
  }
  await expect(stageEvidenceSnapshot(await temp(), workspace, '0'.repeat(40))).rejects.toThrow('CI_A2_EVIDENCE_PIN');
  await expect(stageEvidenceSnapshot(await temp(), '', commit)).rejects.toThrow('CI_A2_EVIDENCE_PIN');
});


it.each(['fail/ENTRY_STATE', 'ok/NET_INSPECTED', 'need-user/NET_BLOCKED'])('requires the second network result to match the accepted first result: %s', async pair => {
  const h = harness({ network: ['ok/NET_CLEAN', pair] });
  expect(await runInstallation(h.options)).toBe(1);
  expect(h.events.filter(step => step === 'network')).toHaveLength(2);
  expect(h.events).not.toContain('a2-import');
  expect(h.events.at(-1)).toBe('cleanup');
  expect(h.events.includes('a2-evidence')).toBe(pair === 'fail/ENTRY_STATE');
  expect(h.output).toContain(`@@ci step=network result=unexpected/${pair} seconds=0`);
  for (const line of h.output) expect(line).toMatch(publicLine);
});
it('resolves all profile variables from the loaded account before products and evidence', () => {
  const worker = a2Scripts({ repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA, node: 'C:/node/node.exe' })['worker.ps1'];
  const setup = worker.slice(worker.indexOf('$profileKey ='), worker.indexOf('foreach ($entry'));
  expect(setup).toContain("ProfileList\\' + $identity.User.Value");
  expect(setup).toContain("HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders");
  expect(setup).toContain("HKCU:\\Environment");
  expect(setup).toContain('RegistryValueOptions]::DoNotExpandEnvironmentNames');
  for (const name of ['USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'APPDATA']) expect(setup).toContain(`$env:${name} =`);
  expect(setup).toContain("foreach ($name in @('TEMP', 'TMP'))");
  expect(setup).toContain("[Environment]::SetEnvironmentVariable($name, $value, 'Process')");
  expect(setup).toContain("if (!(Under-Profile $value)) { throw 'PROFILE' }");
  expect(setup.indexOf('$env:USERPROFILE =')).toBeLessThan(setup.indexOf("GetValue('Local AppData'"));
  expect(setup.indexOf('$env:LOCALAPPDATA =')).toBeLessThan(setup.indexOf('$userEnvironment.GetValue'));
  expect(setup).not.toMatch(/\[Console\]|Write-Host|Write-Output/);
});
it.each(['1 1', '1 0', '1', '1 C:\\Users\\דנה', '1 1\nprivate', '1 2', '1 1\rprivate'])('publishes only validated environment evidence: %j', async identity => {
  const h = actionHarness({ identity });
  if (identity === '1 1') await h.actions('preflight', {});
  else await expect(h.actions('preflight', {})).rejects.toThrow();
  expect(h.output).toEqual(identity === '1 1' ? ['@@ci a2-env temp-user=1', '@@ci a2-identity=ok']
    : identity === '1 0' ? ['@@ci a2-env temp-user=0'] : []);
});
const compilerLine = /^@@ci a2-compiler step=[a-z-]+ fn=(?:AddTypeTrivial|AddTypeNetworkProbe|AddTypeNative) cs=(?:none|CS[0-9]{4}(?:,CS[0-9]{4}){0,4}) temp-writable=[01] temp-ascii=[01] temp-under-profile=[01](?: runner=1)?$/;
it.each([false, true])('filters compiler evidence strictly without paths, Hebrew or messages (runner=%s)', runner => {
  const suffix = runner ? ' runner=1' : '';
  const safe = '@@ci a2-compiler step=network fn=AddTypeNetworkProbe cs=CS0016,CS1002 temp-writable=0 temp-ascii=0 temp-under-profile=1' + suffix;
  const invalid = [
    safe.replace('CS0016,CS1002', 'CS0016,C:\\Users\\דנה'),
    safe.replace('CS0016,CS1002', 'CS0016,CS1002,CS0003,CS0004,CS0005,CS0006'),
    ...['CS12', 'CS12345', 'cs0016', 'CS００１６', '', 'CS0016,', 'private'].map(cs => safe.replace('CS0016,CS1002', cs)),
    safe.replace('fn=AddTypeNetworkProbe', 'fn=Unknown'), safe.replace('step=network', 'step=node'),
    safe.replace('temp-ascii=0', 'temp-ascii=2'), safe.replace('temp-writable=0', 'temp-writable=-1'),
    safe + ' message=secret', safe + '\rprivate', safe + ' path=C:/private', '\x1b' + safe,
    runner ? safe.replace(' runner=1', '') : safe + ' runner=1',
  ];
  const accepted = ['AddTypeTrivial', 'AddTypeNetworkProbe', 'AddTypeNative'].map(fn => safe.replace('AddTypeNetworkProbe', fn));
  accepted.push(safe.replace('CS0016,CS1002', 'none'), safe.replace('CS0016,CS1002', 'CS0001,CS0002,CS0003,CS0004,CS0005'));
  expect(evidenceLines([...invalid, ...accepted].join('\n'), 'network', runner)).toEqual(accepted);
  for (const line of accepted) expect(line).toMatch(compilerLine);
  expect(evidenceLines(Array(61).fill(safe).join('\n'), 'network', runner)).toEqual([...Array(60).fill(safe), '@@ci a2-evidence truncated=1']);
});
it('routes compiler evidence for both identities through the public filter', async () => {
  const h = actionHarness();
  h.bridge.request.mockImplementation(async step => ({
    stdout: '@@ci a2-compiler step=network fn=AddTypeNative cs=CS0016 temp-writable=0 temp-ascii=0 temp-under-profile=1' + (step.startsWith('runner-') ? ' runner=1' : '') + '\nC:\\Users\\דנה',
    exitCode: 0, timedOut: false, truncated: false,
  }));
  await h.actions('a2-evidence', { failedPhase: 'network' });
  expect(h.output.filter(line => line.startsWith('@@ci a2-compiler'))).toHaveLength(2);
  for (const line of h.output) expect(compilerLine.test(line) || evidenceLine.test(line)).toBe(true);
  expect(h.output.join('\n')).not.toMatch(/Users|דנה/);
});
it('compiles all three types independently with captured errors before phase-specific mutation checks', () => {
  const evidence = a2Scripts({ repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA, node: 'C:/node/node.exe' })['evidence.ps1'];
  for (const fn of ['AddTypeTrivial', 'AddTypeNetworkProbe', 'AddTypeNative']) {
    expect(evidence).toContain(`Test-CompilerEvidence '${fn}'`);
    expect(evidence.indexOf(`Test-CompilerEvidence '${fn}'`)).toBeLessThan(evidence.indexOf("if ($Phase -cne 'network')"));
  }
  expect(evidence).toContain("'AddTypeNative' { Initialize-NativeJob } $loaded");
  expect(evidence).toContain("'AddTypeNetworkProbe' { Initialize-NetworkProbe } $loaded");
  expect(evidence).toContain('Microsoft.PowerShell.Utility\\Add-Type -TypeDefinition $TypeDefinition -ErrorAction Stop -ErrorVariable +compileErrors 2>$null');
  expect(evidence).toContain('$numbers.Count -lt 5');
  expect(evidence).toContain("$candidate -cmatch '\\ACS[0-9]{4}\\z'");
  expect(evidence).toContain("[IO.File]::Open($tempFile, 'CreateNew', 'Write', 'None')");
  expect(evidence).toContain('$stream.WriteByte(1)');
  expect(evidence).toContain('[IO.File]::Delete($tempFile)');
});
for (const shell of powershells.length ? powershells : ['unavailable']) {
  it.skipIf(!powershells.length)(`parses generated PowerShell and the product ACL helper (${shell})`, async () => {
    const dir = await temp(), scripts = a2Scripts({ repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA, node: 'C:/node/node.exe' });
    for (const [name, source] of Object.entries(scripts)) await fs.writeFile(path.join(dir, name), source);
    await fs.copyFile('install/windows/lib/network.ps1', path.join(dir, 'network.ps1'));
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', `
$ErrorActionPreference = 'Stop'
foreach ($file in Get-ChildItem -LiteralPath $env:GENERATED -Filter '*.ps1') {
    $tokens = $null; $errors = $null
    $null = [Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw ($file.Name + ': ' + ($errors.ErrorId -join ',')) }
}
`], { encoding: 'utf8', timeout: 15000, env: { ...process.env, GENERATED: dir } });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(''); expect(result.stderr).toBe('');
  });
  it.skipIf(!powershells.length)(`executes compiler TEMP variant records (${shell})`, async () => {
    const evidence = a2Scripts({ repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA, node: 'C:/node/node.exe' })['evidence.ps1'];
    const helpers = evidence.slice(evidence.indexOf('function Write-Evidence'), evidence.indexOf("$ready = Test-Evidence 'Environment'"));
    const dir = await temp(), script = path.join(dir, 'evidence.ps1');
    await fs.writeFile(script, `$ErrorActionPreference = 'Stop'\n$Phase = 'network'; $suffix = ''\n${helpers}
. $env:NATIVE_LIBRARY
$null = Test-CompilerEvidence 'AddTypeTrivialShortTemp' { throw 'NOT_READY' } $false -TempVariant -ShortAscii 0 -ShortExists 1
$null = Test-CompilerEvidence 'AddTypeTrivialAsciiTemp' { Add-Type -TypeDefinition 'public class A2AsciiVariant {}' } $true -TempVariant -ShortAscii 1 -ShortExists 1
$null = Test-CompilerEvidence 'AddTypeViaProductHelper' { Invoke-BoardAddType -TypeDefinition 'public class A2ProductVariant {}' } $true -TempVariant -ShortAscii 1 -ShortExists 1
`);
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-File', script], { encoding: 'utf8', timeout: 120000,
      env: { ...process.env, NATIVE_LIBRARY: path.resolve('install/windows/lib/native.ps1') } });
    expect(result.status, result.stderr).toBe(0); expect(result.stderr).toBe('');
    const lines = result.stdout.trim().split(/\r?\n/);
    expect(evidenceLines(result.stdout, 'network')).toEqual(lines);
    expect(lines).toHaveLength(6);
    const compiler = lines.filter(line => line.startsWith('@@ci a2-compiler'));
    expect(compiler).toHaveLength(3);
    expect(compiler[0]).toMatch(/ ok=0 short-ascii=0 short-exists=1$/);
    for (const line of compiler.slice(1)) expect(line).toMatch(/ ok=1 short-ascii=1 short-exists=1$/);
  }, 120000);
  it.skipIf(!powershells.length)(`executes compiler probes and filters CodeDOM diagnostics (${shell})`, async () => {
    const evidence = a2Scripts({ repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA, node: 'C:/node/node.exe' })['evidence.ps1'];
    const helpers = evidence.slice(evidence.indexOf('function Write-Evidence'), evidence.indexOf("$ready = Test-Evidence 'Environment'"));
    const dir = await temp(), script = path.join(dir, 'evidence.ps1');
    await fs.writeFile(script, `$ErrorActionPreference = 'Stop'\n$Phase = 'network'; $suffix = ''\n${helpers}
. $env:NATIVE_LIBRARY
. $env:NETWORK_LIBRARY
$null = Test-CompilerEvidence 'AddTypeTrivial' { Add-Type -TypeDefinition 'public class A2Valid {}' }
$null = Test-CompilerEvidence 'AddTypeNetworkProbe' { Initialize-NetworkProbe }
$null = Test-CompilerEvidence 'AddTypeNative' { Initialize-NativeJob }
$null = Test-CompilerEvidence 'AddTypeTrivial' { Add-Type -TypeDefinition 'public class A2Invalid { INVALID }' }
$records = @(foreach ($number in @('CS0016', 'CS0016', 'C:/private', 'CS0002', 'CS0003', 'CS0004', 'CS0005', 'CS0006')) {
    [pscustomobject]@{ TargetObject = [pscustomobject]@{ ErrorNumber = $number }; Exception = $null; ErrorDetails = $null }
})
if ((Get-CompilerNumbers $records) -cne 'CS0016,CS0002,CS0003,CS0004,CS0005') { throw 'NUMBERS' }
exit 0
`);
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-File', script], { encoding: 'utf8', timeout: 120000,
      env: { ...process.env, NATIVE_LIBRARY: path.resolve('install/windows/lib/native.ps1'), NETWORK_LIBRARY: path.resolve('install/windows/lib/network.ps1') } });
    expect(result.status, result.stderr).toBe(0); expect(result.stderr).toBe('');
    const lines = result.stdout.trim().split(/\r?\n/);
    expect(evidenceLines(result.stdout, 'network')).toEqual(lines);
    expect(lines).toHaveLength(8);
    for (const line of lines) expect(compilerLine.test(line) || evidenceLine.test(line)).toBe(true);
    expect(lines.filter(line => line.includes(' ok=1 '))).toHaveLength(3);
    expect(lines.filter(line => line.includes(' ok=0 '))).toHaveLength(1);
    expect(lines.at(-1)).toMatch(/ cs=CS[0-9]{4}(?:,CS[0-9]{4})* temp-writable=1 /);
    expect(result.stdout).not.toMatch(/A2Invalid|INVALID|Users|דנה/);
  }, 120000);
}

it.each(['AddTypeTrivialShortTemp', 'AddTypeTrivialAsciiTemp', 'AddTypeViaProductHelper'])('filters user compiler TEMP evidence for %s', fn => {
  const line = `@@ci a2-compiler step=network fn=${fn} cs=none temp-writable=1 temp-ascii=1 temp-under-profile=0 ok=1 short-ascii=0 short-exists=1`;
  const invalid = [line + ' private', line + ' runner=1', line.replace('ok=1', 'ok=2'),
    line.replace('short-ascii=0', 'short-ascii=C:\\Users\\private'), line.replace('short-exists=1', 'short-exists=2'),
    line.replace('step=network', 'step=source'), line.replace(fn, 'UntrustedFunction'), line.replace('cs=none', 'cs=SOURCE_CODE_ERROR')];
  expect(evidenceLines([...invalid, line].join('\n'), 'network')).toEqual([line]);
  expect(evidenceLines(line, 'network', true)).toEqual([]);
  expect(evidenceLines(line.replace('ok=1', 'ok=0'), 'network')).toEqual([line.replace('ok=1', 'ok=0')]);
});

it('runs independent user TEMP variants with restoration and the product helper', () => {
  const evidence = a2Scripts({ repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA, node: 'C:/node/node.exe' })['evidence.ps1'];
  const variants = evidence.slice(evidence.indexOf('# User-only comparisons.'), evidence.indexOf("$probeReady = Test-CompilerEvidence"));
  expect(variants).toContain('if (!$Runner)');
  for (const fn of ['AddTypeTrivialShortTemp', 'AddTypeTrivialAsciiTemp', 'AddTypeViaProductHelper']) {
    expect(variants).toContain(`Test-CompilerEvidence '${fn}'`);
  }
  expect(variants).toContain("Join-Path $PSScriptRoot 'shared'");
  expect(variants).toContain('$folder.ShortPath');
  expect(variants).toContain('$fso.CreateFolder($candidate)');
  expect(variants).toContain("Invoke-BoardAddType -TypeDefinition 'public static class A2CompilerProductHelper");
  expect(variants.match(/\$env:TEMP = \$originalTemp; \$env:TMP = \$originalTmp/g)).toHaveLength(2);
  expect(variants).toContain('[IO.Directory]::Delete($asciiScratch, $false)');
  expect(variants).not.toMatch(/-Recurse|::Delete\([^\n]*\$true\)|-Command/);
});

it('encodes the exact Job A start/wait payload after the PowerShell literal is decoded', () => {
  const worker = a2Scripts({ repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA, node: 'C:/node/node.exe' })['worker.ps1'];
  expect(worker).toContain('$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))');
  expect(worker).toContain('-EncodedCommand $encoded');
  expect(worker).not.toContain('-Command $command');
  for (const phase of ['ca', 'provision', 'net-probe', 'clone', 'node', 'python', 'claude-install', 'deps', 'browser', 'configure', 'doctor', 'login-wait']) {
    for (const operation of ['start', 'wait']) {
      const block = worker.split(`'${operation}-${phase}' {`)[1].split('\n    }')[0];
      const literal = block.match(/\$command = '((?:[^']|'')*)'/)![1].replaceAll("''", "'");
      expect(literal).toBe(productCommand('board', operation, [phase]).command);
    }
  }
  expect(worker).toContain("Join-Path $state 'answers.json'");
});
it('routes worker operations through fixed controller requests', async () => {
  const requests: string[] = [];
  const runner = createA2Runner({ bridge: { request: async (step: string) => { requests.push(step); return {}; } }, emit: () => {} });
  for (const operation of ['start', 'wait']) await runner({ kind: 'board', step: 'node', operation, timeoutMs: 120000, env: { CAMPAIGN_BOARD_CI_RUNNER: '1' } });
  expect(requests).toEqual(['start-node', 'wait-node']);
});

it('runs the shared sequence through the A2 request bridge, including repeated waits', async () => {
  const h = harness({ node: ['running/WORKER_RUNNING', 'skip/NODE_PRESENT'] });
  const requests: string[] = [];
  const runner = createA2Runner({ emit: h.options.emit, bridge: { request: async (request: string) => {
    requests.push(request);
    const match = /^(start|wait)-(.+)$/.exec(request);
    return h.options.runner({ step: match ? match[2] : request, operation: match?.[1] });
  } } });
  expect(await runInstallation({ ...h.options, runner })).toBe(0);
  expect(requests.filter(step => step.endsWith('-node'))).toEqual(['start-node', 'wait-node', 'wait-node']);
  expect(requests.indexOf('answers-ready')).toBeLessThan(requests.indexOf('start-configure'));
  expect(h.events.indexOf('answers-ready')).toBeLessThan(h.events.indexOf('answers'));
  expect(requests.indexOf('start-login-wait')).toBeGreaterThan(requests.indexOf('wait-configure'));
  expect(h.output).toContain('@@ci worker step=node start=0 waits=2 got=skip/NODE_PRESENT');
  for (const line of h.output) expect(line).toMatch(publicLine);
});
it('bounds A2 waits even when the injected clock never advances', async () => {
  const h = harness({ 'login-wait': Array(10000).fill('running/WORKER_RUNNING') });
  expect(await runInstallation(h.options)).toBe(1);
  expect(h.events.filter(step => step === 'wait-login-wait')).toHaveLength(900);
  expect(h.events).not.toContain('launch-board');
  expect(h.output).toContain('@@ci worker step=login-wait start=0 waits=900 got=fail/CI_WORKER_TIMEOUT');
  expect(h.events.at(-1)).toBe('cleanup');
});

it.each(['ok/CA_IMPORTED', 'skip/CA_PRESENT'])('uses A2 start/wait CA after two inspected observations: %s', async pair => {
  const h = harness({ network: ['ok/NET_INSPECTED', 'ok/NET_INSPECTED'], ca: [pair] });
  expect(await runInstallation(h.options)).toBe(0);
  expect(h.events).toContain('start-ca');
  expect(h.events).toContain('wait-ca');
  expect(h.output).toContain(`@@ci worker step=ca start=0 waits=1 got=${pair}`);
});

it('prepares the A2 release with the fake curl token list parsed from the release bootstrap (as Job A)', async () => {
  const runnerTemp = await temp(), directory = await temp();
  const steps: string[] = [];
  const capture = async () => {
    await fs.mkdir(path.join(runnerTemp, 'job-a'), { recursive: true });
    const zip = path.join(runnerTemp, 'job-a', 'board.zip'); await fs.writeFile(zip, 'zip');
    await fs.writeFile(path.join(runnerTemp, 'job-a', 'release.json'), JSON.stringify({ zip, sha256: 'b'.repeat(64) }));
    return { exitCode: 0, timedOut: false, stdout: '', stderr: '' };
  };
  const bridge = { request: async (step: string) => { steps.push(step); return { exitCode: 0, timedOut: false, stdout: '' }; } };
  const actions = createA2Actions({ bridge, directory, root: process.cwd(), env: { ...env, RUNNER_TEMP: runnerTemp, PATH: process.env.PATH }, capture, emit: () => {} });
  const result = await actions('release', { repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA });
  expect(steps).toEqual(['stage-bootstrap']);
  expect(result.hostCount).toBeGreaterThan(0);
  const fake = await fs.readFile(path.join(directory, 'fake-curl.mjs'), 'utf8');
  const template = await fs.readFile('install/windows/bootstrap.ps1', 'utf8');
  for (const token of (await import('../../scripts/ci-windows-install.mjs')).parseBootstrapTokens(template)) expect(fake).toContain(JSON.stringify(token));
});

it('A2 checks the user state answers file is gone after configure (worker token ANSWERS_LEFT = 118)', () => {
  const worker = a2Scripts({ repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA, node: 'C:/node/node.exe' })['worker.ps1'];
  expect(worker).toContain("'answers-gone' { if ([IO.File]::Exists((Join-Path $state 'answers.json'))) { throw 'ANSWERS_LEFT' } }");
  expect(worker).toContain('ANSWERS_LEFT = 118');
  expect(A2_STEPS).toContain('answers-gone');
});
