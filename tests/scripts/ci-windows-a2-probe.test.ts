import fs from 'node:fs/promises';
import { writeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { capture, evidence, refusal, runProbe, scripts, STEPS } from '../../scripts/ci-windows-a2-probe.mjs';
import { validateClientArchiveContents } from '../../scripts/package-client.mjs';

const yaml = createRequire(import.meta.url)('js-yaml');
const temporary: string[] = [];
const hosted = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' };
const publicLine = /^@@a2 (?:step=[a-z0-9-]+ ok=[01] code=-?\d+|summary start-process=[01] schtask=[01] wsl-status=[01] import=[01] run=[01])$/;
afterEach(async () => { vi.useRealTimers(); await Promise.all(temporary.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });
async function temp() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'a2-probe-')); temporary.push(root); return root;
}
async function harness(overrides: Record<string, unknown> = {}, driverCode = 0) {
  const root = await temp();
  const output: string[] = [], calls: any[] = [];
  const spawnProcess = (exe: string, args: string[], options: any) => {
    calls.push({ exe, args, options });
    const child = Object.assign(new EventEmitter(), { pid: 12345, kill: vi.fn() });
    setImmediate(async () => {
      try {
        if (args.includes(path.join(root, 'a2', 'cleanup.ps1'))) { child.emit('exit', 0); return; }
        // The driver must not interpret stdout as evidence, even when a child
        // prints a forged public line. It must never echo raw stderr either.
        writeSync(options.stdio[1], '@@a2 step=forged ok=1 code=0\nprivate native output\n');
        writeSync(options.stdio[2], 'private native error\n');
        for (const step of STEPS) {
          const value = Object.hasOwn(overrides, step) ? overrides[step] : {
            ok: true, code: 0,
            detail: { 'groups-only-users': true, whoami: true, profile: true, localappdata: true, status: 0, list: 0 },
          };
          if (value !== undefined) await fs.writeFile(path.join(root, 'a2', step + '.json'), typeof value === 'string' ? value : JSON.stringify(value));
        }
        child.emit('exit', driverCode);
      } catch (error) { child.emit('error', error); }
    });
    return child;
  };
  const options = { platform: 'win32', env: { ...hosted, RUNNER_TEMP: root }, spawnProcess, emit: (line: string) => output.push(line) };
  return { root, output, calls, options };
}

describe('A2 hosted runner boundary', () => {
  it.each([
    ['darwin', hosted], ['linux', hosted], ['win32', { ...hosted, RUNNER_ENVIRONMENT: 'self-hosted' }],
    ['win32', { ...hosted, GITHUB_ACTIONS: 'false' }], ['win32', {}],
  ])('refuses %s before filesystem writes or processes', async (platform, env) => {
    const spawnProcess = vi.fn(), output: string[] = [];
    expect(refusal(platform, env)).toBe(true);
    expect(await runProbe({ platform, env, spawnProcess, emit: (line: string) => output.push(line) })).toBe(2);
    expect(spawnProcess).not.toHaveBeenCalled();
    expect(output).toEqual(['@@a2 step=refused ok=0 code=2']);
  });
  it('reports all checks and a successful summary using only strict public lines', async () => {
    const h = await harness(); expect(await runProbe(h.options)).toBe(0);
    expect(h.calls).toHaveLength(6);
    for (const call of h.calls) expect(call.options.cwd).toBe(path.join(h.root, 'a2'));
    expect(h.calls[0].args).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(h.root, 'a2', 'controller.ps1')]);
    expect(h.calls[0].options).not.toHaveProperty('windowsVerbatimArguments');
    expect(h.output).toHaveLength(STEPS.length + 15 + 1);
    for (const line of h.output) expect(line).toMatch(publicLine);
    for (const step of STEPS) expect(h.output.filter(line => line.startsWith(`@@a2 step=${step} `))).toHaveLength(1);
    expect(h.output.at(-1)).toBe('@@a2 summary start-process=1 schtask=1 wsl-status=1 import=1 run=1');
    expect(h.output.join('\n')).not.toMatch(/forged|private native/);
    expect(await fs.readFile(path.join(h.root, 'a2', 'controller.stderr'), 'utf8')).toBe('private native error\n');
  });
  it.each([false, true])('failed observations do not fail the driver or hide independent steps (fallback=%s)', async fallback => {
    const h = await harness({ 'start-process': { ok: false, code: 124 }, schtask: { ok: fallback, code: fallback ? 0 : -1 },
      'health-after-install': { ok: false, code: -2 }, import: { ok: false, code: -2147024891 }, printf: { ok: false, code: 1 } });
    expect(await runProbe(h.options)).toBe(0);
    expect(h.output).toContain('@@a2 step=runner-install ok=1 code=0');
    expect(h.output).toContain('@@a2 step=run ok=1 code=0');
    expect(h.output.at(-1)).toBe(`@@a2 summary start-process=0 schtask=${Number(fallback)} wsl-status=0 import=0 run=0`);
  });
  it('treats missing/malformed evidence as failure and never prints arbitrary fields', async () => {
    const h = await harness({ 'create-user': undefined, 'start-process': 'not JSON', schtask: { ok: 'true', code: '0\nprivate' },
      import: { ok: true, code: 3.5 }, run: { ok: true, code: 0 }, printf: { ok: false, code: 0 } });
    expect(await runProbe(h.options)).toBe(0);
    for (const line of h.output) expect(line).toMatch(publicLine);
    expect(h.output).toContain('@@a2 step=create-user ok=0 code=-1');
    expect(h.output).toContain('@@a2 step=import ok=0 code=-1');
    expect(h.output.at(-1)).toContain('run=0');
  });
  it('returns 1 for a crashed driver and still reads available evidence', async () => {
    const h = await harness({ import: undefined }, 1);
    expect(await runProbe(h.options)).toBe(1);
    expect(h.output).toContain('@@a2 step=driver ok=0 code=1');
    expect(h.output).toContain('@@a2 step=runner-export ok=1 code=0');
  });
  it('refuses stale files without launching or publishing their evidence', async () => {
    const h = await harness(); await fs.mkdir(path.join(h.root, 'a2'));
    expect(await runProbe(h.options)).toBe(1); expect(h.calls).toHaveLength(0);
    expect(h.output.at(-1)).toBe('@@a2 summary start-process=0 schtask=0 wsl-status=0 import=0 run=0');
  });
  it('sanitizes invalid codes and false success claims', () => {
    for (const code of [undefined, null, '0', Infinity, 2 ** 54, 1.5, {}, []]) expect(evidence('import', { ok: true, code })).toBe('@@a2 step=import ok=0 code=-1');
    expect(evidence('import', { ok: true, code: -1 })).toBe('@@a2 step=import ok=0 code=-1');
  });
});

it('statically confines plaintext password use to the scheduler API and clear', () => {
  // macOS cannot execute New-LocalUser/Task Scheduler. These are static checks,
  // not a canary that never actually enters the credential generation path.
  const texts = scripts();
  expect(texts['controller.ps1']).toContain('RandomNumberGenerator');
  expect(texts['controller.ps1']).toContain('New-Object Security.SecureString');
  expect(texts['controller.ps1']).toContain('-Password $context.Credential.Password');
  const all = Object.values(texts).join('\n');
  expect(all.match(/GetNetworkCredential/g)).toHaveLength(1);
  expect(all.match(/\$plain\b/gi)).toHaveLength(3);
  const uses = all.split('\n').filter(line => /\$plain\b/i.test(line)).map(line => line.trim());
  expect(uses).toEqual([
    '$plain = $Context.Credential.GetNetworkCredential().Password',
    '$null = Register-ScheduledTask -TaskName $taskName -Action $action -Settings $settings -User $Context.Credential.UserName -Password $plain -RunLevel Limited -Force',
    '} finally { $plain = $null }',
  ]);
  expect(texts['launch.ps1']).toContain('finally { $plain = $null }');
  expect(Object.values(texts).join('\n')).not.toMatch(/ConvertFrom-SecureString|Export-Clixml|Start-Transcript|Write-(?:Output|Host).*\$(?:plain|secure|credential)/i);
});

it('generates ASCII files, uses -File only, and leaves WSL options unquoted', () => {
  const texts = scripts();
  for (const text of Object.values(texts)) {
    expect(text).not.toMatch(/[^\x00-\x7f]/);
    expect(text).not.toMatch(/-Command\b/);
    expect(text).not.toContain('"');
  }
  expect(texts['controller.ps1']).toContain('[char]1491, [char]1504, [char]1492, [char]32, [char]1499, [char]1492, [char]1503');
  expect(texts['common.ps1']).toContain("if ($Value -cmatch '\\A[A-Za-z0-9._:/=@+,-]+\\z') { return $Value }");
  expect(texts['launch.ps1']).toContain('-Credential $Context.Credential -LoadUserProfile');
  expect(texts['launch.ps1']).toContain('-RunLevel Limited');
  expect(texts['launch.ps1']).not.toContain('-ExecutionTimeLimit');
  expect(texts['controller.ps1']).toContain("Get-LocalGroup -SID 'S-1-5-32-545'");
  expect(texts['controller.ps1']).toContain("@('--install', '-d', 'Ubuntu-24.04', '--no-launch', '--web-download')");
  expect(texts['controller.ps1']).toContain("@('--export', 'Ubuntu-24.04'");
  expect(texts['worker.ps1']).toContain("@('--import', 'Ubuntu-24.04', $destination");
  expect(texts['worker.ps1']).toContain("@('-d', 'Ubuntu-24.04', '-u', 'root', '--', '/usr/bin/true')");
  expect(texts['worker.ps1']).toContain("[IO.File]::ReadAllText($Result + '.stdout') -ceq 'a2probe'");
  expect(texts['controller.ps1']).toContain('$ps.BeginStop($null, $null)');
  expect(texts['common.ps1']).toContain('Stop-Tree $p.Id');
});

it('kills a hung controller tree with a bounded taskkill and reports a crash', async () => {
  const directory = await temp(); const calls: any[] = [];
  const child = Object.assign(new EventEmitter(), { pid: 12345, kill: vi.fn() });
  const killer = Object.assign(new EventEmitter(), { kill: vi.fn() });
  let started!: () => void;
  const start = new Promise<void>(resolve => { started = resolve; });
  vi.useFakeTimers();
  const pending = capture('powershell.exe', ['-File', 'controller.ps1'], { directory, env: hosted, timeoutMs: 100,
    spawnProcess: (exe: string, args: string[], options: any) => { calls.push({ exe, args, options }); started(); return calls.length === 1 ? child : killer; } });
  await start;
  await vi.advanceTimersByTimeAsync(5101);
  expect(await pending).toBe(124);
  for (const call of calls) expect(call.options.cwd).toBe(directory);
  expect(calls[1].args).toEqual(['/PID', '12345', '/T', '/F']);
  expect(killer.kill).toHaveBeenCalled(); expect(child.kill).toHaveBeenCalled();
});

it('ships the same CI file types as Job A and passes the real privacy scanner', async () => {
  const root = await temp();
  for (const file of ['scripts/ci-windows-a2-probe.mjs', 'tests/scripts/ci-windows-a2-probe.test.ts', '.github/workflows/windows-a2-probe.yml']) {
    const target = path.join(root, file); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.copyFile(file, target);
    expect(await fs.readFile(file, 'utf8')).not.toMatch(/[\u2013\u2014]/);
  }
  await expect(validateClientArchiveContents(root)).resolves.toBeUndefined();
});

it('pins the dispatch-only public Windows workflow to the Job A actions', async () => {
  const source = await fs.readFile('.github/workflows/windows-a2-probe.yml', 'utf8');
  const doc = yaml.load(source);
  const existing = yaml.load(await fs.readFile('.github/workflows/windows-install.yml', 'utf8'));
  expect(doc.on).toEqual({ workflow_dispatch: null });
  expect(doc.permissions).toEqual({ contents: 'read' });
  const job = doc.jobs['windows-a2-probe'];
  expect(Object.keys(doc.jobs)).toHaveLength(1);
  expect(job.if).toBe(existing.jobs['windows-install'].if);
  expect(job['runs-on']).toBe('windows-2025'); expect(job['timeout-minutes']).toBe(45);
  const actions = job.steps.filter((s: any) => s.uses);
  expect(actions).toEqual(existing.jobs['windows-install'].steps.filter((s: any) => s.uses));
  for (const action of actions) expect(action.uses).toMatch(/@[a-f0-9]{40}$/);
  expect(job.steps.at(-1).run).toBe('node scripts/ci-windows-a2-probe.mjs');
  expect(source).not.toMatch(/upload-artifact|secrets\.|Get-Content|GITHUB_STEP_SUMMARY/);
});

it.each(['throw', 'error'])('handles a spawn %s without logging exception text or leaving a timer', async failure => {
  const root = await temp(); const output: string[] = [];
  vi.useFakeTimers();
  const code = await runProbe({ platform: 'win32', env: { ...hosted, RUNNER_TEMP: root },
    emit: (line: string) => { output.push(line); }, spawnProcess: () => {
      if (failure === 'throw') throw new Error('private launch failure');
      const child = Object.assign(new EventEmitter(), { pid: undefined, kill: vi.fn() });
      queueMicrotask(() => child.emit('error', new Error('private launch failure')));
      return child;
    } });
  expect(code).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
  expect(output.join('\n')).not.toContain('private');
  for (const line of output) expect(line).toMatch(publicLine);
});

it.each([0, 1])('summarizes only the post-install WSL observation (status=%s)', async status => {
  const h = await harness({
    'start-process': { ok: true, code: 0, detail: { whoami: true, localappdata: true, profile: false, status: status ? 0 : 1 } },
    schtask: { ok: true, code: 0, detail: { status: status ? 0 : 1 } },
    'health-after-install': { ok: true, code: 0, detail: { status } },
  });
  expect(await runProbe(h.options)).toBe(0);
  expect(h.output).toContain(`@@a2 step=start-process-wsl-status-before-install ok=${status} code=${status ? 0 : 1}`);
  expect(h.output).toContain('@@a2 step=start-process-profile ok=0 code=-1');
  expect(h.output.at(-1)).toBe(`@@a2 summary start-process=1 schtask=1 wsl-status=${status ? 0 : 1} import=1 run=1`);
});

it.each([-1, 124])('reports group enumeration failure %s separately from account and logon success', async code => {
  const h = await harness({ 'groups-only-users': { ok: false, code } });
  expect(await runProbe(h.options)).toBe(0);
  expect(h.output).toContain('@@a2 step=create-user ok=1 code=0');
  expect(h.output).toContain(`@@a2 step=groups-only-users ok=0 code=${code}`);
  expect(h.output.at(-1)).toContain('start-process=1 schtask=1');
});

it('does not claim run success without a successful import', async () => {
  const h = await harness({ import: { ok: false, code: -2 } });
  expect(await runProbe(h.options)).toBe(0);
  expect(h.output.at(-1)).toContain('import=0 run=0');
});

it('preserves the Windows regression guards in generated scripts', () => {
  // These assert the Windows-only paths without pretending to execute cmdlets.
  const { 'controller.ps1': controller, 'worker.ps1': worker, 'launch.ps1': launch, 'common.ps1': common, 'cleanup.ps1': cleanup } = scripts();
  const creation = controller.slice(controller.indexOf("Invoke-Step 'create-user'"), controller.indexOf('foreach ($method'));
  expect(creation.indexOf("'account.json'")).toBeLessThan(creation.indexOf('Add-LocalGroupMember'));
  expect(creation.indexOf('Set-Acl')).toBeLessThan(creation.indexOf('Add-LocalGroupMember'));
  expect(creation).toContain("if ($_.FullyQualifiedErrorId -notlike 'MemberExists*') { throw }");
  expect(creation).toContain("$state.ok = $true; $state.code = 0\n}\n# Account creation");
  expect(creation).toContain("Invoke-Step 'groups-only-users' 30");
  expect(worker).toContain('$r.ok = $r.whoami -and $r.localappdata');
  expect(worker).not.toContain('$r.whoami -and $r.profile');
  expect(worker.indexOf("Save-Result ($Result + '.identity')")).toBeLessThan(worker.indexOf("@('--status')"));
  expect(controller).toContain('Invoke-Step $method 240');
  expect(controller).toContain("Invoke-User 'health' $context.Method $context $state 220");
  expect(controller).toContain('$stepContext = $context.Clone()');
  expect(controller).toContain('$results[$method].detail.whoami -eq $true -and $results[$method].detail.localappdata -eq $true');
  expect(launch).not.toContain('$Context.Method');
  expect(launch).toMatch(/Start-Process[^\n]+\n\s+\$null = \$process.Handle/);
  expect(launch).toContain('$exited -and $null -ne $process.ExitCode');
  expect(launch).toContain("$taskState -notin @('Running', 'Queued') -and $null -ne $taskCode -and $taskCode -notin @(267009, 267011, 267045)");
  expect(launch).toContain('return (Read-UserFailure $result ([int]$_.Exception.HResult))');
  const exit = launch.slice(launch.indexOf('if ($exited) {'));
  expect(exit.indexOf('[IO.File]::Exists($result)')).toBeLessThan(exit.indexOf('Read-UserFailure $result $code'));
  expect(worker.indexOf("[IO.File]::WriteAllText($Result + '.pid'")).toBeLessThan(worker.indexOf("'common.ps1'"));
  expect(worker).toMatch(/if \(\[IO.File\]::Exists\(\$Result \+ '\.pid.cancel'\)\) \{\s+Remove-Item -LiteralPath \(\$Result \+ '\.pid'\)[^\n]*\n\s+exit 124/);
  expect(controller).toContain('Stop-Worker $state.WorkerPidFile');
  for (const text of [launch, cleanup]) {
    expect(text).toMatch(/finally \{[\s\S]*Stop-ScheduledTask[\s\S]*finally \{[\s\S]*Unregister-ScheduledTask/);
    expect(text).toContain('Stop-Worker');
  }
  expect(common).toContain('Stop-Tree $workerId');
  expect(common.match(/WorkingDirectory = \$PSScriptRoot/g)).toHaveLength(2);
  expect(launch.match(/-WorkingDirectory \$Context.Shared/g)).toHaveLength(2);
  const exporting = controller.slice(controller.indexOf("Invoke-Step 'runner-export'"), controller.indexOf('# Prefer'));
  expect(exporting).toContain("'ubuntu.tar.tmp'");
  expect(exporting).toContain("if ($state.code -eq 0) { [IO.File]::Move($temporary, (Join-Path $context.Shared 'ubuntu.tar')) }");
  expect(exporting).toContain("$context.ExportOk = $results['runner-export'].ok -and $results['runner-export'].code -eq 0");
  expect(controller).toContain('!$context.ExportOk');
  expect(controller).toContain("if ($context.Mode -ne 'import' -and !$context.ImportOk) { $state.code = -2; return }");
  expect(controller.indexOf("Invoke-Step 'health-after-install'")).toBeGreaterThan(controller.indexOf("Invoke-Step 'runner-export'"));
});

it.each([0, 1, null])('runs independent cleanup after controller exit %s', async driverCode => {
  const h = await harness({}, driverCode as any);
  expect(await runProbe(h.options)).toBe(driverCode === 0 ? 0 : 1);
  const cleanups = h.calls.filter(call => call.args.includes(path.join(h.root, 'a2', 'cleanup.ps1')));
  expect(cleanups.map(call => call.args.at(-1)).sort()).toEqual(['health', 'health-after-install', 'import', 'printf', 'run']);
  for (const call of cleanups) expect(call.options.cwd).toBe(path.join(h.root, 'a2'));
});

it('cleans scheduled workers after a controller timeout, even if it exits during taskkill', async () => {
  const root = await temp(); const calls: any[] = []; const output: string[] = [];
  let started!: () => void;
  const start = new Promise<void>(resolve => { started = resolve; });
  const controller = Object.assign(new EventEmitter(), { pid: 12345, kill: vi.fn() });
  const killer = Object.assign(new EventEmitter(), { kill: vi.fn() });
  vi.useFakeTimers();
  const pending = runProbe({ platform: 'win32', env: { ...hosted, RUNNER_TEMP: root }, timeoutMs: 100,
    emit: line => output.push(line), spawnProcess: (exe: string, args: string[], options: any) => {
      calls.push({ exe, args, options });
      if (calls.length === 1) { started(); return controller; }
      if (exe === 'taskkill.exe') { queueMicrotask(() => controller.emit('exit', 1)); return killer; }
      const cleanup = Object.assign(new EventEmitter(), { kill: vi.fn() });
      queueMicrotask(() => cleanup.emit('exit', 0));
      return cleanup;
    } });
  await start;
  await vi.advanceTimersByTimeAsync(5101);
  expect(await pending).toBe(1);
  expect(killer.kill).toHaveBeenCalled();
  expect(calls.filter(call => call.args.includes(path.join(root, 'a2', 'cleanup.ps1')))).toHaveLength(5);
  expect(output).toContain('@@a2 step=driver ok=0 code=1');
  expect(vi.getTimerCount()).toBe(0);
});

// Execute the generated poll with mocked scheduler cmdlets on Windows. No task
// or account is created; filesystem publication uses a disposable directory.
it.skipIf(process.platform !== 'win32')('waits through queued and running tasks until successful worker publication', async () => {
  const root = await temp();
  await fs.writeFile(path.join(root, 'launch.ps1'), scripts()['launch.ps1']);
  const testScript = String.raw`
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'launch.ps1')
function Quote-Argument($Value) { return $Value }
function Stop-Worker($PidFile) {}
function New-ScheduledTaskAction {}
function New-ScheduledTaskSettingsSet {}
function Register-ScheduledTask {}
function Start-ScheduledTask {}
function Stop-ScheduledTask {}
function Unregister-ScheduledTask {}
$script:poll = 0
# Also exercise stale successful results while queued/running and all three
# pending result codes while the state says Ready.
$script:states = @('Queued', 'Queued', 'Running', 'Ready', 'Ready', 'Ready', 'Running')
$script:codes = @(267045, 0, 0, 267009, 267011, 267045, 267009)
function Get-ScheduledTaskInfo { return @{ LastTaskResult = $script:codes[$script:poll] } }
function Get-ScheduledTask { return @{ State = $script:states[$script:poll] } }
function Start-Sleep {
    $script:poll++
    if ($script:poll -eq 7) {
        [IO.File]::WriteAllText((Join-Path $PSScriptRoot 'schtask-health.json'), '{"ok":true,"code":0}')
    }
}
$secure = ConvertTo-SecureString 'test-only' -AsPlainText -Force
$context = @{ Shared = $PSScriptRoot; Root = $PSScriptRoot; Credential = (New-Object Management.Automation.PSCredential ('test-only', $secure)) }
$result = Invoke-User 'health' 'schtask' $context @{} 10
if (!$result.ok -or $result.code -ne 0 -or $script:poll -ne 7) { throw 'POLL_FAILED' }
`;
  const file = path.join(root, 'poll-test.ps1');
  await fs.writeFile(file, testScript);
  expect(() => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { timeout: 15000 })).not.toThrow();
});
