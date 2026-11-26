import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import messages from "../../install/messages-he.json";
import { powershells } from "./shells";

const exec = promisify(execFile);
const temps: string[] = [];
const macFile = path.resolve("install/check/check-mac.sh");
const winFile = path.resolve("install/check/check-windows.ps1");
const text = messages as Record<string, string>;
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
async function dir() { const d = await fs.mkdtemp(path.join(os.tmpdir(), "check-r2-")); temps.push(d); return d; }
afterEach(async () => { await Promise.all(temps.splice(0).map(d => fs.rm(d, { recursive: true, force: true }))); });
async function ps(shell: string, body: string) {
  const source = (await fs.readFile(winFile, "utf8")).split('\ntry {\nif ($args.Count')[0];
  const file = path.join(await dir(), "test.ps1");
  await fs.writeFile(file, `${source}\n${body}\n`);
  return exec(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file], { timeout: 30000 });
}

it("R2.1/2 every reachability curl uses system trust and ignores user configuration", async () => {
  const source = await fs.readFile(macFile, "utf8");
  const calls = source.split("\n").filter(line => line.includes("/usr/bin/curl"));
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) {
    expect(call).toMatch(/CURL_SSL_BACKEND=secure-transport\s+bounded 13 \/usr\/bin\/curl -q /);
    expect(call).not.toMatch(/ --netrc| -n\b| --cookie-jar| -c\b/);
  }
  expect(source).toMatch(/unset SSLKEYLOGFILE\s*\n\s*CURL_SSL_BACKEND=secure-transport/);
});

it("R2.3/4 cmd paths are child environment data and cleanup uses the native helper", async () => {
  const source = await fs.readFile(winFile, "utf8");
  expect(source).toContain("$info.EnvironmentVariables['CB_TARGET'] = $File");
  expect(source).toContain("'/d /v:off /s /c \"\"%CB_TARGET%\" '");
  expect(source).not.toMatch(/\$info.Arguments = .*\+ \$File/);
  expect(source).toContain("System32\\taskkill.exe");
  expect(source).toMatch(/Invoke-Native[^\n]*taskkill.exe[^\n]*\/T \/F \/PID/);
  expect(source).not.toMatch(/\$(?:stdout|stderr)\.Wait\(100\)/);
  expect(source).toContain('[Math]::Min(3000,');
  expect(source).toContain('$Timeout - [int]$clock.ElapsedMilliseconds');
});

it("R2.5/6 policy classification and platform survive probe startup failures", async () => {
  const source = await fs.readFile(winFile, 'utf8');
  expect(source).toContain("$wsl.StartError -eq 1260 -or $wsl.StartError -eq 4551");
  expect(source).toContain("'policy' { Emit 'win.wsl.policy' 'red' 'wsl' }");
  const main = source.split('\ntry {\nif ($args.Count')[1];
  expect(main).toMatch(/if \(\$env:OS -eq 'Windows_NT'\) \{ \$script:Facts\['platform'\] = 'windows' \}/);
  expect(main).toContain('try { Start-Probes } catch {}');
  expect(main.indexOf("$script:Facts['platform'] = 'windows'")).toBeLessThan(main.indexOf('Start-Probes'));
});

it("R2.8/10 only runnable Claude sources and no System.Core HashSet dependency", async () => {
  const source = await fs.readFile(winFile, "utf8");
  expect(source).toMatch(/Get-Command claude[^\n]*Where-Object[^\n]*\.Source -match '\\\.\(exe\|cmd\|bat\)\$'/);
  expect(source).not.toContain("HashSet");
});

it("R2.9 first executable statement handles restricted language with plain output", async () => {
  const source = await fs.readFile(winFile, "utf8");
  const start = source.split("\n").filter(line => line.trim() && !line.startsWith("#")).join("\n");
  expect(start).toMatch(/^if \(\$ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage'\)/);
  const guard = start.split("\n}")[0];
  expect(guard).not.toMatch(/::|New-Object|Write-Line|FromBase64String/);
  expect(guard).toContain("Write-Output '@@board step=check status=fail code=CHECK_LOCKED'");
  expect(guard).toContain("exit 20");
  const lines = [...guard.matchAll(/Write-Output "(.*)"/g)].map(([, line]) => line.replace(/\$\(\[char\](\d+)\)/g, (_, n) => String.fromCharCode(Number(n))));
  expect(lines).toEqual([`${text['mark.red']} ${text['win.managed.locked']}`, text['verdict.fail']]);
});

it("R2.11 messages are centralized and the obsolete globbing comment is gone", async () => {
  const source = await fs.readFile(macFile, "utf8");
  expect(source).not.toContain("Disable globbing");
  // Unicode escapes keep Hebrew source text exclusively in messages-he.json.
  for (const id of ['win.virt.ok', 'win.virt.off', 'win.virt.unknown']) {
    expect(text[id]).not.toContain('\u05de\u05d7\u05e9\u05d1 \u05d5\u05d9\u05e8\u05d8\u05d5\u05d0\u05dc\u05d9');
    expect(text[id]).toContain('\u05e9\u05d4\u05d1\u05d5\u05e8\u05d3 \u05e6\u05e8\u05d9\u05da');
  }
  expect(text['win.sandbox_user.fail']).toContain('\u05de\u05e6\u05d1 \u05d4\u05d4\u05d2\u05d1\u05dc\u05d4 \u05e9\u05dc Claude Code');
  expect(text['net.untrusted']).toContain('\u05d0\u05d5 \u05e9\u05d4\u05e9\u05e2\u05d5\u05df \u05d1\u05de\u05d7\u05e9\u05d1 \u05dc\u05d0 \u05de\u05db\u05d5\u05d5\u05df');
});

describe.skipIf(powershells.length === 0)("R2 Windows behavior (requires PowerShell)", { timeout: 30000 }, () => {
  for (const shell of powershells.length ? powershells : ["powershell"]) {
    it(`${shell}: R2.5 policy codes get their own red line`, async () => {
      const r = await ps(shell, `
function Invoke-Native { return @{ Started=$false; StartError=$script:Failure; Code=$null } }
function Test-Path { return $true }
function Join-Path($root, $child) { return $child }
$Facts['platform'] = 'windows'
foreach ($script:Failure in @(5, 1260, 4551, 2, 193, 0)) {
  $Facts.Remove('wsl_launch'); Probe-Wsl $true; Write-Line ([string]$Facts['wsl_launch'])
}
$Facts['wsl_launch'] = 'policy'; [void](Evaluate)
`);
      expect(r.stdout.replace(/\r/g, "")).toMatch(/^blocked\npolicy\npolicy\n\n\n\n/);
      expect(r.stdout).toContain(`${text['mark.red']} ${text['win.wsl.policy']}`);
      expect(r.stdout).toContain('code=CHECK_RED');
    });
    it(`${shell}: R2.6 runspace startup failure keeps Windows and yellow unknowns`, async () => {
      const source = await fs.readFile(winFile, "utf8");
      const file = path.join(await dir(), 'failed-runspace.ps1');
      await fs.writeFile(file, "$env:OS = 'Windows_NT'\n" + source.replace('$worker = [PowerShell]::Create()', "throw 'runspace unavailable'"));
      const r = await exec(shell, ['-NoProfile', '-File', file], { timeout: 10000 });
      expect(r.stderr).toBe('');
      expect(r.stdout).toContain(text['check.platform_windows']);
      expect(r.stdout).toContain(`${text['mark.yellow']} ${text['win.version.unknown']}`);
      expect(r.stdout).not.toContain(text['check.wrong_platform_windows']);
      expect(r.stdout).toContain('code=CHECK_NOTES');
    });
    it(`${shell}: R2.9 constrained language prints the fixed failure without .NET`, async () => {
      const file = path.join(await dir(), 'locked.ps1');
      await fs.writeFile(file, "[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false\n$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n" + await fs.readFile(winFile, 'utf8'));
      const r = await exec(shell, ['-NoProfile', '-File', file]).catch(e => { if (e.code !== 20) throw e; return e; });
      expect(r.stderr).toBe('');
      expect(r.stdout.replace(/\r/g, '')).toBe(`${text['mark.red']} ${text['win.managed.locked']}\n${text['verdict.fail']}\n@@board step=check status=fail code=CHECK_LOCKED\n`);
    });
    it.skipIf(process.platform !== 'win32')(`${shell}: R2.3 literal percent and exclamation paths execute unchanged`, async () => {
      const folder = path.join(await dir(), '%USERNAME% !literal!');
      await fs.mkdir(folder);
      const file = path.join(folder, 'claude.cmd');
      await fs.writeFile(file, '@echo off\r\necho PATH_OK %1\r\n');
      const r = await ps(shell, `$env:literal='WRONG'; $r = Invoke-Native ${quote(file)} '--version' 5000; Write-Line $r.Text; Write-Line ([string]$r.Code)`);
      expect(r.stderr).toBe('');
      expect(r.stdout.replace(/\r/g, '')).toBe('PATH_OK --version\n\n0\n');
    });
    it.skipIf(process.platform !== 'win32').each([false, true])(`${shell}: R2.4 kills descendants when parent exits early=%s`, async early => {
      const folder = await dir();
      const child = path.join(folder, 'child.ps1');
      const pidFile = path.join(folder, 'child.pid');
      const parent = path.join(folder, 'parent.cmd');
      await fs.writeFile(child, `[IO.File]::WriteAllText(${quote(pidFile)}, [string]$PID); Start-Sleep -Seconds 90`);
      await fs.writeFile(parent, `@echo off\r\nstart "" /b powershell.exe -NoProfile -File "${child}"\r\npowershell.exe -NoProfile -Command "while (!(Test-Path -LiteralPath '${pidFile}')) { Start-Sleep -Milliseconds 20 }"\r\n${early ? 'exit /b 0' : 'powershell.exe -NoProfile -Command "Start-Sleep -Seconds 90"'}\r\n`);
      const r = await ps(shell, `
$clock = [Diagnostics.Stopwatch]::StartNew()
$r = Invoke-Native ${quote(parent)} '' 4000
Write-Line ([string]($clock.ElapsedMilliseconds -lt 8000))
if (!(Test-Path -LiteralPath ${quote(pidFile)})) { throw 'child did not start' }
$childId = [int][IO.File]::ReadAllText(${quote(pidFile)})
$childProcess = Get-Process -Id $childId -ErrorAction SilentlyContinue
if ($null -ne $childProcess) { [void]$childProcess.WaitForExit(2000) }
try { Write-Line ([string]($null -eq $childProcess -or $childProcess.HasExited)) }
finally { if ($null -ne $childProcess -and !$childProcess.HasExited) { Stop-Process -Id $childId -Force } }
`);
      expect(r.stderr).toBe('');
      expect(r.stdout.replace(/\r/g, '')).toBe('True\nTrue\n');
    });
  }
});
