import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { powershells } from "./shells";
import { fileCommand } from "./file-command";
import messages from "../../install/messages-he.json";

const exec = promisify(execFile);
const root = path.resolve("install/windows");
const temporary: string[] = [];
const children: ReturnType<typeof spawn>[] = [];
const quote = (s: string) => "'" + s.replaceAll("'", "''") + "'";
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "board-worker-")); temporary.push(dir);
  const local = path.join(dir, "\u05d3\u05e0\u05d4's folder");
  const phases = path.join(local, "CampaignBoard/phases");
  await fs.mkdir(phases, { recursive: true });
  await fs.cp(root, path.join(dir, "install/windows"), { recursive: true });
  await fs.copyFile("install/messages-he.json", path.join(dir, "install/messages-he.json"));
  await fs.writeFile(path.join(dir, "fake.cjs"), `require('node:fs').appendFileSync(process.env.CAMPAIGN_BOARD_WSL_RECORD, JSON.stringify({args:process.argv.slice(2),utf8:process.env.WSL_UTF8})+'\\n'); process.exit(Number(process.env.CAMPAIGN_BOARD_FAKE_EXIT || 0));`);
  const hook = path.join(dir, "launch.ps1");
  await fs.writeFile(hook, `param([string]$EncodedCommand, [string]$TaskName, [string]$Operation)
if ($Operation) { [IO.File]::AppendAllText((Join-Path $env:CAMPAIGN_BOARD_FIXTURE 'task-clean.txt'), $Operation + ':' + $TaskName + [Environment]::NewLine); return }
[IO.File]::AppendAllText($env:CAMPAIGN_BOARD_LAUNCH_RECORD, $(if ($TaskName) { 'task' } else { 'process' }) + [Environment]::NewLine)
if ($TaskName -or $env:CAMPAIGN_BOARD_CAPTURE_BEFORE_PROCESS -eq '1') {
    $recordPath = Join-Path (Join-Path (Join-Path $env:CAMPAIGN_BOARD_LOCALAPPDATA 'CampaignBoard') 'phases') 'selftest.json'
    $snapshotName = if ($TaskName) { 'before-task.json' } else { 'before-process.json' }
    if ([IO.File]::Exists($recordPath)) { [IO.File]::WriteAllText((Join-Path $env:CAMPAIGN_BOARD_FIXTURE $snapshotName), [IO.File]::ReadAllText($recordPath)) }
}
if (!$TaskName -and $env:CAMPAIGN_BOARD_LAUNCH_FAIL -eq '1') { return }
if ($TaskName -and $env:CAMPAIGN_BOARD_TASK_FAIL -eq '1') { throw 'blocked' }
if (!$TaskName -and $env:CAMPAIGN_BOARD_LAUNCH_LATE -eq '1') {
    $body = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($EncodedCommand))
    $body = $body.Replace('exit $result', '[IO.File]::WriteAllText((Join-Path $env:CAMPAIGN_BOARD_FIXTURE ''late.exit''), [string]$result); exit $result')
    $EncodedCommand = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($body))
}
$dead = !$TaskName -and $env:CAMPAIGN_BOARD_LAUNCH_DEAD -eq '1'
if ($dead) { $EncodedCommand = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes('Start-Sleep -Milliseconds 200; exit 0')) }
$process = Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $EncodedCommand) -RedirectStandardOutput (Join-Path $env:CAMPAIGN_BOARD_FIXTURE ($TaskName + 'worker.out')) -RedirectStandardError (Join-Path $env:CAMPAIGN_BOARD_FIXTURE ($TaskName + 'worker.err')) -PassThru
try {
    $identity = Get-WorkerIdentity $process.Id
    if ($dead) { $null = $process.WaitForExit(5000) }
    if (!$TaskName -and $env:CAMPAIGN_BOARD_LAUNCH_LATE -eq '1') { [IO.File]::WriteAllText((Join-Path $env:CAMPAIGN_BOARD_FIXTURE 'late.pid'), [string]$process.Id); return }
    $identity
} finally { $process.Dispose() }
`);
  const env: NodeJS.ProcessEnv = { ...process.env, CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_LOCALAPPDATA: local,
    CAMPAIGN_BOARD_WORKER_START_HOOK: hook, CAMPAIGN_BOARD_WORKER_TASK_HOOK: hook,
    CAMPAIGN_BOARD_SELFTEST_SECONDS: "1", CAMPAIGN_BOARD_WORKER_MARKER_MS: "6000", CAMPAIGN_BOARD_WAIT_MS: "10000",
    CAMPAIGN_BOARD_WSL_EXE: process.execPath, CAMPAIGN_BOARD_WSL_PREFIX: "fake.cjs",
    CAMPAIGN_BOARD_WSL_RECORD: path.join(dir, "wsl.jsonl"), CAMPAIGN_BOARD_LAUNCH_RECORD: path.join(dir, "launches.txt"), CAMPAIGN_BOARD_FIXTURE: dir };
  return { dir, phases, env, board: path.join(dir, "install/windows/board.ps1"), worker: path.join(dir, "install/windows/worker.ps1") };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function command(shell: string, f: Pick<Fixture, "dir" | "env">, body: string, extra = {}) {
  return fileCommand(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", body], { cwd: f.dir, env: { ...f.env, ...extra }, timeout: 45000 });
}
const run = (shell: string, f: Fixture, args: string[], extra = {}) => command(shell, f, `& ${quote(f.board)} ${args.map(quote).join(" ")}; exit $LASTEXITCODE`, extra);
async function json(f: Fixture, suffix = ".json", phase = "selftest") { return JSON.parse(await fs.readFile(path.join(f.phases, phase + suffix), "utf8")); }
async function current(f: Fixture) { return (await fs.readFile(path.join(f.phases, "selftest.current"), "utf8")).trim(); }
async function launches(f: Fixture) { return (await fs.readFile(f.env.CAMPAIGN_BOARD_LAUNCH_RECORD!, "utf8")).trim().split(/\r?\n/); }
function result(value: { code: number; stdout: string; stderr: string }, code: string, exit: number) {
  expect(value.stderr).toBe(""); expect(value.code, value.stdout).toBe(exit);
  expect(value.stdout).toMatch(new RegExp(`@@board step=[a-z-]+ status=[a-z-]+ code=${code}(?: attempt=[a-f0-9]{32})?\\r?\\n?$`));
  expect(value.stdout.match(/@@board /g)).toHaveLength(1);
}
async function seed(f: Fixture, owner: object = { pid: 2147483647, created: "1" }) {
  const attempt = "a".repeat(32);
  await fs.writeFile(path.join(f.phases, "selftest.current"), attempt);
  await fs.writeFile(path.join(f.phases, "selftest.lock"), JSON.stringify({ attempt, ...owner }));
  return attempt;
}
afterEach(async () => {
  for (const child of children.splice(0)) child.kill();
  // A failed assertion must not leave a fixture worker running.
  for (const dir of temporary.splice(0)) {
    const phases = path.join(dir, "\u05d3\u05e0\u05d4's folder/CampaignBoard/phases");
    for (const name of await fs.readdir(phases).catch(() => [])) {
      if (!name.endsWith(".started.json")) continue;
      const marker = JSON.parse(await fs.readFile(path.join(phases, name), "utf8"));
      if (powershells.length) await command(powershells[0], { dir, env: { ...process.env, CAMPAIGN_BOARD_TEST: "1" } }, `. ${quote(path.join(dir, "install/windows/lib/entry.ps1"))}; . ${quote(path.join(dir, "install/windows/lib/worker.ps1"))}; $p = Get-Process -Id ${Number(marker.pid)} -ErrorAction SilentlyContinue; if ($p -and (Test-WorkerIdentity @{ pid = ${Number(marker.pid)}; created = ${quote(String(marker.created))} })) { $p.Kill(); $null = $p.WaitForExit(5000) }`).catch(() => {});
    }
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

for (const shell of powershells.length ? powershells : ["unavailable"]) describe.skipIf(!powershells.length)(`Windows worker (${shell})`, { timeout: 60000 }, () => {
  it.each(['ca', 'provision', 'clone', 'advance', 'net-probe', 'node', 'python', 'claude-install', 'deps', 'browser', 'configure', 'doctor', 'login-wait'])("dispatches %s and preserves the body result through start/wait", async phase => {
    const f = await fixture();
    const hook = path.join(f.dir, 'bodies.ps1');
    await fs.writeFile(hook, `
function Save-FakeBody {
    param([string]$Body, [string]$Step, [string]$Name)
    [IO.File]::WriteAllText((Join-Path $env:CAMPAIGN_BOARD_FIXTURE 'body.json'), (@{ body = $Body; step = $Step; name = $Name } | ConvertTo-Json))
    $result = New-PhaseResult 'need-user' 'NET_BLOCKED'
    $result | Add-Member -NotePropertyName Hosts -NotePropertyValue 'github.com,nodejs.org'
    return $result
}
function Invoke-PhaseCa { param([string]$Name) Save-FakeBody 'Ca' '' $Name }
function Invoke-PhaseProvision { param([string]$Name) Save-FakeBody 'Provision' '' $Name }
function Invoke-PhaseClone { param([string]$Name) Save-FakeBody 'Clone' '' $Name }
function Invoke-PhaseUpdate { param([string]$Operation, [string]$Name, [switch]$StopBoard) Save-FakeBody 'Update' '' $Name }
function Invoke-PhaseNetProbe { param([string]$Name) Save-FakeBody 'NetProbe' '' $Name }
function Invoke-PhaseLinuxStep { param([string]$Step, [string]$Name) Save-FakeBody 'LinuxStep' $Step $Name }
function Invoke-PhaseLoginWait { param([string]$Name) Save-FakeBody 'LoginWait' '' $Name }
`);
    f.env.CAMPAIGN_BOARD_WORKER_BODY_HOOK = hook;
    result(await run(shell, f, ['start', phase]), 'WORKER_STARTED', 0);
    const waited = await run(shell, f, ['wait', phase]);
    expect(waited.code).toBe(10); expect(waited.stderr).toBe('');
    expect(waited.stdout).toContain(' hosts=github.com,nodejs.org');
    expect(waited.stdout).not.toContain('{hosts}');
    expect(await json(f, '.json', phase)).toMatchObject({ status: 'need-user', code: 'NET_BLOCKED', exitCode: 10, hosts: 'github.com,nodejs.org' });
    const bodies: Record<string, string> = { ca: 'Ca', provision: 'Provision', clone: 'Clone', advance: 'Update', 'net-probe': 'NetProbe', 'login-wait': 'LoginWait' };
    expect(JSON.parse(await fs.readFile(path.join(f.dir, 'body.json'), 'utf8'))).toEqual({ body: bodies[phase] || 'LinuxStep', step: bodies[phase] ? '' : phase, name: '' });
  });
  it.each([['advance', 'clone'], ['clone', 'advance']])('admits only one concurrent %s/%s start', async (first, second) => {
    const f = await fixture(), hook = path.join(f.dir, 'update-race.ps1');
    await fs.writeFile(hook, `
function Invoke-PhaseUpdate { param([string]$Operation, [switch]$StopBoard) Start-Sleep -Seconds 5; New-PhaseResult 'ok' 'UPDATE_ADVANCED' }
function Invoke-PhaseClone { Start-Sleep -Seconds 5; New-PhaseResult 'ok' 'CLONE_OK' }
`);
    f.env.CAMPAIGN_BOARD_WORKER_BODY_HOOK = hook;
    f.env.CAMPAIGN_BOARD_WORKER_DELAY_MS = '500';
    const both = await Promise.all([run(shell, f, ['start', first]), run(shell, f, ['start', second])]);
    expect(both.map(r => r.code).sort()).toEqual([0, 10]);
    const winner = both[0].code === 0 ? first : second;
    result(both.find(r => r.code === 10)!, 'UPDATE_BUSY', 10);
    result(await run(shell, f, ['wait', winner]), winner === 'advance' ? 'UPDATE_ADVANCED' : 'CLONE_OK', 0);
  });
  it.each(['doctor', 'advance'])('prints the %s warning through start/wait without changing its result', async phase => {
    const f = await fixture(), hook = path.join(f.dir, 'warning.ps1');
    const retained = '/home/board/.campaign-board-upd-tmp-Abcd1234';
    await fs.writeFile(hook, phase === 'doctor' ? `function Invoke-PhaseLinuxStep { $r=New-PhaseResult 'ok' 'DOCTOR_OK'; $r | Add-Member -NotePropertyName UpdateWarning -NotePropertyValue $true; return $r }` : `function Invoke-PhaseUpdate { $r=New-PhaseResult 'ok' 'UPDATE_ADVANCED'; $r | Add-Member -NotePropertyName StageRetained -NotePropertyValue '${retained}'; return $r }`);
    f.env.CAMPAIGN_BOARD_WORKER_BODY_HOOK = hook;
    result(await run(shell, f, ['start', phase]), 'WORKER_STARTED', 0);
    const r = await run(shell, f, ['wait', phase]); result(r, phase === 'doctor' ? 'DOCTOR_OK' : 'UPDATE_ADVANCED', 0);
    expect(r.stdout).toContain(phase === 'doctor' ? '@@warning code=UPDATE_JOURNAL' : '@@warning code=UPDATE_STAGE_RETAINED path=' + retained);
    if (phase === 'doctor') expect(r.stdout).toContain(messages['doctor.update_journal']);
  });
  it('a delayed worker rechecks admission, records UPDATE_BUSY and exits 10', async () => {
    const f = await fixture(), attempt = 'a'.repeat(32);
    await fs.writeFile(path.join(f.phases, 'clone.current'), attempt);
    const r = await command(shell, f, `. ${quote(path.join(root, 'lib/entry.ps1'))}; . ${quote(path.join(root, 'lib/worker.ps1'))}; $lock=Open-WorkerLock ${quote(path.join(f.phases, 'advance'))}; Write-WorkerOwner $lock (Get-WorkerIdentity $PID); $lock.Dispose(); & ${quote(f.worker)} clone ${attempt}; exit $LASTEXITCODE`);
    expect(r.code, r.stderr).toBe(10);
    expect(await json(f, '.json', 'clone')).toMatchObject({status:'need-user',code:'UPDATE_BUSY',exitCode:10});
    await expect(fs.stat(path.join(f.phases, 'clone.started.json'))).rejects.toThrow();
  });
  it('releases admission when its holder dies before publishing a child, then admits only one conflicting phase', async () => {
    const f = await fixture(), ready = path.join(f.dir, 'admission-ready'), hook = path.join(f.dir, 'admission-bodies.ps1');
    await fs.writeFile(hook, `function Invoke-PhaseUpdate { Start-Sleep -Seconds 5; New-PhaseResult 'ok' 'UPDATE_ADVANCED' }; function Invoke-PhaseClone { Start-Sleep -Seconds 5; New-PhaseResult 'ok' 'CLONE_OK' }`);
    f.env.CAMPAIGN_BOARD_WORKER_BODY_HOOK = hook;
    const body = `. ${quote(path.join(root, 'lib/entry.ps1'))}; . ${quote(path.join(root, 'lib/worker.ps1'))}; $admission=Open-EntryLock ${quote(f.phases)} 'admission.lock'; $lock=Open-WorkerLock ${quote(path.join(f.phases, 'advance'))}; Write-WorkerOwner $lock (Get-WorkerIdentity $PID); [IO.File]::WriteAllText(${quote(ready)}, 'ready'); Start-Sleep -Seconds 40`;
    const child = spawn(shell, ['-NoProfile', '-EncodedCommand', Buffer.from(body, 'utf16le').toString('base64')], {env:f.env,stdio:'ignore'}); children.push(child);
    for (let i=0; i<200; i++) { if (await fs.stat(ready).catch(() => null)) break; await new Promise(r => setTimeout(r, 50)); }
    expect(await fs.readFile(ready, 'utf8')).toBe('ready');
    child.kill('SIGKILL'); await new Promise<void>(resolve => child.once('exit', () => resolve()));
    const both = await Promise.all([run(shell, f, ['start', 'advance']), run(shell, f, ['start', 'clone'])]);
    expect(both.map(r => r.code).sort()).toEqual([0,10]);
    result(both.find(r => r.code === 10)!, 'UPDATE_BUSY', 10);
    const winner = both[0].code === 0 ? 'advance' : 'clone';
    result(await run(shell, f, ['wait', winner]), winner === 'advance' ? 'UPDATE_ADVANCED' : 'CLONE_OK', 0);
  });
  it.each([false, true])('passes --stop-board through the hidden worker (task fallback %s)', async fallback => {
    const f = await fixture(), hook = path.join(f.dir, 'stop-board.ps1');
    await fs.writeFile(hook, `function Invoke-PhaseUpdate { param([string]$Operation, [switch]$StopBoard)
 [IO.File]::WriteAllText((Join-Path $env:CAMPAIGN_BOARD_FIXTURE 'update-args.json'), (@{operation=$Operation;stop=[bool]$StopBoard} | ConvertTo-Json))
 New-PhaseResult 'ok' 'UPDATE_ADVANCED'
}`);
    f.env.CAMPAIGN_BOARD_WORKER_BODY_HOOK = hook;
    if (fallback) f.env.CAMPAIGN_BOARD_LAUNCH_FAIL = '1';
    result(await run(shell, f, ['start', 'advance', '--stop-board']), 'WORKER_STARTED', 0);
    result(await run(shell, f, ['wait', 'advance']), 'UPDATE_ADVANCED', 0);
    expect(JSON.parse(await fs.readFile(path.join(f.dir, 'update-args.json'), 'utf8'))).toEqual({operation:'advance',stop:true});
  });
  it.each([['ok', 0], ['skip', 0], ['need-user', 10], ['fail', 20]] as const)("preserves a body terminal %s/%s", async (status, exitCode) => {
    const f = await fixture(), hook = path.join(f.dir, 'body-result.ps1');
    await fs.writeFile(hook, `function Invoke-PhaseLinuxStep { param([string]$Step, [string]$Name) New-PhaseResult '${status}' 'WORKER_SELFTEST' }`);
    f.env.CAMPAIGN_BOARD_WORKER_BODY_HOOK = hook;
    result(await run(shell, f, ['start', 'node']), 'WORKER_STARTED', 0);
    result(await run(shell, f, ['wait', 'node']), 'WORKER_SELFTEST', exitCode);
    expect(await json(f, '.json', 'node')).toMatchObject({ status, code: 'WORKER_SELFTEST', exitCode });
  });
  it("shares a deadline with nested phase calls and rejects mismatched hosts", async () => {
    const f = await fixture();
    const outcome = await command(shell, f, `
. ${quote(path.join(root, 'lib/native.ps1'))}
. ${quote(path.join(root, 'lib/entry.ps1'))}
. ${quote(path.join(root, 'lib/phases.ps1'))}
. ${quote(path.join(root, 'lib/worker.ps1'))}
$phaseWorkerBudget = @{ Clock = [Diagnostics.Stopwatch]::StartNew(); Deadline = 1000 }
$bounded = Get-PhaseTimeout 1800000
if ($bounded -le 0 -or $bounded -gt 1000) { throw 'Unbounded native call' }
$phaseWorkerBudget.Deadline = 0
try { $null = Get-PhaseTimeout 1000; throw 'Missing timeout' } catch { if ($_.Exception.Message -cne 'STEP_TIMEOUT') { throw } }
if ((Get-WorkerPhaseTimeout 'deps') -le 1800000 -or (Get-WorkerPhaseTimeout 'login-wait') -le 600000) { throw 'Missing margin' }
$attempt = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
$record = New-WorkerResult 'net-probe' $attempt 'need-user' 'NET_BLOCKED' 10 -Hosts 'github.com'
$valid = $false
$converted = ConvertTo-WorkerResult $record 'net-probe' $attempt -Valid ([ref]$valid)
if (!$valid -or $converted.hosts -cne 'github.com') { throw 'Hosts lost' }
$record.hosts = 'nodejs.org'
$converted = ConvertTo-WorkerResult $record 'net-probe' $attempt -Valid ([ref]$valid)
if ($valid -or $converted.code -cne 'STEP_NO_RESULT') { throw 'Mismatched hosts accepted' }
$record.hosts = "github.com\`nPRIVATE"
$null = ConvertTo-WorkerResult $record 'net-probe' $attempt -Valid ([ref]$valid)
if ($valid) { throw 'Injected hosts accepted' }
`);
    expect(outcome).toMatchObject({ code: 0, stdout: '', stderr: '' });
  });
  it("starts, waits and preserves exact catalog UTF-8 bytes without a BOM or worker output", async () => {
    const f = await fixture(); result(await run(shell, f, ["start", "selftest"]), "WORKER_STARTED", 0);
    result(await run(shell, f, ["wait", "selftest"]), "WORKER_SELFTEST", 0);
    const bytes = await fs.readFile(path.join(f.phases, "selftest.json"));
    expect(bytes.subarray(0, 3)).not.toEqual(Buffer.from([239, 187, 191]));
    const record = JSON.parse(bytes.toString("utf8"));
    expect(record).toMatchObject({ attempt: await current(f), status: "ok", code: "WORKER_SELFTEST", exitCode: 0 });
    expect(Buffer.from(record.message)).toEqual(Buffer.from((messages as Record<string, string>).WORKER_SELFTEST));
    expect(bytes.includes(Buffer.from(record.message))).toBe(true);
    expect(await fs.readFile(path.join(f.dir, "worker.out"), "utf8")).toBe("");
    expect(await fs.readFile(path.join(f.dir, "worker.err"), "utf8")).toBe("");
  });
  it("rejects a second start and a duplicate worker without writes", async () => {
    const f = await fixture(); f.env.CAMPAIGN_BOARD_SELFTEST_SECONDS = "10";
    result(await run(shell, f, ["start", "selftest"]), "WORKER_STARTED", 0);
    expect(await json(f)).toMatchObject({ status: "running" });
    const attempt = await current(f), marker = await json(f, ".started.json");
    result(await run(shell, f, ["start", "selftest"]), "WORKER_RUNNING", 30);
    const duplicate = await command(shell, f, `$clock = [Diagnostics.Stopwatch]::StartNew(); & ${quote(f.worker)} selftest ${attempt}; $code = $LASTEXITCODE; [IO.File]::WriteAllText(${quote(path.join(f.dir, "duplicate.ms"))}, [string]$clock.ElapsedMilliseconds); exit $code`);
    expect(Number(await fs.readFile(path.join(f.dir, "duplicate.ms"), "utf8"))).toBeLessThan(1800);
    expect(duplicate.stdout + duplicate.stderr).toBe(""); expect(duplicate.code).toBe(30);
    expect(await current(f)).toBe(attempt); expect(await json(f, ".started.json")).toEqual(marker);
    expect(await launches(f)).toEqual(["process"]);
  });
  it.each([false, true])("marks a stale lock lost before starting a replacement (reused PID=%s)", async reused => {
    const f = await fixture();
    const old = await seed(f, { pid: reused ? process.pid : 2147483647, created: "1" });
    // Gate worker entry until the lost record is inspected. A four-second sleep
    // races PS 5.1 startup/CIM, and leaves only ~3 seconds of the old 8-second
    // polling window for those operations plus terminal publication on CI.
    const release = path.join(f.dir, 'release-worker');
    const hook = path.join(f.dir, 'gate.ps1');
    await fs.writeFile(hook, `$clock = [Diagnostics.Stopwatch]::StartNew()
while (![IO.File]::Exists(${quote(release)})) {
    if ($clock.ElapsedMilliseconds -ge 30000) { throw 'Test did not release the replacement worker' }
    Start-Sleep -Milliseconds 50
}
`);
    f.env.CAMPAIGN_BOARD_WORKER_BODY_HOOK = hook;
    f.env.CAMPAIGN_BOARD_CAPTURE_BEFORE_PROCESS = "1";
    f.env.CAMPAIGN_BOARD_WORKER_MARKER_MS = "100";
    f.env.CAMPAIGN_BOARD_WAIT_MS = "30000";
    let replacement = '';
    try {
      result(await run(shell, f, ["start", "selftest"]), "WORKER_RUNNING", 30);
      const lost = { attempt: old, status: "lost", code: "WORKER_LOST" };
      expect(JSON.parse(await fs.readFile(path.join(f.dir, 'before-process.json'), 'utf8'))).toMatchObject(lost);
      expect(await json(f)).toMatchObject(lost);
      replacement = await current(f);
      expect(replacement).not.toBe(old);
      expect(await launches(f)).toEqual(['process']);
    } finally { await fs.writeFile(release, ''); }
    result(await run(shell, f, ["wait", "selftest"]), "WORKER_SELFTEST", 0);
    expect(await current(f)).toBe(replacement);
    expect(await json(f)).toMatchObject({ attempt: replacement, status: 'ok', code: 'WORKER_SELFTEST' });
    expect(await launches(f)).toEqual(['process']);
  }, 90000);
  it("ignores another attempt's terminal record and reports loss", async () => {
    const f = await fixture(), attempt = await seed(f);
    await fs.writeFile(path.join(f.phases, "selftest.json"), JSON.stringify({ attempt: "b".repeat(32), status: "ok", code: "WORKER_SELFTEST", exitCode: 0 }));
    result(await run(shell, f, ["wait", "selftest"]), "WORKER_LOST", 20);
    expect(await json(f)).toMatchObject({ attempt, status: "lost" });
  });
  it("detects a worker killed mid-phase and resumes on start", async () => {
    const f = await fixture(); f.env.CAMPAIGN_BOARD_SELFTEST_SECONDS = "30";
    result(await run(shell, f, ["start", "selftest"]), "WORKER_STARTED", 0);
    const marker = await json(f, ".started.json");
    await command(shell, f, `$p = Get-Process -Id ${marker.pid}; $p.Kill(); $null = $p.WaitForExit(5000)`);
    result(await run(shell, f, ["wait", "selftest"]), "WORKER_LOST", 20);
    result(await run(shell, f, ["start", "selftest"], { CAMPAIGN_BOARD_SELFTEST_SECONDS: "0" }), "WORKER_STARTED", 0);
    expect(await current(f)).not.toBe(marker.attempt);
    result(await run(shell, f, ["wait", "selftest"]), "WORKER_SELFTEST", 0);
  });
  it("reconciles a live process after marker timeout without scheduling a second worker", async () => {
    const f = await fixture(); f.env.CAMPAIGN_BOARD_WORKER_DELAY_MS = "3000"; f.env.CAMPAIGN_BOARD_WORKER_MARKER_MS = "100";
    result(await run(shell, f, ["start", "selftest"]), "WORKER_RUNNING", 30);
    result(await run(shell, f, ["start", "selftest"]), "WORKER_RUNNING", 30);
    expect(await launches(f)).toEqual(["process"]);
    result(await run(shell, f, ["wait", "selftest"]), "WORKER_SELFTEST", 0);
  });
  it.each(["FAIL", "DEAD"])("uses the one-shot task hook when creation returned no live process (%s)", async mode => {
    const f = await fixture(); f.env[`CAMPAIGN_BOARD_LAUNCH_${mode}`] = "1"; f.env.CAMPAIGN_BOARD_WORKER_MARKER_MS = "2000";
    result(await run(shell, f, ["start", "selftest"]), "WORKER_STARTED", 0);
    expect(await launches(f)).toEqual(["process", "task"]);
    const lost = JSON.parse(await fs.readFile(path.join(f.dir, "before-task.json"), "utf8"));
    expect(lost).toMatchObject({ status: "lost", code: "WORKER_LOST" }); expect(lost.attempt).not.toBe(await current(f));
    expect(await fs.readFile(path.join(f.dir, "task-clean.txt"), "utf8")).toContain(`remove:CampaignBoard-selftest-${lost.attempt}`);
    result(await run(shell, f, ["wait", "selftest"]), "WORKER_SELFTEST", 0);
  });

  it("does not confuse a live stale marker with the current lock holder", async () => {
    const f = await fixture(); f.env.CAMPAIGN_BOARD_SELFTEST_SECONDS = "10";
    result(await run(shell, f, ["start", "selftest"]), "WORKER_STARTED", 0);
    const attempt = await current(f), marker = await json(f, ".started.json");
    await fs.writeFile(path.join(f.phases, "selftest.started.json"), JSON.stringify({ ...marker, attempt: "b".repeat(32) }));
    const value = await command(shell, f, `$clock = [Diagnostics.Stopwatch]::StartNew(); & ${quote(f.worker)} selftest ${attempt}; $code = $LASTEXITCODE; [IO.File]::WriteAllText(${quote(path.join(f.dir, "queued.ms"))}, [string]$clock.ElapsedMilliseconds); exit $code`);
    expect(value).toMatchObject({ code: 30, stdout: "", stderr: "" });
    expect(Number(await fs.readFile(path.join(f.dir, "queued.ms"), "utf8"))).toBeGreaterThanOrEqual(1900);
    expect(await current(f)).toBe(attempt);
  });
  it("returns WORKER_BLOCKED when both paths fail", async () => {
    const f = await fixture(); f.env.CAMPAIGN_BOARD_LAUNCH_FAIL = "1"; f.env.CAMPAIGN_BOARD_TASK_FAIL = "1"; f.env.CAMPAIGN_BOARD_WORKER_MARKER_MS = "100";
    result(await run(shell, f, ["start", "selftest"]), "WORKER_BLOCKED", 10);
    result(await run(shell, f, ["wait", "selftest"]), "WORKER_BLOCKED", 10);
    expect(await launches(f)).toEqual(["process", "task"]);
  });
  it.each(["distro-install", "distro-version"])("runs %s in the foreground using exact native arguments", async phase => {
    const f = await fixture(); result(await run(shell, f, ["start", phase]), "WORKER_STARTED", 0);
    result(await run(shell, f, ["wait", phase]), "DISTRO_REPAIRED", 0);
    expect(JSON.parse((await fs.readFile(f.env.CAMPAIGN_BOARD_WSL_RECORD!, "utf8")).trim())).toEqual({ args: phase === "distro-install" ? ["--install", "-d", "Ubuntu-24.04", "--no-launch"] : ["--set-version", "Ubuntu-24.04", "2"], utf8: "1" });
  });
  it("records native failure and refuses selftest outside test mode", async () => {
    const f = await fixture(); result(await run(shell, f, ["start", "distro-version"], { CAMPAIGN_BOARD_FAKE_EXIT: "7" }), "WORKER_STARTED", 0);
    result(await run(shell, f, ["wait", "distro-version"]), "DISTRO_FAILED", 20);
    result(await run(shell, f, ["start", "selftest"], { CAMPAIGN_BOARD_TEST: "0" }), "USAGE", 2);
    const invalid = await command(shell, f, `& ${quote(f.worker)} selftest bad; exit $LASTEXITCODE`);
    expect(invalid).toMatchObject({ code: 2, stdout: "", stderr: "" });
  });
  it.each([["ok", "WORKER_SELFTEST", 0], ["skip", "WORKER_SELFTEST", 0], ["need-user", "WORKER_BLOCKED", 10], ["fail", "WORKER_FAILED", 20]] as const)("replays the current %s record exactly", async (status, code, exitCode) => {
    const f = await fixture(), attempt = await seed(f);
    const lastLine = `@@board step=selftest status=${status} code=${code} attempt=${attempt}`;
    await fs.writeFile(path.join(f.phases, "selftest.json"), JSON.stringify({ phase: "selftest", attempt, status, code, exitCode, startedAt: null, endedAt: new Date().toISOString(), lastLine }));
    const value = await run(shell, f, ["wait", "selftest"]);
    result(value, code, exitCode); expect(value.stdout.trim().endsWith(lastLine)).toBe(true);
  });
  it("returns running at the wait deadline and ignores a stale success while the current worker lives", async () => {
    const f = await fixture(); f.env.CAMPAIGN_BOARD_SELFTEST_SECONDS = "10";
    result(await run(shell, f, ["start", "selftest"]), "WORKER_STARTED", 0);
    await fs.writeFile(path.join(f.phases, "selftest.json"), JSON.stringify({ attempt: "b".repeat(32), status: "ok", code: "WORKER_SELFTEST", exitCode: 0 }));
    result(await run(shell, f, ["wait", "selftest"], { CAMPAIGN_BOARD_WAIT_MS: "100" }), "WORKER_RUNNING", 30);
  });
  it("preserves an existing terminal result during stale recovery", async () => {
    const f = await fixture(), attempt = await seed(f);
    const record = { phase: "selftest", attempt, status: "ok", code: "WORKER_SELFTEST", exitCode: 0, lastLine: `@@board step=selftest status=ok code=WORKER_SELFTEST attempt=${attempt}` };
    await fs.writeFile(path.join(f.phases, "selftest.json"), JSON.stringify(record));
    f.env.CAMPAIGN_BOARD_WORKER_DELAY_MS = "3000"; f.env.CAMPAIGN_BOARD_WORKER_MARKER_MS = "100";
    result(await run(shell, f, ["start", "selftest"]), "WORKER_RUNNING", 30);
    expect(await json(f)).toEqual(record);
    result(await run(shell, f, ["wait", "selftest"]), "WORKER_SELFTEST", 0);
  });
  it("records unexpected exceptions without exception text", async () => {
    const f = await fixture();
    await fs.appendFile(path.join(f.dir, "install/windows/lib/entry.ps1"), "\nfunction Invoke-NativeWslCommand { throw 'PRIVATE_EXCEPTION' }\n");
    result(await run(shell, f, ["start", "distro-version"]), "WORKER_STARTED", 0);
    result(await run(shell, f, ["wait", "distro-version"]), "WORKER_FAILED", 20);
    expect(await fs.readFile(path.join(f.phases, "distro-version.json"), "utf8")).not.toContain("PRIVATE_EXCEPTION");
    expect(await fs.readFile(path.join(f.dir, "worker.err"), "utf8")).toBe("");
  });
  for (const launch of ["process", "task"]) it.each(["NATIVE_UNAVAILABLE", "ADDTYPE_TEMP"])(`preserves %s from ${launch} launch without another fallback`, async code => {
    const f = await fixture();
    f.env.CAMPAIGN_BOARD_WORKER_MARKER_MS = "100";
    await fs.writeFile(f.env.CAMPAIGN_BOARD_WORKER_START_HOOK!, `param($EncodedCommand, $TaskName, $Operation)
if ($Operation) { return }
[IO.File]::AppendAllText($env:CAMPAIGN_BOARD_LAUNCH_RECORD, $(if ($TaskName) { 'task' } else { 'process' }) + [Environment]::NewLine)
${launch === "task" ? "if (!$TaskName) { return }" : ""}
throw '${code}'
`);
    result(await run(shell, f, ["start", "selftest"]), code, 20);
    expect(await launches(f)).toEqual(launch === "task" ? ["process", "task"] : ["process"]);
  });
  for (const phase of ["distro-install", "distro-version"]) it.each(["code", "throw"])(`preserves native unavailability in ${phase} (%s) through wait`, async mode => {
    const f = await fixture(), attempt = "a".repeat(32);
    const hook = path.join(f.dir, "native-failure.ps1");
    await fs.writeFile(hook, `function Invoke-NativeWslCommand {
    ${mode === "throw" ? "throw 'NATIVE_UNAVAILABLE'" : "@{ Code = 'NATIVE_UNAVAILABLE'; ExitCode = -1; TimedOut = $false; Stdout = ''; Stderr = '' }"}
}`);
    f.env.CAMPAIGN_BOARD_WORKER_BODY_HOOK = hook;
    await fs.writeFile(path.join(f.phases, phase + ".current"), attempt);
    expect(await command(shell, f, `& ${quote(f.worker)} ${phase} ${attempt}; exit $LASTEXITCODE`)).toMatchObject({ code: 20, stdout: "", stderr: "" });
    expect(await json(f, ".json", phase)).toMatchObject({ attempt, status: "fail", code: "NATIVE_UNAVAILABLE", exitCode: 20 });
    result(await run(shell, f, ["wait", phase]), "NATIVE_UNAVAILABLE", 20);
  });
  it.each([
    { code: "NATIVE_UNAVAILABLE", mode: "throw", expected: "NATIVE_UNAVAILABLE" },
    { code: "ADDTYPE_TEMP", mode: "throw", expected: "ADDTYPE_TEMP" },
    { code: "NATIVE_UNAVAILABLE", mode: "expired", expected: "NATIVE_UNAVAILABLE" },
    { code: "ADDTYPE_TEMP", mode: "expired", expected: "ADDTYPE_TEMP" },
    { code: "WORKER_FAILED", mode: "expired", expected: "STEP_TIMEOUT" },
  ])("preserves worker body $code ($mode) through wait", async ({ code, mode, expected }) => {
    const f = await fixture(), attempt = "a".repeat(32);
    const hook = path.join(f.dir, "body-failure.ps1");
    await fs.writeFile(hook, `function Invoke-PhaseLinuxStep {
    ${mode === "throw" ? `throw '${code}'` : `$phaseWorkerBudget.Deadline = 0; New-PhaseResult 'fail' '${code}'`}
}`);
    f.env.CAMPAIGN_BOARD_WORKER_BODY_HOOK = hook;
    await fs.writeFile(path.join(f.phases, "node.current"), attempt);
    expect(await command(shell, f, `& ${quote(f.worker)} node ${attempt}; exit $LASTEXITCODE`)).toMatchObject({ code: 20, stdout: "", stderr: "" });
    expect(await json(f, ".json", "node")).toMatchObject({ attempt, status: "fail", code: expected, exitCode: 20 });
    result(await run(shell, f, ["wait", "node"]), expected, 20);
  });
  it("does not execute launch or task hooks outside test mode", async () => {
    const f = await fixture();
    const body = `
. ${quote(path.join(f.dir, "install/windows/lib/native.ps1"))}
. ${quote(path.join(f.dir, "install/windows/lib/entry.ps1"))}
. ${quote(path.join(f.dir, "install/windows/lib/worker.ps1"))}
function Get-CimClass { throw 'real-path' }
function New-CimSession { throw 'real-path' }
function New-ScheduledTaskAction { throw 'real-path' }
try { Start-WorkerProcess 'unused' } catch {}
try { Start-WorkerTask 'distro-install' '${"a".repeat(32)}' 'CampaignBoard-distro-install-${"a".repeat(32)}' } catch {}
exit 0
`;
    const probe = await command(shell, f, body, { CAMPAIGN_BOARD_TEST: "0" });
    expect(probe.code).toBe(0);
    await expect(fs.access(f.env.CAMPAIGN_BOARD_LAUNCH_RECORD!)).rejects.toThrow();
    // Positive control: both hooks must be reachable with the same valid probe.
    const control = await command(shell, f, body, { CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_LAUNCH_FAIL: "1", CAMPAIGN_BOARD_TASK_FAIL: "1" });
    expect(control).toMatchObject({ code: 0, stderr: "" });
    expect(await launches(f)).toEqual(["process", "task"]);
  });
  it("cleans only owned inactive records and preserves live attempts and unrelated files", async () => {
    const f = await fixture(); f.env.CAMPAIGN_BOARD_SELFTEST_SECONDS = "15";
    result(await run(shell, f, ["start", "selftest"]), "WORKER_STARTED", 0);
    for (const name of ["distro-install.current", "distro-install.json", "distro-install.started.json", "unrelated.json", "enable-wsl.json", "distro-install.notes", "distro-version.current", "distro-version.json"]) {
      await fs.writeFile(path.join(f.phases, name), name.endsWith(".current") ? "b".repeat(32) : JSON.stringify({ attempt: "b".repeat(32), pid: 2147483647, created: "1" }));
    }
    await fs.writeFile(path.join(f.phases, "distro-install.lock"), JSON.stringify({ attempt: "b".repeat(32), pid: 2147483647, created: "1" }));
    result(await run(shell, f, ["worker-clean"]), "WORKER_CLEAN", 0);
    const names = await fs.readdir(f.phases);
    for (const name of ["selftest.lock", "selftest.current", "selftest.started.json", "unrelated.json", "enable-wsl.json", "distro-install.notes"]) expect(names).toContain(name);
    for (const suffix of [".lock", ".current", ".json", ".started.json"]) expect(names).not.toContain("distro-install" + suffix);
    expect(names).not.toContain("distro-version.current"); expect(names).not.toContain("distro-version.json");
  });
  it("preserves an inactive lock naming a live process and cleans a reused PID", async () => {
    const f = await fixture();
    const identity = await command(shell, f, `. ${quote(path.join(f.dir, "install/windows/lib/worker.ps1"))}; Get-WorkerIdentity ${process.pid} | ConvertTo-Json -Compress`);
    expect(identity.code).toBe(0);
    const owner = JSON.parse(identity.stdout);
    await seed(f, owner);
    result(await run(shell, f, ["worker-clean"]), "WORKER_CLEAN", 0);
    expect(await current(f)).toBe("a".repeat(32));
    await seed(f, { ...owner, created: "1" });
    result(await run(shell, f, ["worker-clean"]), "WORKER_CLEAN", 0);
    await expect(fs.access(path.join(f.phases, "selftest.lock"))).rejects.toThrow();
  });

  const libraries = (f: Fixture) => ["native", "entry", "worker"].map(name => `. ${quote(path.join(f.dir, `install/windows/lib/${name}.ps1`))}`).join("\n");
  it.each([
    { exitCode: 20 }, { exitCode: null }, { status: "unexpected" }, { code: "bad-code" },
    { code: "UNKNOWN_CODE" }, { attempt: "invalid" }, { phase: "distro-install" }, { lastLine: null },
    { lastLine: "@@board step=selftest status=ok code=WORKER_SELFTEST\n@@board step=selftest status=ok code=WORKER_SELFTEST" },
    { lastLine: `@@board step=selftest status=ok code=WORKER_SELFTEST attempt=${"b".repeat(32)}` },
    { lastLine: "@@board step=distro-install status=ok code=WORKER_SELFTEST" },
    { lastLine: "@@board step=selftest status=fail code=WORKER_SELFTEST" },
  ])("rejects inconsistent terminal fields %j", async invalid => {
    const f = await fixture(), attempt = await seed(f);
    await fs.writeFile(path.join(f.phases, "selftest.json"), JSON.stringify({ phase: "selftest", attempt, status: "ok", code: "WORKER_SELFTEST", exitCode: 0,
      lastLine: `@@board step=selftest status=ok code=WORKER_SELFTEST attempt=${attempt}`, ...invalid }));
    const value = await run(shell, f, ["wait", "selftest"]);
    result(value, "STEP_NO_RESULT", 20);
    expect(value.stdout).toContain((messages as Record<string, string>).STEP_NO_RESULT);
  });
  it.each(["", "\0".repeat(128), "{}"])("recovers a readable corrupt status after a dead worker (%j)", async bytes => {
    const f = await fixture(), attempt = await seed(f);
    await fs.writeFile(path.join(f.phases, "selftest.json"), bytes);
    result(await run(shell, f, ["wait", "selftest"]), "STEP_NO_RESULT", 20);
    expect(await json(f)).toMatchObject({ attempt, status: "fail", code: "STEP_NO_RESULT" });
    result(await run(shell, f, ["start", "selftest"]), "WORKER_STARTED", 0);
    expect(await current(f)).not.toBe(attempt);
    result(await run(shell, f, ["wait", "selftest"]), "WORKER_SELFTEST", 0);
  });
  it.each(["", "\0".repeat(128)])("recovers a corrupt current after a dead worker (%j)", async bytes => {
    const f = await fixture(); await seed(f);
    await fs.writeFile(path.join(f.phases, "selftest.current"), bytes);
    result(await run(shell, f, ["wait", "selftest"]), "STEP_NO_RESULT", 20);
    result(await run(shell, f, ["start", "selftest"]), "WORKER_STARTED", 0);
    result(await run(shell, f, ["wait", "selftest"]), "WORKER_SELFTEST", 0);
  });
  it.each([{ pid: "invalid", created: "1" }, { pid: -1, created: "1" }, { pid: 1.5, created: "1" },
    ...["invalid", "", "0", "-1", "3155378976000000000", true, false, [], ["UNKNOWN"], {}, { nested: [1, 2] }, [1, 2]].map(created => ({ pid: 123, created }))])("treats invalid persisted identity as stale (%j)", async owner => {
    const f = await fixture(); await seed(f, owner);
    const value = await command(shell, f, `${libraries(f)}
function Get-WorkerIdentity { throw 'must validate before querying' }
Wait-BoardWorker ${quote(f.phases)} selftest | ConvertTo-Json -Compress
`);
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout)).toMatchObject({ code: "WORKER_LOST", exitCode: 20 });
  });
  it("keeps an unknown identity returned by process creation from launching a task", async () => {
    const f = await fixture();
    const value = await command(shell, f, `${libraries(f)}
function Start-WorkerProcess { @{ pid = $PID; created = $null } }
function Wait-WorkerMarker { return $false }
$script:taskStarted = $false
function Start-WorkerTask { $script:taskStarted = $true }
$start = Start-BoardWorker ${quote(f.phases)} selftest
@{ code = $start.code; taskStarted = $script:taskStarted } | ConvertTo-Json -Compress
`);
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout)).toEqual({ code: "WORKER_RUNNING", taskStarted: false });
    expect(await json(f, ".lock")).toMatchObject({ created: "UNKNOWN" });
  });
  it.each([{ nested: [1, 2] }, [1, 2]].map(created => ({ created })))("commits an unknown wait for unchanged structured owner fields (%j)", async ({ created }) => {
    const f = await fixture(), attempt = await seed(f, { pid: 123, created });
    const value = await command(shell, f, `${libraries(f)}
function Test-WorkerIdentity { return $null }
Wait-BoardWorker ${quote(f.phases)} selftest | ConvertTo-Json -Compress
`, { CAMPAIGN_BOARD_WAIT_MS: "1500" });
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout)).toMatchObject({ code: "WORKER_RUNNING", exitCode: 30 });
    expect(await json(f, ".unknown.json")).toMatchObject({ attempt, count: 1 });
  });
  it.each(["pid", "created", "attempt"])("detects a changed scalar %s during the identity query", async field => {
    const f = await fixture();
    const before = { pid: 123, created: "1", attempt: "a".repeat(32) };
    const after = { ...before, [field]: field === "pid" ? 456 : field === "created" ? "2" : "b".repeat(32) };
    await seed(f, before);
    const value = await command(shell, f, `${libraries(f)}
$script:replacement = ${quote(JSON.stringify(after))}
$script:previous = ${quote(JSON.stringify(before))}
function Test-WorkerIdentity {
    param($Owner, $OperationTimeoutSec, $OwnerPath)
    [IO.File]::WriteAllText($OwnerPath, $script:replacement)
    $next = $script:previous; $script:previous = $script:replacement; $script:replacement = $next
    return $false
}
Wait-BoardWorker ${quote(f.phases)} selftest | ConvertTo-Json -Compress
`, { CAMPAIGN_BOARD_WAIT_MS: "1500" });
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout)).toMatchObject({ code: "WORKER_RUNNING", exitCode: 30 });
    await expect(fs.access(path.join(f.phases, "selftest.json"))).rejects.toThrow();
  });
  it.each(["pid", "created", "attempt"])("detects changed %s nested beyond JSON serialization depth without warnings", async field => {
    const f = await fixture();
    const nested = (leaf: string) => Array.from({ length: 25 }).reduce<unknown>(value => [value], [leaf]);
    const before = { pid: 123, created: "1", attempt: "a".repeat(32), [field]: nested("before") };
    const after = { ...before, [field]: nested("after") };
    await seed(f, before);
    const value = await command(shell, f, `${libraries(f)}
$script:replacement = ${quote(JSON.stringify(after))}
$script:previous = ${quote(JSON.stringify(before))}
function Test-WorkerIdentity {
    param($Owner, $OperationTimeoutSec, $OwnerPath)
    [IO.File]::WriteAllText($OwnerPath, $script:replacement)
    $next = $script:previous; $script:previous = $script:replacement; $script:replacement = $next
    return $false
}
Wait-BoardWorker ${quote(f.phases)} selftest | ConvertTo-Json -Compress
`, { CAMPAIGN_BOARD_WAIT_MS: "1500" });
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout)).toMatchObject({ code: "WORKER_RUNNING", exitCode: 30 });
    await expect(fs.access(path.join(f.phases, "selftest.json"))).rejects.toThrow();
  });
  it.skipIf(process.platform !== "linux").each(["FileNotFoundException", "DirectoryNotFoundException"])("treats a vanished proc stat (%s) as gone", async exception => {
    const f = await fixture();
    const library = path.join(f.dir, "install/windows/lib/worker.ps1");
    const source = await fs.readFile(library, "utf8");
    expect(source).toContain('$stat = [IO.File]::ReadAllText("/proc/$ProcessId/stat")');
    await fs.writeFile(library, source.replace('$stat = [IO.File]::ReadAllText("/proc/$ProcessId/stat")', `throw [IO.${exception}]::new('process exited')`));
    const value = await command(shell, f, `${libraries(f)}
@{ gone = ($null -eq (Get-WorkerIdentity ${process.pid})) } | ConvertTo-Json -Compress
`);
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout)).toEqual({ gone: true });
  });
  it.skipIf(process.platform !== "linux").each([false, true])("caches CLK_TCK and preserves LASTEXITCODE (getconf fails: %s)", async fails => {
    const f = await fixture();
    const library = path.join(f.dir, "install/windows/lib/worker.ps1");
    const source = await fs.readFile(library, "utf8");
    expect(source).toContain('& /usr/bin/getconf CLK_TCK');
    await fs.writeFile(library, source.replace('& /usr/bin/getconf CLK_TCK', 'Get-FixtureClockTicks'));
    const value = await command(shell, f, `${libraries(f)}
$script:calls = 0
function Get-FixtureClockTicks { $script:calls++; $global:LASTEXITCODE = ${fails ? 1 : 0}; ${fails ? "throw 'getconf unavailable'" : "return 100"} }
$global:LASTEXITCODE = 37
$first = Get-WorkerIdentity ${process.pid}
$second = Get-WorkerIdentity ${process.pid}
@{ calls = $script:calls; exitCode = $global:LASTEXITCODE; first = $first; second = $second } | ConvertTo-Json -Compress
exit 0
`);
    expect(value).toMatchObject({ code: 0, stderr: "" });
    const actual = JSON.parse(value.stdout);
    expect(actual).toMatchObject({ calls: 1, exitCode: 37 });
    expect(actual.first.created).toMatch(/^[0-9]+$/);
    expect(actual.second).toEqual(actual.first);
  });
  it.skipIf(process.platform !== "linux")("reads the same Linux creation time in independent processes on the UTC timeline", async () => {
    const f = await fixture();
    const read = () => command(shell, f, `${libraries(f)}
Get-WorkerIdentity ${process.pid} | ConvertTo-Json -Compress
`);
    const first = await read(), second = await read();
    expect(first).toMatchObject({ code: 0, stderr: "" });
    expect(second).toMatchObject({ code: 0, stderr: "" });
    const identity = JSON.parse(first.stdout);
    expect(JSON.parse(second.stdout)).toEqual(identity);
    const startedMs = Number((BigInt(identity.created) - BigInt("621355968000000000")) / BigInt(10000));
    expect(Math.abs(startedMs - (Date.now() - process.uptime() * 1000))).toBeLessThan(2000);
    const verified = await command(shell, f, `${libraries(f)}
Test-WorkerIdentity (${quote(JSON.stringify(identity))} | ConvertFrom-Json) | ConvertTo-Json -Compress
`);
    expect(verified).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(verified.stdout)).toBe(true);
  });
  it.each([null, "absent", "UNKNOWN"])("keeps persisted unknown creation time across later start and wait (%j)", async created => {
    const f = await fixture(), attempt = await seed(f, { pid: process.pid, ...(created === "absent" ? {} : { created }) });
    result(await run(shell, f, ["start", "selftest"]), "WORKER_RUNNING", 30);
    result(await run(shell, f, ["wait", "selftest"], { CAMPAIGN_BOARD_WAIT_MS: "300" }), "WORKER_RUNNING", 30);
    expect(await current(f)).toBe(attempt);
    await expect(fs.access(f.env.CAMPAIGN_BOARD_LAUNCH_RECORD!)).rejects.toThrow();
    await expect(fs.access(path.join(f.phases, "selftest.json"))).rejects.toThrow();
  });
  it.each([null, "absent", "UNKNOWN"])("recovers a dead owner with missing creation time (%j)", async created => {
    const f = await fixture();
    await seed(f, { pid: 2147483647, ...(created === "absent" ? {} : { created }) });
    result(await run(shell, f, ["wait", "selftest"]), "WORKER_LOST", 20);
    result(await run(shell, f, ["start", "selftest"]), "WORKER_STARTED", 0);
    result(await run(shell, f, ["wait", "selftest"]), "WORKER_SELFTEST", 0);
    result(await run(shell, f, ["worker-clean"]), "WORKER_CLEAN", 0);
    expect(await fs.readdir(f.phases)).toEqual(['admission.lock']); // Never unlink the shared admission inode.
  });
  it.each([null, "UNKNOWN"])("detects PID reuse after an owner file with %j creation time", async created => {
    const f = await fixture(); await seed(f, { pid: process.pid, created });
    const lockPath = path.join(f.phases, "selftest.lock");
    const timestamp = await command(shell, f, `${libraries(f)}
$identity = Get-WorkerIdentity ${process.pid}
[IO.File]::SetLastWriteTimeUtc(${quote(lockPath)}, [DateTime]::new([long]$identity.created, [DateTimeKind]::Utc).AddSeconds(-5))
`);
    expect(timestamp).toMatchObject({ code: 0, stderr: "" });
    result(await run(shell, f, ["wait", "selftest"]), "WORKER_LOST", 20);
    result(await run(shell, f, ["worker-clean"]), "WORKER_CLEAN", 0);
    expect(await fs.readdir(f.phases)).toEqual([]);
  });
  for (const state of ["missing", "1601"]) it.skipIf(process.platform !== "win32" && state === "1601")(`keeps identity unknown when the owner timestamp is ${state}`, async () => {
    const f = await fixture();
    const ownerPath = path.join(f.phases, "timestamp.lock");
    const value = await command(shell, f, `${libraries(f)}
$ownerPath = ${quote(ownerPath)}
${state === "1601" ? "[IO.File]::WriteAllText($ownerPath, '{}')\n[IO.File]::SetLastWriteTimeUtc($ownerPath, [DateTime]::new(1601, 1, 2, 0, 0, 0, [DateTimeKind]::Utc))" : ""}
if ([IO.File]::GetLastWriteTimeUtc($ownerPath).Year -ne 1601) { throw 'invalid timestamp fixture' }
function Get-WorkerIdentity { @{ pid = 123; created = '639000000000000000' } }
$actual = Test-WorkerIdentity @{ pid = 123; created = 'UNKNOWN' } -OwnerPath $ownerPath
@{ unknown = ($null -eq $actual) } | ConvertTo-Json -Compress
`);
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout)).toEqual({ unknown: true });
  });
  it("keeps an unqueryable process with unknown saved creation time", async () => {
    const f = await fixture(); await seed(f, { pid: 123, created: "UNKNOWN" });
    const value = await command(shell, f, `${libraries(f)}
function Get-WorkerIdentity { param($ProcessId) @{ pid = $ProcessId; created = 'UNKNOWN' } }
@((Start-BoardWorker ${quote(f.phases)} selftest), (Wait-BoardWorker ${quote(f.phases)} selftest)) | ConvertTo-Json -Compress
`, { CAMPAIGN_BOARD_WAIT_MS: "400" });
    expect(value).toMatchObject({ code: 0, stderr: "" });
    for (const record of JSON.parse(value.stdout)) expect(record).toMatchObject({ code: "WORKER_RUNNING", exitCode: 30 });
    await expect(fs.access(f.env.CAMPAIGN_BOARD_LAUNCH_RECORD!)).rejects.toThrow();
  });
  it.each(["null", "absent"])("preserves a delayed worker with %s creation time across later start and wait", async created => {
    const f = await fixture();
    const hook = f.env.CAMPAIGN_BOARD_WORKER_START_HOOK!;
    await fs.writeFile(hook, (await fs.readFile(hook, "utf8")).replace("$identity = Get-WorkerIdentity $process.Id", `$identity = @{ pid = $process.Id${created === "null" ? "; created = $null" : ""} }`));
    // Hold the actual child before it takes the phase lock until both callers finish.
    await fs.writeFile(f.worker, (await fs.readFile(f.worker, "utf8")).replace("$clock = [Diagnostics.Stopwatch]::StartNew()",
      "while (![IO.File]::Exists((Join-Path $env:CAMPAIGN_BOARD_FIXTURE 'release-worker'))) { Start-Sleep -Milliseconds 50 }\n    $clock = [Diagnostics.Stopwatch]::StartNew()"));
    f.env.CAMPAIGN_BOARD_WORKER_MARKER_MS = "100";
    f.env.CAMPAIGN_BOARD_WAIT_MS = "300";
    let attempt = "";
    try {
      result(await run(shell, f, ["start", "selftest"]), "WORKER_RUNNING", 30);
      attempt = await current(f);
      expect(await json(f, ".lock")).toMatchObject({ attempt, created: "UNKNOWN" });
      // Put the file one second before process birth, clearly inside the reuse margin.
      const timestamp = await command(shell, f, `${libraries(f)}
$ownerPath = ${quote(path.join(f.phases, "selftest.lock"))}
$owner = [IO.File]::ReadAllText($ownerPath) | ConvertFrom-Json
$identity = Get-WorkerIdentity $owner.pid
[IO.File]::SetLastWriteTimeUtc($ownerPath, [DateTime]::new([long]$identity.created, [DateTimeKind]::Utc).AddSeconds(-1))
`);
      expect(timestamp).toMatchObject({ code: 0, stderr: "" });
      result(await run(shell, f, ["start", "selftest"]), "WORKER_RUNNING", 30);
      result(await run(shell, f, ["wait", "selftest"]), "WORKER_RUNNING", 30);
      expect(await current(f)).toBe(attempt);
      expect(await launches(f)).toEqual(["process"]);
      await expect(fs.access(path.join(f.phases, "selftest.json"))).rejects.toThrow();
    } finally {
      await fs.writeFile(path.join(f.dir, "release-worker"), "");
      await expect.poll(async () => (await json(f).catch(() => null))?.code, { timeout: 15000 }).toBe("WORKER_SELFTEST");
    }
    expect(await json(f)).toMatchObject({ attempt, status: "ok" });
  });
  it.each(["", "\0", "{}"])("stops a worker on corrupt status without changing any phase files (%j)", async bytes => {
    const f = await fixture(), attempt = await seed(f);
    await fs.writeFile(path.join(f.phases, "selftest.json"), bytes);
    const files = await fs.readdir(f.phases);
    const before = await Promise.all(files.map(file => fs.readFile(path.join(f.phases, file))));
    const value = await command(shell, f, `& ${quote(f.worker)} selftest '${attempt}'; exit $LASTEXITCODE`);
    expect(value).toMatchObject({ code: 30, stdout: "", stderr: "" });
    expect(await fs.readdir(f.phases)).toEqual(files);
    expect(await Promise.all(files.map(file => fs.readFile(path.join(f.phases, file))))).toEqual(before);
    result(await run(shell, f, ["start", "selftest"]), "WORKER_STARTED", 0);
    result(await run(shell, f, ["wait", "selftest"]), "WORKER_SELFTEST", 0);
  });
  it.each(["absent", "corrupt"])("normalizes corrupt status in foreground when current is %s", async state => {
    const f = await fixture(); await seed(f);
    if (state === "absent") await fs.unlink(path.join(f.phases, "selftest.current"));
    else await fs.writeFile(path.join(f.phases, "selftest.current"), "\0");
    await fs.writeFile(path.join(f.phases, "selftest.json"), "\0");
    result(await run(shell, f, ["start", "selftest"]), "WORKER_STARTED", 0);
    result(await run(shell, f, ["wait", "selftest"]), "WORKER_SELFTEST", 0);
  });
  it("allows one microsecond creation-time rounding, but detects a reused PID", async () => {
    const f = await fixture();
    const value = await command(shell, f, `${libraries(f)}
function Get-WorkerIdentity { @{ pid = 123; created = '639000000000000010' } }
@(Test-WorkerIdentity @{ pid = 123; created = '639000000000000000' }; Test-WorkerIdentity @{ pid = 123; created = '638999999999999999' }) | ConvertTo-Json -Compress
`);
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout)).toEqual([true, false]);
  });
  it("accepts a numeric creation time without treating it as the unknown marker", async () => {
    const f = await fixture();
    const value = await command(shell, f, `${libraries(f)}
function Get-WorkerIdentity { @{ pid = 123; created = 1000 } }
Test-WorkerIdentity @{ pid = 123; created = 1000 } | ConvertTo-Json -Compress
`);
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout)).toBe(true);
  });
  it("gives distinct exact owner keys and compares attempts ordinally", async () => {
    const f = await fixture();
    const value = await command(shell, f, `${libraries(f)}
$values = @($null, '', 'null', '1', [int]1, [long]1, [decimal]::Parse('1.0', [Globalization.CultureInfo]::InvariantCulture), [decimal]::Parse('1.00', [Globalization.CultureInfo]::InvariantCulture), $true, [double]1.0, [double]1.0000000000000002, [float]1.0, [float]1.0000001)
$keys = @($values | ForEach-Object { Get-WorkerValueKey $_ })
$token = 'a' * 32
$nul = $token + [char]0
$owner = '{"attempt":[1,2]}' | ConvertFrom-Json
@{
  distinct = @($keys | Sort-Object -Unique -CaseSensitive).Count
  total = $keys.Count
  nulEqual = [string]::Equals((Get-WorkerValueKey $nul), (Get-WorkerValueKey $token), [StringComparison]::Ordinal)
  date = $null -eq (Get-WorkerValueKey ([DateTime]::UtcNow))
  raw = (Get-WorkerOwnerFieldJson $owner 'attempt' 'RAW')
} | ConvertTo-Json -Compress
exit 0
`);
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout)).toEqual({ distinct: 13, total: 13, nulEqual: false, date: true, raw: "raw:RAW" });
  });
  it("returns stuck after three complete unknown waits and resets for a new attempt or known identity", async () => {
    const f = await fixture(), attempt = await seed(f);
    const value = await command(shell, f, `${libraries(f)}
function Get-WorkerIdentity { param($ProcessId) @{ pid = $ProcessId; created = $null } }
$results = @(1..3 | ForEach-Object { Wait-BoardWorker ${quote(f.phases)} selftest })
function Get-WorkerIdentity { param($ProcessId) @{ pid = $ProcessId; created = '1' } }
$results += Wait-BoardWorker ${quote(f.phases)} selftest
function Get-WorkerIdentity { param($ProcessId) @{ pid = $ProcessId; created = $null } }
$results += Wait-BoardWorker ${quote(f.phases)} selftest
[IO.File]::WriteAllText(${quote(path.join(f.phases, "selftest.current"))}, '${"b".repeat(32)}')
$results += Wait-BoardWorker ${quote(f.phases)} selftest
$results | ConvertTo-Json -Compress
`, { CAMPAIGN_BOARD_WAIT_MS: "1500" });
    expect(value).toMatchObject({ code: 0, stderr: "" });
    const records = JSON.parse(value.stdout);
    expect(records.map((r: { code: string }) => r.code)).toEqual(["WORKER_RUNNING", "WORKER_RUNNING", "WORKER_STUCK", "WORKER_RUNNING", "WORKER_RUNNING", "WORKER_RUNNING"]);
    expect(records[2]).toMatchObject({ status: "need-user", exitCode: 10, attempt });
    expect((messages as Record<string, string>).WORKER_STUCK).toBe((messages as Record<string, string>)["worker.stuck"]);
    await expect(fs.access(path.join(f.phases, "selftest.json"))).rejects.toThrow();
    await expect(fs.access(f.env.CAMPAIGN_BOARD_LAUNCH_RECORD!)).rejects.toThrow();
  });
  it.each(["Read-WorkerRecord", "Open-EntryLock"])("counts unknown waits when the deadline cuts off %s before the next identity query", async reader => {
    const f = await fixture(), attempt = await seed(f);
    const value = await command(shell, f, `${libraries(f)}
$script:queries = 0
$script:cuts = 0
function Get-WorkerIdentity {
    param($ProcessId)
    $script:queries++
    @{ pid = $ProcessId; created = $null }
}
$originalReader = (Get-Item Function:${reader}).ScriptBlock
function ${reader} {
    ${reader === "Read-WorkerRecord"
      ? "param($Base, $Clock, $DeadlineMs, [ref]$ReadState, [switch]$ReservationHeld)"
      : "param($Phases, $Name, $TimeoutMs, $Clock, $DeadlineMs)"}
    if ($DeadlineMs -eq 1500 -and $script:queries -gt 0) {
        $script:cuts++
        Start-Sleep -Milliseconds ([Math]::Max(1, $DeadlineMs - $Clock.ElapsedMilliseconds + 5))
        ${reader === "Open-EntryLock" ? "throw [IO.IOException]::new('ENTRY_LOCK_TIMEOUT')" : ""}
    }
    & $originalReader @PSBoundParameters
}
$results = @(1..3 | ForEach-Object {
    $script:queries = 0
    $waited = Wait-BoardWorker ${quote(f.phases)} selftest
    $counter = Read-EntryJson ${quote(path.join(f.phases, "selftest.unknown.json"))}
    @{ code = $waited.code; count = $counter.count; queries = $script:queries }
})
@{ results = $results; cuts = $script:cuts } | ConvertTo-Json -Compress
`, { CAMPAIGN_BOARD_WAIT_MS: "1500" });
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout)).toEqual({
      results: [
        { code: "WORKER_RUNNING", count: 1, queries: 1 },
        { code: "WORKER_RUNNING", count: 2, queries: 1 },
        { code: "WORKER_STUCK", count: 3, queries: 1 },
      ],
      cuts: 3,
    });
    expect(await json(f, ".unknown.json")).toMatchObject({ attempt, count: 3 });
    await expect(fs.access(path.join(f.phases, "selftest.json"))).rejects.toThrow();
  });
  it("resets the unknown sequence when a pass has an unavailable read before the deadline", async () => {
    const f = await fixture(), attempt = await seed(f);
    await fs.writeFile(path.join(f.phases, "selftest.unknown.json"), JSON.stringify({ attempt, count: 2, token: "old" }));
    const value = await command(shell, f, `${libraries(f)}
$script:queries = 0
$script:unavailable = 0
function Get-WorkerIdentity {
    param($ProcessId)
    $script:queries++
    @{ pid = $ProcessId; created = $null }
}
$originalReader = (Get-Item Function:Read-WorkerRecord).ScriptBlock
function Read-WorkerRecord {
    param($Base, $Clock, $DeadlineMs, [ref]$ReadState, [switch]$ReservationHeld)
    if ($DeadlineMs -eq 1500 -and $script:queries -eq 1 -and !$script:unavailable) {
        if ($Clock.ElapsedMilliseconds -ge $DeadlineMs) { throw 'Unavailable read must precede deadline' }
        $script:unavailable++
        $ReadState.Value = 'UNAVAILABLE'
        return $null
    }
    & $originalReader @PSBoundParameters
}
$first = Wait-BoardWorker ${quote(f.phases)} selftest
$firstCount = (Read-EntryJson ${quote(path.join(f.phases, "selftest.unknown.json"))}).count
$firstQueries = $script:queries
Set-Item Function:Read-WorkerRecord $originalReader
$second = Wait-BoardWorker ${quote(f.phases)} selftest
@{ codes = @($first.code, $second.code); firstCount = $firstCount; firstQueries = $firstQueries; unavailable = $script:unavailable } | ConvertTo-Json -Compress
`, { CAMPAIGN_BOARD_WAIT_MS: "1500" });
    expect(value).toMatchObject({ code: 0, stderr: "" });
    const records = JSON.parse(value.stdout);
    expect(records).toMatchObject({ codes: ["WORKER_RUNNING", "WORKER_RUNNING"], firstCount: 0, unavailable: 1 });
    expect(records.firstQueries).toBeGreaterThan(1);
    expect(await json(f, ".unknown.json")).toMatchObject({ attempt, count: 1 });
  });
  it.each(["Read-WorkerRecord", "Get-WorkerCurrent"])("resets consecutive unknown waits before unavailable %s reads", async reader => {
    const f = await fixture(), attempt = await seed(f);
    const value = await command(shell, f, `${libraries(f)}
function Get-WorkerIdentity { param($ProcessId) @{ pid = $ProcessId; created = $null } }
$results = @(1..2 | ForEach-Object { Wait-BoardWorker ${quote(f.phases)} selftest })
$originalReader = (Get-Item Function:${reader}).ScriptBlock
function ${reader} {
    param($Base, $Clock, $DeadlineMs, [ref]$ReadState, [switch]$ReservationHeld)
    $ReadState.Value = 'UNAVAILABLE'
    return $null
}
$results += Wait-BoardWorker ${quote(f.phases)} selftest
Set-Item Function:${reader} $originalReader
$results += Wait-BoardWorker ${quote(f.phases)} selftest
$results | ConvertTo-Json -Compress
`, { CAMPAIGN_BOARD_WAIT_MS: "1500" });
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout).map((record: { code: string }) => record.code)).toEqual(Array(4).fill("WORKER_RUNNING"));
    expect(await json(f, ".unknown.json")).toMatchObject({ attempt, count: 1 });
    await expect(fs.access(path.join(f.phases, "selftest.json"))).rejects.toThrow();
  });
  it("resets a stuck counter even when its own read is unavailable", async () => {
    const f = await fixture(), attempt = await seed(f);
    const value = await command(shell, f, `${libraries(f)}
function Get-WorkerIdentity { param($ProcessId) @{ pid = $ProcessId; created = $null } }
$results = @(1..2 | ForEach-Object { Wait-BoardWorker ${quote(f.phases)} selftest })
$originalReader = (Get-Item Function:Read-EntryJson).ScriptBlock
function Read-EntryJson {
    param($Path, $Clock, $DeadlineMs, [ref]$ReadState, [switch]$ReservationHeld, $Stream)
    if ($Path -like '*.unknown.json') { if ($ReadState) { $ReadState.Value = 'UNAVAILABLE' }; return $null }
    & $originalReader @PSBoundParameters
}
$results += Wait-BoardWorker ${quote(f.phases)} selftest
Set-Item Function:Read-EntryJson $originalReader
$results += Wait-BoardWorker ${quote(f.phases)} selftest
$results | ConvertTo-Json -Compress
`, { CAMPAIGN_BOARD_WAIT_MS: "1500" });
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout).map((record: { code: string }) => record.code)).toEqual(Array(4).fill("WORKER_RUNNING"));
    expect(await json(f, ".unknown.json")).toMatchObject({ attempt, count: 1 });
  });
  it.skipIf(process.platform !== "win32")("returns running when corrupt status cannot be deleted", async () => {
    const f = await fixture(); await seed(f);
    await fs.writeFile(path.join(f.phases, "selftest.current"), "\0");
    await fs.writeFile(path.join(f.phases, "selftest.json"), "\0");
    const value = await command(shell, f, `${libraries(f)}
$held = [IO.File]::Open(${quote(path.join(f.phases, "selftest.json"))}, 'Open', 'Read', 'ReadWrite')
try { Start-BoardWorker ${quote(f.phases)} selftest | ConvertTo-Json -Compress } finally { $held.Dispose() }
`);
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout)).toMatchObject({ code: "WORKER_RUNNING", exitCode: 30 });
    expect(await current(f)).toBe("\0");
    await expect(fs.access(f.env.CAMPAIGN_BOARD_LAUNCH_RECORD!)).rejects.toThrow();
  });
  it.skipIf(process.platform !== "win32")("skips account translation in wait and bounds slow translation in cleanup", async () => {
    const f = await fixture(); await seed(f);
    const hook = path.join(f.dir, "translate.ps1");
    await fs.writeFile(hook, `param($UserId)\n[IO.File]::AppendAllText('${path.join(f.dir, "translated.txt").replaceAll("'", "''")}', 'called')\nStart-Sleep -Seconds 15\n`);
    const value = await command(shell, f, `${libraries(f)}
$env:CAMPAIGN_BOARD_WORKER_TASK_HOOK = ''
function New-CimSession { param($OperationTimeoutSec) [IO.MemoryStream]::new() }
function Get-ScheduledTask { param($TaskName, $TaskPath, $CimSession) @{ TaskName = 'CampaignBoard-selftest-${"a".repeat(32)}'; State = 'Ready'; Principal = @{ UserId = 'DOMAIN\\buyer' } } }
$script:removed = $false
function Unregister-ScheduledTask { $script:removed = $true }
$clock = [Diagnostics.Stopwatch]::StartNew()
$wait = Wait-BoardWorker ${quote(f.phases)} selftest
$waitMs = $clock.ElapsedMilliseconds
if ([IO.File]::Exists(${quote(path.join(f.dir, "translated.txt"))})) { throw 'wait resolved an account' }
$clock.Restart()
Remove-WorkerTask
@{ removed = $script:removed; waitCode = $wait.code; waitMs = $waitMs; cleanupMs = $clock.ElapsedMilliseconds } | ConvertTo-Json -Compress
`, { CAMPAIGN_BOARD_WORKER_TRANSLATE_HOOK: hook });
    expect(value).toMatchObject({ code: 0, stderr: "" });
    const timing = JSON.parse(value.stdout);
    expect(timing.waitCode).toBe("WORKER_LOST");
    expect(timing.removed).toBe(false);
    expect(timing.waitMs).toBeLessThan(2000);
    expect(timing.cleanupMs).toBeGreaterThanOrEqual(4900);
    expect(timing.cleanupMs).toBeLessThan(7500);
    expect(await fs.readFile(path.join(f.dir, "translated.txt"), "utf8")).toBe("called");
  });
  it.skipIf(process.platform !== "win32").each([false, true])("wrapper accepts only its registered account name without translation (foreign=%s)", async foreign => {
    const f = await fixture();
    const taskName = `CampaignBoard-selftest-${"a".repeat(32)}`;
    await fs.writeFile(f.worker, "throw 'worker stub reached after decoding'\n");
    const hook = path.join(f.dir, "translate.ps1");
    const translated = path.join(f.dir, "translated.txt");
    await fs.writeFile(hook, `param($UserId)\n[IO.File]::WriteAllText(${quote(translated)}, $UserId)\nthrow 'SID translation unavailable'\n`);
    const value = await command(shell, f, `${libraries(f)}
function New-CimSession { param($OperationTimeoutSec) [IO.MemoryStream]::new() }
function Get-ScheduledTask { param($TaskName, $TaskPath, $CimSession) @{ Principal = @{ UserId = '${foreign ? "AzureAD\\someone-else" : "AZUREAD\\BUYER"}' } } }
function Unregister-ScheduledTask { param($TaskName, $TaskPath, $CimSession, $Confirm) [IO.File]::WriteAllText(${quote(path.join(f.dir, "wrapper-clean.txt"))}, $TaskName) }
$encoded = Get-WorkerEncodedCommand selftest '${"a".repeat(32)}' '${taskName}' -RegisteredUser 'AzureAD\\buyer'
$body = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($encoded))
try { & ([scriptblock]::Create($body)); throw 'worker stub did not run' }
catch { if ($_.Exception.Message -ne 'worker stub reached after decoding') { throw } }
exit 0
`, { CAMPAIGN_BOARD_WORKER_TRANSLATE_HOOK: hook });
    expect(value).toMatchObject({ code: 0, stderr: "" });
    if (foreign) expect(await fs.readFile(translated, "utf8")).toBe("AzureAD\\someone-else");
    else await expect(fs.access(translated)).rejects.toThrow();
    if (foreign) await expect(fs.access(path.join(f.dir, "wrapper-clean.txt"))).rejects.toThrow();
    else expect(await fs.readFile(path.join(f.dir, "wrapper-clean.txt"), "utf8")).toBe(taskName);
  });
  it("does not count a partial unknown wait or stale counter as a complete unknown deadline", async () => {
    const f = await fixture(), attempt = await seed(f);
    await fs.writeFile(path.join(f.phases, "selftest.unknown.json"), JSON.stringify({ attempt, count: 2, token: "old" }));
    const value = await command(shell, f, `${libraries(f)}
$script:queries = 0
function Get-WorkerIdentity {
    param($ProcessId)
    $script:queries++
    @{ pid = $ProcessId; created = $(if ($script:queries -eq 1) { '1' } else { $null }) }
}
$first = Wait-BoardWorker ${quote(f.phases)} selftest
$second = Wait-BoardWorker ${quote(f.phases)} selftest
@($first, $second) | ConvertTo-Json -Compress
`, { CAMPAIGN_BOARD_WAIT_MS: "1500" });
    expect(value).toMatchObject({ code: 0, stderr: "" });
    for (const record of JSON.parse(value.stdout)) expect(record.code).toBe("WORKER_RUNNING");
    expect(await json(f, ".unknown.json")).toMatchObject({ attempt, count: 1 });
  });
  it("keeps corrupt status and current while the saved owner is live", async () => {
    const f = await fixture(); await seed(f);
    await fs.writeFile(path.join(f.phases, "selftest.current"), "\0");
    await fs.writeFile(path.join(f.phases, "selftest.json"), "\0");
    const value = await command(shell, f, `${libraries(f)}
function Get-WorkerIdentity { param($ProcessId) @{ pid = $ProcessId; created = '1' } }
@(Start-BoardWorker ${quote(f.phases)} selftest; Wait-BoardWorker ${quote(f.phases)} selftest) | ConvertTo-Json -Compress
`, { CAMPAIGN_BOARD_WAIT_MS: "300" });
    expect(value).toMatchObject({ code: 0, stderr: "" });
    for (const record of JSON.parse(value.stdout)) expect(record.code).toBe("WORKER_RUNNING");
    expect(await fs.readFile(path.join(f.phases, "selftest.json"), "utf8")).toBe("\0");
    expect(await current(f)).toBe("\0");
    await expect(fs.access(f.env.CAMPAIGN_BOARD_LAUNCH_RECORD!)).rejects.toThrow();
  });
  it("takes a missing phase lock before cleanup invalidates current", async () => {
    const f = await fixture(); await seed(f);
    await fs.unlink(path.join(f.phases, "selftest.lock"));
    const value = await command(shell, f, `${libraries(f)}
$script:opened = $false
function Open-WorkerLock {
    param($Base, [switch]$ExistingOnly)
    if ($ExistingOnly) { throw 'must create lock for current' }
    $script:opened = $true
    [IO.File]::Open("$Base.lock", 'OpenOrCreate', 'ReadWrite', 'None')
}
$null = Clear-BoardWorkers ${quote(f.phases)}
if (!$script:opened) { throw 'current removed without phase lock' }
`);
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(await fs.readdir(f.phases)).toEqual([]);
  });
  it("treats torn lock owners and inaccessible process identities as stale", async () => {
    const f = await fixture(); await seed(f);
    await fs.writeFile(path.join(f.phases, "selftest.lock"), Buffer.from([0, 0, 0]));
    result(await run(shell, f, ["wait", "selftest"]), "WORKER_LOST", 20);
    const value = await command(shell, f, `${libraries(f)}
function Get-WorkerIdentity { throw [ComponentModel.Win32Exception]::new(5) }
Test-WorkerIdentity @{ pid = 123; created = '1' }
`);
    expect(value.stdout.trim()).toBe("False");
    result(await run(shell, f, ["start", "selftest"]), "WORKER_STARTED", 0);
    result(await run(shell, f, ["wait", "selftest"]), "WORKER_SELFTEST", 0);
  });
  it("omits the cached attempt when current changes during the last wait sleep", async () => {
    const f = await fixture(); await seed(f);
    const value = await command(shell, f, `${libraries(f)}
function Open-WorkerLock { return $null }
function Start-Sleep { param($Milliseconds) [IO.File]::WriteAllText(${quote(path.join(f.dir, "slept"))}, 'yes'); [IO.File]::WriteAllText(${quote(path.join(f.phases, "selftest.current"))}, '${"b".repeat(32)}'); [Threading.Thread]::Sleep($Milliseconds) }
$r = Wait-BoardWorker ${quote(f.phases)} selftest
$r | ConvertTo-Json -Compress
`, { CAMPAIGN_BOARD_WAIT_MS: "1500" });
    expect(value.code).toBe(0);
    const record = JSON.parse(value.stdout);
    expect(record).toMatchObject({ attempt: "", exitCode: 30 });
    expect(record.lastLine).not.toContain("attempt="); expect(await current(f)).toBe("b".repeat(32));
    expect(await fs.readFile(path.join(f.dir, "slept"), "utf8")).toBe("yes");
  });
  it("does not start later operations after entry-lock acquisition exhausts the deadline", async () => {
    const f = await fixture(); await seed(f);
    const value = await command(shell, f, `${libraries(f)}
function Open-EntryLock { param($Phases, $Name, $TimeoutMs) [Threading.Thread]::Sleep(150); return [IO.MemoryStream]::new() }
function Open-WorkerLock { throw 'operation after deadline' }
$r = Wait-BoardWorker ${quote(f.phases)} selftest
$r | ConvertTo-Json -Compress
`, { CAMPAIGN_BOARD_WAIT_MS: "100" });
    expect(value.code).toBe(0); expect(JSON.parse(value.stdout)).toMatchObject({ attempt: "", exitCode: 30 });
  });
  it("allows a replacement to finish before a late original without extra publication", async () => {
    const f = await fixture(); f.env.CAMPAIGN_BOARD_LAUNCH_LATE = "1";
    f.env.CAMPAIGN_BOARD_WORKER_DELAY_MS = "15000"; f.env.CAMPAIGN_BOARD_WORKER_MARKER_MS = "4000";
    // Remove the delay only from the replacement's encoded environment.
    const hook = f.env.CAMPAIGN_BOARD_WORKER_TASK_HOOK!;
    let script = await fs.readFile(hook, "utf8");
    script = script.replace("$dead =", "if ($TaskName) { $env:CAMPAIGN_BOARD_WORKER_DELAY_MS = ''; $EncodedCommand = Get-WorkerEncodedCommand 'selftest' ($TaskName.Substring($TaskName.Length - 32)) $TaskName }\n$dead =");
    await fs.writeFile(hook, script);
    // Observe every publication made by the real worker library.
    await fs.appendFile(path.join(f.dir, "install/windows/lib/worker.ps1"), `
$originalWrite = (Get-Command Write-WorkerRecord).ScriptBlock
function Write-WorkerRecord {
    param($Base, $Phase, $Attempt, $Status, $Code, $ExitCode, $StartedAt)
    [IO.File]::AppendAllText((Join-Path $env:CAMPAIGN_BOARD_FIXTURE 'publications.txt'), "$Attempt $Status" + [Environment]::NewLine)
    & $originalWrite @PSBoundParameters
}
`);
    result(await run(shell, f, ["start", "selftest"]), "WORKER_STARTED", 0);
    result(await run(shell, f, ["wait", "selftest"]), "WORKER_SELFTEST", 0);
    const status = await fs.readFile(path.join(f.phases, "selftest.json"), "utf8");
    const marker = await fs.readFile(path.join(f.phases, "selftest.started.json"), "utf8");
    const pid = Number(await fs.readFile(path.join(f.dir, "late.pid"), "utf8"));
    expect((await command(shell, f, `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { if (!$p.WaitForExit(25000)) { throw 'late worker did not exit' } }; exit 0`)).code).toBe(0);
    expect(await fs.readFile(path.join(f.dir, "late.exit"), "utf8")).toBe("30");
    expect(await fs.readFile(path.join(f.phases, "selftest.json"), "utf8")).toBe(status);
    expect(await fs.readFile(path.join(f.phases, "selftest.started.json"), "utf8")).toBe(marker);
    const publications = await fs.readFile(path.join(f.dir, "publications.txt"), "utf8");
    expect(publications.split(/\r?\n/).filter(line => line.endsWith(" running"))).toEqual([`${await current(f)} running`]);
    expect(await launches(f)).toEqual(["process", "task"]);
  });
  it.skipIf(process.platform !== "win32")("publishes many records with a tight concurrent reader and a non-delete-sharing reader", async () => {
    const f = await fixture(), attempt = await seed(f);
    const value = await command(shell, f, `${libraries(f)}
$base = ${quote(path.join(f.phases, "selftest"))}
Write-WorkerRecord $base selftest '${attempt}' running WORKER_RUNNING 30
$job = Start-Job -ArgumentList $base, ${quote(path.join(f.dir, "install/windows/lib/entry.ps1"))} -ScriptBlock {
    param($base, $library)
    . $library
    $held = [IO.File]::Open("$base.json", 'Open', 'Read', 'ReadWrite')
    try { [IO.File]::WriteAllText("$base.reader", 'ready'); Start-Sleep -Milliseconds 400 } finally { $held.Dispose() }
    for ($i = 0; $i -lt 3000; $i++) { $null = Read-EntryJson "$base.json" }
}
try {
    while (![IO.File]::Exists("$base.reader")) { Start-Sleep -Milliseconds 10 }
    for ($i = 0; $i -lt 100; $i++) { Write-WorkerRecord $base selftest '${attempt}' running WORKER_RUNNING 30 }
    Write-WorkerRecord $base selftest '${attempt}' ok WORKER_SELFTEST 0
    $null = Wait-Job $job -Timeout 20
    Receive-Job $job -ErrorAction Stop
    if ($job.State -ne 'Completed') { throw 'reader incomplete' }
} finally { Remove-Job $job -Force }
`);
    expect(value).toMatchObject({ code: 0, stderr: "" }); expect(await json(f)).toMatchObject({ status: "ok" });
  });
  it("cleans orphan tasks and stale entry locks without creating empty phase locks", async () => {
    const f = await fixture();
    await fs.writeFile(path.join(f.phases, "distro-install.entry.lock"), "");
    result(await run(shell, f, ["worker-clean"]), "WORKER_CLEAN", 0);
    expect(await fs.readdir(f.phases)).toEqual([]);
    expect(await fs.readFile(path.join(f.dir, "task-clean.txt"), "utf8")).toContain("clean:");
  });


  it("clamps entry-lock retries to the remaining shared deadline", async () => {
    const f = await fixture();
    const value = await command(shell, f, `${libraries(f)}
$held = Open-EntryLock ${quote(f.phases)} 'selftest.entry.lock'
$clock = [Diagnostics.Stopwatch]::StartNew()
try {
    try { $unexpected = Open-EntryLock ${quote(f.phases)} 'selftest.entry.lock' 10000 -Clock $clock -DeadlineMs 15; $unexpected.Dispose(); throw 'acquired busy lock' }
    catch [IO.IOException] {}
    $clock.ElapsedMilliseconds
} finally { $held.Dispose() }
`);
    expect(value.code).toBe(0); expect(Number(value.stdout.trim())).toBeLessThan(1000);
  });
  it("distinguishes unavailable records from confirmed absence", async () => {
    const f = await fixture(); await seed(f);
    const value = await command(shell, f, `${libraries(f)}
$path = ${quote(path.join(f.phases, "selftest.current"))}
$held = [IO.File]::Open($path, 'Open', 'ReadWrite', 'None')
try {
    $state = ''; $text = Read-EntryText $path -ReadState ([ref]$state)
    if ($null -ne $text -or $state -ne 'UNAVAILABLE') { throw 'busy record was not unavailable' }
} finally { $held.Dispose() }
$state = ''; $text = Read-EntryText ($path + '.missing') -ReadState ([ref]$state)
if ($null -ne $text -or $state -ne 'ABSENT') { throw 'missing record was not absent' }
$text = Read-EntryText $path -ReadState ([ref]$state)
if (!$text -or $state -ne 'RECORD') { throw 'record was not read' }
`);
    expect(value).toMatchObject({ code: 0, stderr: "" });
  });
  it.skipIf(process.platform !== "win32")("filters task cleanup by principal SID, state and exact name and continues after a removal error", async () => {
    const f = await fixture();
    const value = await command(shell, f, `${libraries(f)}
$env:CAMPAIGN_BOARD_WORKER_TASK_HOOK = ''
$script:removed = @()
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try { $script:ourSid = $identity.User.Value; $script:ourName = $identity.Name } finally { $identity.Dispose() }
function New-CimSession { param($OperationTimeoutSec) if ($OperationTimeoutSec -ne 20) { throw 'timeout missing' }; [IO.MemoryStream]::new() }
function Get-ScheduledTask {
    param($TaskName, $TaskPath, $CimSession)
    if (!$CimSession -or $TaskPath -ne '\\') { throw 'session missing' }
    @(
        @{ TaskName = 'CampaignBoard-selftest-${"a".repeat(32)}'; State = 'Running'; Principal = @{ UserId = $script:ourSid } },
        @{ TaskName = 'CampaignBoard-selftest-${"b".repeat(32)}'; State = 'Ready'; Principal = @{ UserId = $script:ourSid } },
        @{ TaskName = 'CampaignBoard-distro-install-${"c".repeat(32)}'; State = 'Disabled'; Principal = @{ UserId = $script:ourName } },
        @{ TaskName = 'CampaignBoard-selftest-${"1".repeat(32)}'; State = 'Ready'; Principal = @{ UserId = 'S-1-5-18' } },
        @{ TaskName = 'CampaignBoard-selftest-${"2".repeat(32)}'; State = 'Queued'; Principal = @{ UserId = $script:ourSid } },
        @{ TaskName = 'CampaignBoard-selftest-${"3".repeat(32)}'; State = 'Ready'; Principal = @{ UserId = 'unresolvable-board-user' } },
        @{ TaskName = 'CampaignBoard-selftest-${"4".repeat(32)}'; State = 'Ready' },
        @{ TaskName = 'CampaignBoard-other-${"d".repeat(32)}'; State = 'Ready' },
        @{ TaskName = 'CampaignBoard-selftest-invalid'; State = 'Ready' },
        @{ TaskName = 'Other-CampaignBoard-selftest-${"e".repeat(32)}'; State = 'Ready' }
    )
}
function Unregister-ScheduledTask { param($TaskName, $TaskPath, $CimSession, $Confirm) $script:removed += $TaskName; if ($TaskName -like '*selftest*') { throw 'cannot remove' } }
Remove-WorkerTask
$script:removed | ConvertTo-Json -Compress
`);
    expect(value.code).toBe(0);
    expect(JSON.parse(value.stdout)).toEqual([`CampaignBoard-selftest-${"b".repeat(32)}`, `CampaignBoard-distro-install-${"c".repeat(32)}`]);
  });
  it.each(["DOMAIN\\O\u2019Brien", "DOMAIN\\O'Brien"])("carries registered user %s as inert data through wrapper execution", async name => {
    const f = await fixture();
    const value = await command(shell, f, `${libraries(f)}
$name = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(name).toString("base64")}'))
function Test-WorkerTaskOwner { param($Task, [string]$RegisteredUser) $global:seenRegisteredUser = $RegisteredUser; return $true }
function New-CimSession { param($OperationTimeoutSec) [IO.MemoryStream]::new() }
function Get-ScheduledTask { param($TaskName, $TaskPath, $CimSession) @{ Principal = @{ UserId = 'fixture' } } }
function Unregister-ScheduledTask { param($TaskName, $TaskPath, $CimSession, $Confirm) $global:removed = $TaskName }
$encoded = Get-WorkerEncodedCommand selftest '${"a".repeat(32)}' 'CampaignBoard-selftest-${"a".repeat(32)}' -RegisteredUser $name
$body = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($encoded))
if ($body.Contains($name)) { throw 'registered user was spliced into source' }
$body = $body.Replace('& $config.script $config.phase $config.attempt', '$global:LASTEXITCODE = 0').Replace('exit $result', '')
& ([scriptblock]::Create($body))
@{ user = $global:seenRegisteredUser; removed = $global:removed } | ConvertTo-Json -Compress
`);
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout)).toEqual({ user: name, removed: `CampaignBoard-selftest-${"a".repeat(32)}` });
  });
  it.skipIf(process.platform !== "win32").each([false, true])("checks task ownership during wrapper cleanup even if decoding fails (foreign=%s)", async foreign => {
    const f = await fixture();
    const task = `CampaignBoard-selftest-${"a".repeat(32)}`;
    const value = await command(shell, f, `${libraries(f)}
function New-CimSession { param($OperationTimeoutSec) [IO.MemoryStream]::new() }
function Get-ScheduledTask { param($TaskName, $TaskPath, $CimSession)
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try { @{ Principal = @{ UserId = $(if (${foreign ? "$true" : "$false"}) { 'S-1-5-18' } else { $identity.User.Value }) } } } finally { $identity.Dispose() }
}
function Unregister-ScheduledTask { param($TaskName, $TaskPath, $CimSession, $Confirm) [IO.File]::WriteAllText(${quote(path.join(f.dir, "wrapper-clean.txt"))}, $TaskName) }
$encoded = Get-WorkerEncodedCommand selftest '${"a".repeat(32)}' '${task}'
$body = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($encoded))
$body = [regex]::Replace($body, "FromBase64String\\('[^']+'\\)", "FromBase64String('!')")
try { & ([scriptblock]::Create($body)) } catch {}
exit 0
`);
    expect(value.code).toBe(0);
    if (foreign) await expect(fs.access(path.join(f.dir, "wrapper-clean.txt"))).rejects.toThrow();
    else expect(await fs.readFile(path.join(f.dir, "wrapper-clean.txt"), "utf8")).toBe(task);
  });
  it.skipIf(process.platform !== "win32")("uses the UTC CIM identity and recognizes a missing fallback PID", async () => {
    const f = await fixture();
    const value = await command(shell, f, `${libraries(f)}
function Get-CimInstance { param($ClassName, $Filter, $OperationTimeoutSec) if (!$OperationTimeoutSec) { throw 'timeout missing' }; @{ CreationDate = [DateTimeOffset]::Parse('2026-11-01T01:30:00-04:00').UtcDateTime } }
$first = Get-WorkerIdentity 2147483647
function Get-CimInstance { param($ClassName, $Filter, $OperationTimeoutSec) @{ CreationDate = [DateTimeOffset]::Parse('2026-11-01T05:30:00Z').UtcDateTime } }
$same = Test-WorkerIdentity $first
function Get-CimInstance { throw [ComponentModel.Win32Exception]::new(5) }
@{ same = $same; unreadable = (Test-WorkerIdentity $first) } | ConvertTo-Json -Compress
`);
    expect(value.code).toBe(0); expect(JSON.parse(value.stdout)).toEqual({ same: true, unreadable: false });
  });
  it.skipIf(process.platform !== "win32")("continues cleanup after an individual file cannot be deleted", async () => {
    const f = await fixture(); await seed(f);
    await fs.writeFile(path.join(f.phases, "selftest.json"), "{}");
    await fs.writeFile(path.join(f.phases, "distro-install.current"), "b".repeat(32));
    const value = await command(shell, f, `${libraries(f)}
$held = [IO.File]::Open(${quote(path.join(f.phases, "selftest.json"))}, 'Open', 'Read', 'ReadWrite')
try { $null = Clear-BoardWorkers ${quote(f.phases)} } finally { $held.Dispose() }
`);
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(await fs.readdir(f.phases)).toEqual(["selftest.json"]);
  });
  it.skipIf(process.platform !== "win32")("falls back after CIM failure for a live worker without querying under the phase lock", async () => {
    const f = await fixture(), attempt = await seed(f);
    const value = await command(shell, f, `${libraries(f)}
$owner = Get-WorkerIdentity $PID
$owner.attempt = '${attempt}'
[IO.File]::WriteAllText(${quote(path.join(f.phases, "selftest.lock"))}, ($owner | ConvertTo-Json -Compress))
function Get-CimInstance {
    param($ClassName, $Filter, $OperationTimeoutSec)
    $probe = Open-WorkerLock ${quote(path.join(f.phases, "selftest"))}
    if (!$probe) { [IO.File]::WriteAllText(${quote(path.join(f.dir, "query-held-lock"))}, 'held') }
    else { $probe.Dispose() }
    throw 'CIM unavailable'
}
Wait-BoardWorker ${quote(f.phases)} selftest | ConvertTo-Json -Compress
`, { CAMPAIGN_BOARD_WAIT_MS: "800" });
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout)).toMatchObject({ code: "WORKER_RUNNING", exitCode: 30 });
    await expect(fs.access(path.join(f.dir, "query-held-lock"))).rejects.toThrow();
    await expect(fs.access(path.join(f.phases, "selftest.json"))).rejects.toThrow();
  });
  it("never replaces or marks lost an unknown process identity", async () => {
    const f = await fixture(); await seed(f);
    const value = await command(shell, f, `${libraries(f)}
function Get-WorkerIdentity { param($ProcessId) @{ pid = $ProcessId; created = $null } }
$start = Start-BoardWorker ${quote(f.phases)} selftest
$wait = Wait-BoardWorker ${quote(f.phases)} selftest
@($start, $wait) | ConvertTo-Json -Compress
`, { CAMPAIGN_BOARD_WAIT_MS: "300" });
    expect(value).toMatchObject({ code: 0, stderr: "" });
    for (const record of JSON.parse(value.stdout)) expect(record).toMatchObject({ code: "WORKER_RUNNING", exitCode: 30 });
    await expect(fs.access(f.env.CAMPAIGN_BOARD_LAUNCH_RECORD!)).rejects.toThrow();
    await expect(fs.access(path.join(f.phases, "selftest.json"))).rejects.toThrow();
  });
  it.skipIf(process.platform !== "win32").each(["None", "ReadWrite"])("keeps a live worker while current is held with %s sharing past the reader window", async sharing => {
    const f = await fixture(); f.env.CAMPAIGN_BOARD_SELFTEST_SECONDS = "10";
    result(await run(shell, f, ["start", "selftest"]), "WORKER_STARTED", 0);
    const value = await command(shell, f, `${libraries(f)}
$held = [IO.File]::Open(${quote(path.join(f.phases, "selftest.current"))}, 'Open', 'Read', '${sharing}')
try { Wait-BoardWorker ${quote(f.phases)} selftest | ConvertTo-Json -Compress } finally { $held.Dispose() }
`, { CAMPAIGN_BOARD_WAIT_MS: "800" });
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout)).toMatchObject({ code: "WORKER_RUNNING", exitCode: 30 });
    expect(await json(f)).toMatchObject({ status: "running" });
  });
  it.skipIf(process.platform !== "win32")("never overwrites an unreadable terminal record with lost", async () => {
    const f = await fixture(), attempt = await seed(f);
    const record = { attempt, status: "ok", code: "WORKER_SELFTEST" };
    await fs.writeFile(path.join(f.phases, "selftest.json"), JSON.stringify(record));
    const value = await command(shell, f, `${libraries(f)}
$held = [IO.File]::Open(${quote(path.join(f.phases, "selftest.json"))}, 'Open', 'Read', 'None')
try {
    Set-WorkerLost ${quote(path.join(f.phases, "selftest"))} selftest '${attempt}'
    Wait-BoardWorker ${quote(f.phases)} selftest | ConvertTo-Json -Compress
} finally { $held.Dispose() }
`, { CAMPAIGN_BOARD_WAIT_MS: "800" });
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout)).toMatchObject({ code: "WORKER_RUNNING", exitCode: 30 });
    expect(await json(f)).toEqual(record);
  });
  it("treats a missing current during a held reservation as unavailable", async () => {
    const f = await fixture();
    const value = await command(shell, f, `${libraries(f)}
$held = Open-EntryLock ${quote(f.phases)} 'selftest.entry.lock'
try {
    $state = ''; $null = Read-EntryText ${quote(path.join(f.phases, "selftest.current"))} -ReadState ([ref]$state)
    if ($state -ne 'UNAVAILABLE') { throw 'publication gap became absent' }
    Wait-BoardWorker ${quote(f.phases)} selftest | ConvertTo-Json -Compress
} finally { $held.Dispose() }
`, { CAMPAIGN_BOARD_WAIT_MS: "400" });
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout)).toMatchObject({ code: "WORKER_RUNNING", exitCode: 30 });
    await expect(fs.access(path.join(f.phases, "selftest.json"))).rejects.toThrow();
  });
  it.each(["current", "terminal"])("reconciles %s changed during identity lookup before publishing lost", async change => {
    const f = await fixture(), attempt = await seed(f);
    const terminal = { phase: "selftest", attempt, status: "ok", code: "WORKER_SELFTEST", exitCode: 0,
      lastLine: `@@board step=selftest status=ok code=WORKER_SELFTEST attempt=${attempt}` };
    const value = await command(shell, f, `${libraries(f)}
function Get-WorkerIdentity {
    param($ProcessId)
    ${change === "current"
      ? `[IO.File]::WriteAllText(${quote(path.join(f.phases, "selftest.current"))}, '${"b".repeat(32)}'); function script:Open-WorkerLock { return $null }`
      : `[IO.File]::WriteAllText(${quote(path.join(f.phases, "selftest.json"))}, ${quote(JSON.stringify(terminal))})`}
    return $null
}
Wait-BoardWorker ${quote(f.phases)} selftest | ConvertTo-Json -Compress
`, { CAMPAIGN_BOARD_WAIT_MS: "1500" });
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout)).toMatchObject(change === "current"
      ? { code: "WORKER_RUNNING", exitCode: 30 } : { code: "WORKER_SELFTEST", exitCode: 0 });
    if (change === "terminal") expect(await json(f)).toEqual(terminal);
    else await expect(fs.access(path.join(f.phases, "selftest.json"))).rejects.toThrow();
  });
  it.skipIf(process.platform !== "win32")("preserves all phase guards when current cannot be deleted so a delayed worker does no work", async () => {
    const f = await fixture(), attempt = await seed(f);
    const terminal = { attempt, status: "need-user", code: "WORKER_BLOCKED" };
    await fs.writeFile(path.join(f.phases, "selftest.json"), JSON.stringify(terminal));
    await fs.writeFile(path.join(f.phases, "distro-install.current"), "b".repeat(32));
    const value = await command(shell, f, `${libraries(f)}
$held = [IO.File]::Open(${quote(path.join(f.phases, "selftest.current"))}, 'Open', 'Read', 'ReadWrite')
try { $null = Clear-BoardWorkers ${quote(f.phases)} } finally { $held.Dispose() }
& ${quote(f.worker)} selftest '${attempt}'
exit $LASTEXITCODE
`, { CAMPAIGN_BOARD_WORKER_DELAY_MS: "300", CAMPAIGN_BOARD_SELFTEST_SECONDS: "0" });
    expect(value).toMatchObject({ code: 30, stderr: "" });
    expect(await json(f)).toEqual(terminal);
    expect(await current(f)).toBe(attempt);
    expect(await fs.readdir(f.phases)).toEqual(["selftest.current", "selftest.entry.lock", "selftest.json", "selftest.lock"]);
  });
  it.skipIf(process.platform !== "win32" || process.env.CI !== "true")("Windows CI: real CIM hidden-console worker survives killing the launching PowerShell tree", async () => {
    const f = await fixture(); delete f.env.CAMPAIGN_BOARD_WORKER_START_HOOK; delete f.env.CAMPAIGN_BOARD_WORKER_TASK_HOOK;
    f.env.CAMPAIGN_BOARD_SELFTEST_SECONDS = "10";
    const launcher = spawn(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `& ${quote(f.board)} start selftest; Start-Sleep -Seconds 60`], { cwd: f.dir, env: f.env, stdio: "ignore" }); children.push(launcher);
    await expect.poll(() => json(f, ".started.json").catch(() => null), { timeout: 25000 }).not.toBeNull();
    const marker = await json(f, ".started.json");
    await exec("taskkill.exe", ["/PID", String(launcher.pid), "/T", "/F"]);
    await expect.poll(async () => (await json(f).catch(() => null))?.status, { timeout: 25000 }).toBe("ok");
    expect(await json(f)).toMatchObject({ attempt: marker.attempt, code: "WORKER_SELFTEST", exitCode: 0 });
  });
});

describe("Windows worker static contract", () => {
  it("suppresses progress before worker and encoded wrapper initialization", async () => {
    const worker = await fs.readFile(path.join(root, "worker.ps1"), "utf8");
    const lib = await fs.readFile(path.join(root, "lib/worker.ps1"), "utf8");
    const board = await fs.readFile(path.join(root, "board.ps1"), "utf8");
    for (const source of [worker, lib.split("$command = @'\n")[1], board.split("$command = @'\n")[1]]) {
      expect(source).toMatch(/^\$ProgressPreference = 'SilentlyContinue'\n/);
    }
  });
  it("queries unknown creation times and compares process birth with the owner file", async () => {
    const lib = await fs.readFile(path.join(root, "lib/worker.ps1"), "utf8");
    const identity = lib.split("function Test-WorkerIdentity")[1].split("function Open-WorkerLock")[0];
    expect(identity).not.toMatch(/if \(\$null -eq \$savedCreated\) \{ return \$null \}/);
    expect(identity).not.toMatch(/if \(\$savedCreated[^\n]*'UNKNOWN'\) \{ return \$null \}/);
    expect(identity.match(/\[IO.File\]::GetLastWriteTimeUtc\(\$OwnerPath\)/g)).toHaveLength(1);
    expect(identity).not.toContain("[IO.File]::Exists($OwnerPath)");
    expect(identity).toContain("$written.Year -gt 1601");
    expect(identity).toMatch(/\$identity\.created[^\n]*-gt[^\n]*\$writtenTicks \+ 20000000/);
    for (const name of ["Start-BoardWorker", "Wait-BoardWorker", "Clear-BoardWorkers"]) {
      const body = lib.split(`function ${name}`)[1].split("\nfunction ")[0];
      expect(body).toContain('-OwnerPath "$base.lock"');
    }
    expect(lib).toContain('-OwnerPath "$base.started.json"');
  });
  it("attempts the counter reset after an unavailable read", async () => {
    const lib = await fs.readFile(path.join(root, "lib/worker.ps1"), "utf8");
    const wait = lib.split("function Wait-BoardWorker")[1];
    const claim = wait.slice(0, wait.indexOf("$counterStarted = $true"));
    expect(claim).not.toContain("if ($counterState -ne 'UNAVAILABLE')");
    expect(claim).toContain('Write-AtomicUtf8 "$base.unknown.json"');
  });
  it("guards corrupt status deletion against sharing and access failures", async () => {
    const lib = await fs.readFile(path.join(root, "lib/worker.ps1"), "utf8");
    const start = lib.split("function Start-BoardWorker")[1].split("function Wait-BoardWorker")[0];
    expect(start).toMatch(/try \{ \[IO.File\]::Delete\("\$base.json"\) \}\s*catch \[IO.IOException\] \{ return \(New-WorkerResult[^\n]*30\)/);
    expect(start).toMatch(/catch \[UnauthorizedAccessException\] \{ return \(New-WorkerResult[^\n]*30\)/);
  });
  it("stops on corrupt status before taking ownership or writing", async () => {
    const worker = await fs.readFile(path.join(root, "worker.ps1"), "utf8");
    const guard = worker.slice(worker.indexOf("$record = Read-WorkerRecord"), worker.indexOf("$owned = $true"));
    expect(guard).toContain("'CORRUPT'");
    expect(guard).toContain("exit 30");
  });
  it("claims the unknown counter before current or status reads can abort a wait", async () => {
    const lib = await fs.readFile(path.join(root, "lib/worker.ps1"), "utf8");
    const wait = lib.split("function Wait-BoardWorker")[1];
    const claim = wait.indexOf('$counterStarted = $true');
    expect(claim).toBeGreaterThan(wait.indexOf("$entry = Open-EntryLock"));
    expect(claim).toBeLessThan(wait.indexOf("$attempt = Get-WorkerCurrent"));
    expect(claim).toBeLessThan(wait.indexOf("$record = Read-WorkerRecord"));
  });
  it("never substitutes the registered account name into wrapper source", async () => {
    const lib = await fs.readFile(path.join(root, "lib/worker.ps1"), "utf8");
    const encoder = lib.split("function Get-WorkerEncodedCommand")[1].split("function Start-WorkerProcess")[0];
    expect(encoder).not.toContain("REGISTERED_USER_TOKEN");
    expect(encoder).not.toMatch(/\$RegisteredUser\.Replace/);
    expect(encoder).toContain("registeredUser = $RegisteredUser");
  });
  it("flushes atomic temporary files to disk before publication", async () => {
    const source = await fs.readFile(path.join(root, "lib/native.ps1"), "utf8");
    const writer = source.split("function Write-AtomicUtf8")[1].split("function Get-BoardMessage")[0];
    expect(writer).toContain("$stream.Flush($true)");
    expect(writer.indexOf("$stream.Flush($true)")).toBeLessThan(writer.indexOf("[IO.File]::Replace"));
  });
  it("uses OS-backed system paths, bounded shared readers and a 30-minute Windows job", async () => {
    for (const file of ["board.ps1", "worker.ps1", "bootstrap.ps1", "lib/worker.ps1", "lib/entry.ps1", "lib/native.ps1"]) {
      const source = await fs.readFile(path.join(root, file), "utf8");
      expect(source).not.toMatch(/\$env:(?:SystemRoot|windir)/i);
      expect(source).not.toMatch(/[^\x00-\x7f]/);
    }
    const entry = await fs.readFile(path.join(root, "lib/entry.ps1"), "utf8");
    expect(entry).toContain("[IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete");
    expect(await fs.readFile(".github/workflows/check-files.yml", "utf8")).toMatch(/windows:[\s\S]*?timeout-minutes: 30/);
  });

  it("is ASCII, quiet and has a single CIM start function with typed hidden-console flags", async () => {
    const worker = await fs.readFile(path.join(root, "worker.ps1"), "utf8");
    const lib = await fs.readFile(path.join(root, "lib/worker.ps1"), "utf8");
    expect(worker + lib).not.toMatch(/[^\x00-\x7f]|[\u2013\u2014]/);
    expect(worker).not.toMatch(/Console|OutputEncoding|Write-Host|Write-Output/);
    expect(worker + lib).not.toMatch(/DETACHED_PROCESS|wscript|VBScript/i);
    expect(lib.match(/function Start-WorkerProcess\b/g)).toHaveLength(1);
    for (const token of ["Get-CimClass", "New-CimInstance -ClientOnly", "CreateFlags = [uint32]16", "ShowWindow = [uint16]0", "Register-ScheduledTask", "Unregister-ScheduledTask", "Interactive", "RandomNumberGenerator", "1200000"]) expect(worker + lib).toContain(token);
  });

  it("bounds CIM and scheduled-task operations and keeps the whole wrapper in finally scope", async () => {
    const lib = await fs.readFile(path.join(root, "lib/worker.ps1"), "utf8");
    for (const line of lib.split("\n")) {
      if (/\b(?:Get-CimInstance|Get-CimClass|Invoke-CimMethod|New-CimInstance|New-CimSession)\b/.test(line) && !line.trim().startsWith("#")) expect(line).toContain("-OperationTimeoutSec");
      if (/\b(?:New-ScheduledTaskAction|New-ScheduledTaskPrincipal|New-ScheduledTaskSettingsSet|Get-ScheduledTask|Register-ScheduledTask|Start-ScheduledTask|Unregister-ScheduledTask)\b/.test(line) && !line.trim().startsWith("#")) expect(line).toContain("-CimSession");
    }
    const wrapper = lib.split("$command = @'")[1].split("'@")[0];
    expect(wrapper.indexOf("try {")).toBeLessThan(wrapper.indexOf("FromBase64String"));
    expect(wrapper).toContain("finally");
    expect(lib).toContain("$budget - 2000");
    expect(lib).toContain("Get-WorkerDirectory");
    const protocol = await fs.readFile("install/PROTOCOL.md", "utf8");
    expect(protocol).toContain("600000 ms tool timeout");
    expect(protocol).toContain("System32 Windows PowerShell 5.1");
    expect(protocol).toContain("PowerShell 7 coverage applies only to the launcher");
    expect(lib).toContain("'Queued'");
    expect(lib).toContain("Security.Principal.SecurityIdentifier");
    expect(lib).toContain("[Diagnostics.Process]::GetProcessById");
    expect(await fs.readFile(path.join(root, "worker.ps1"), "utf8")).toContain("ElapsedMilliseconds -ge 10000");
    expect(protocol).toContain("caller's token, normally");
    expect((messages as Record<string, string>).WORKER_STARTED).toBe("השלב התחיל. צריך להמתין לסיומו.");
  });
  it("guards both arbitrary-script hooks with explicit test mode", async () => {
    const lib = await fs.readFile(path.join(root, "lib/worker.ps1"), "utf8");
    for (const name of ["START", "TASK", "TRANSLATE"]) expect(lib).toContain(`if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_WORKER_${name}_HOOK)`);
  });
});
