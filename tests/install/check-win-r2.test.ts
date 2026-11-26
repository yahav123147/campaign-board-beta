import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { powershells } from './shells';

const exec = promisify(execFile);
const temps: string[] = [];
const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;
async function dir() { const d = await fs.mkdtemp(path.join(os.tmpdir(), 'check-win-r2-')); temps.push(d); return d; }
afterEach(async () => { await Promise.all(temps.splice(0).map(d => fs.rm(d, { recursive: true, force: true }))); });
async function ps(shell: string, body: string, transform = (s: string) => s) {
  const source = (await fs.readFile('install/check/check-windows.ps1', 'utf8')).split('\ntry {\nif ($args.Count')[0];
  const file = path.join(await dir(), 'test.ps1');
  await fs.writeFile(file, `${transform(source)}\n${body}`);
  return exec(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], { timeout: 30000 });
}

it('Windows R2 uses incremental capture, reserves drain time, and caches unavailable Jobs', async () => {
  const source = await fs.readFile('install/check/check-windows.ps1', 'utf8');
  expect(source).not.toContain('ReadToEndAsync');
  expect(source).toContain('.ReadAsync(');
  expect(source).toContain('$script:NativeJobUnavailable = $true');
  expect(source).toContain('[Math]::Max(200,');
  const helper = source.split('function Invoke-Native(')[1].split('function Probe-Network')[0];
  expect(helper.indexOf('Initialize-NativeJob')).toBeLessThan(helper.indexOf('$clock = [Diagnostics.Stopwatch]::StartNew()'));
  expect(helper).toContain('JobUsed');
});

describe.skipIf(powershells.length === 0)('Windows R2 helper behavior (requires PowerShell)', { timeout: 30000 }, () => {
  for (const shell of powershells.length ? powershells : ['powershell']) {
    it(`${shell}: each injected stage is private, sanitized, and gated`, async () => {
      const r = await ps(shell, `
$exe = (Get-Process -Id $PID).Path
$env:CAMPAIGN_BOARD_CHECK_TEST = '1'
$results = @()
foreach ($stage in @('start','assign','stdin','wait','drain','done')) {
    $env:CAMPAIGN_BOARD_CHECK_NATIVE_FAIL_STAGE = $stage
    $results += Invoke-Native $exe '-NoProfile -Command "[Console]::Write(123)"' 5000
}
$env:CAMPAIGN_BOARD_CHECK_TEST = '0'
$ignored = Invoke-Native $exe '-NoProfile -Command "[Console]::Write(123)"' 5000
Write-Line (ConvertTo-Json -Depth 20 -Compress -InputObject @{ Results=$results; Ignored=$ignored })
`);
      expect(r.stderr).toBe('');
      const data = JSON.parse(r.stdout);
      for (const [i, stage] of ['start', 'assign', 'stdin', 'wait', 'drain', 'done'].entries()) {
        expect(data.Results[i], r.stdout).toMatchObject({ Stage: stage, TimedOut: false });
        expect(data.Results[i].Error).toMatch(/^System\.InvalidOperationException HResult=-?\d+$/);
      }
      expect(r.stdout).not.toContain('INJECTED_PRIVATE_MESSAGE');
      expect(data.Ignored).toMatchObject({ Code: 0, Text: '123', Stage: 'done', TimedOut: false, Error: '' });
    });
    it(`${shell}: timeout retains received stdout and bounded stderr`, async () => {
      const r = await ps(shell, `
$env:CAMPAIGN_BOARD_CHECK_TEST = '0'
$r = Invoke-Native (Get-Process -Id $PID).Path '-NoProfile -Command "[Console]::Write(123); [Console]::Error.Write(456); Start-Sleep -Seconds 30"' 4000
Write-Line (ConvertTo-Json -Depth 20 -Compress -InputObject $r)
`);
      expect(r.stderr).toBe('');
      expect(JSON.parse(r.stdout), r.stdout).toMatchObject({ Started: true, Code: null, Text: '123', Stderr: '456', Stage: 'wait', TimedOut: true, Error: '' });
    });
    it(`${shell}: a faulted stderr read preserves stdout and exit code`, async () => {
      const r = await ps(shell, `
$r = Invoke-Native (Get-Process -Id $PID).Path '-NoProfile -Command "[Console]::Write(123)"' 5000
Write-Line (ConvertTo-Json -Depth 20 -Compress -InputObject $r)
`, source => source.replace('$stderr = New-NativeRead $process.StandardError.BaseStream 4096', `$stderr = New-NativeRead $process.StandardError.BaseStream 4096
$failure = New-Object 'Threading.Tasks.TaskCompletionSource[int]'
$failure.SetException((New-Object IO.IOException 'PRIVATE_READ_FAILURE'))
$stderr.Pending = $failure.Task`));
      expect(r.stderr).toBe('');
      const data = JSON.parse(r.stdout);
      expect(data).toMatchObject({ Code: 0, Text: '123', Stage: 'drain', TimedOut: false, ReadDone: false });
      expect(data.Error).toMatch(/^System\.IO\.IOException HResult=-?\d+$/);
      expect(r.stdout).not.toContain('PRIVATE_READ_FAILURE');
    });
    it(`${shell}: Job setup delay is outside the per-call budget`, async () => {
      const r = await ps(shell, `
$env:OS = 'Windows_NT'
function Initialize-NativeJob { Start-Sleep -Milliseconds 2700; throw 'unavailable' }
$r = Invoke-Native (Get-Process -Id $PID).Path '-NoProfile -Command "[Console]::Write(123)"' 2500
Write-Line (ConvertTo-Json -Depth 20 -Compress -InputObject $r)
`);
      expect(r.stderr).toBe('');
      expect(JSON.parse(r.stdout), r.stdout).toMatchObject({ Code: 0, Text: '123', TimedOut: false, JobUsed: false });
    });
    it.skipIf(process.platform !== 'win32')(`${shell}: real grandchild holding stdout preserves marker and is terminated`, async () => {
      const folder = await dir();
      const pid = path.join(folder, 'grandchild.pid');
      const child = path.join(folder, 'grandchild.ps1');
      const parent = path.join(folder, 'parent.cmd');
      await fs.writeFile(child, `[IO.File]::WriteAllText(${quote(pid)}, [string]$PID); Start-Sleep -Seconds 30`);
      await fs.writeFile(parent, `@echo off\r\necho MARK\r\nstart "" /b powershell.exe -NoProfile -File "${child}"\r\npowershell.exe -NoProfile -Command "while (!(Test-Path -LiteralPath '${pid}')) { Start-Sleep -Milliseconds 20 }"\r\nexit /b 0\r\n`);
      const r = await ps(shell, `
Initialize-NativeJob
$clock = [Diagnostics.Stopwatch]::StartNew()
$r = Invoke-Native ${quote(parent)} '' 6000
$elapsed = $clock.ElapsedMilliseconds
if (!(Test-Path -LiteralPath ${quote(pid)})) { throw 'grandchild did not start' }
$childId = [int][IO.File]::ReadAllText(${quote(pid)})
$childProcess = Get-Process -Id $childId -ErrorAction SilentlyContinue
if ($null -ne $childProcess) { [void]$childProcess.WaitForExit(500) }
$gone = $null -eq $childProcess -or $childProcess.HasExited
try { Write-Line (ConvertTo-Json -Depth 20 -Compress -InputObject @{ Result=$r; ElapsedMs=$elapsed; Gone=$gone }) }
finally { if (!$gone) { Stop-Process -Id $childId -Force } }
`);
      expect(r.stderr).toBe('');
      const data = JSON.parse(r.stdout);
      expect(data.Result, r.stdout).toMatchObject({ Code: 0, JobUsed: true });
      expect(data.Result.Text).toContain('MARK');
      expect(data.ElapsedMs, r.stdout).toBeLessThan(6300);
      expect(data.Gone, r.stdout).toBe(true);
    });
  }
});
