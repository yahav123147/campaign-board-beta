import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { powershells } from "./shells";
import messages from "../../install/messages-he.json";

const exec = promisify(execFile);
const library = path.resolve("install/windows/lib/native.ps1");
const temporary: string[] = [];
const hebrew = "\u05e9\u05dc\u05d5\u05dd";
const fake = `const fs = require('node:fs');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE;
if (args.includes('grandchild')) {
  fs.writeFileSync(process.env.GRANDCHILD_PID, String(process.pid));
  setInterval(() => {}, 1000);
} else if (mode === 'tree' || mode === 'pipe-holder') {
  // Windows must bypass libuv's own kill-on-close Job to exercise the board Job.
  const child = spawn(process.execPath, [__filename, 'grandchild'], { stdio: 'inherit', detached: process.platform === 'win32' });
  child.on('error', error => { throw error; });
  const ready = setInterval(() => {
    if (!fs.existsSync(process.env.GRANDCHILD_PID)) return;
    clearInterval(ready);
    fs.writeFileSync(process.env.CHILD_PID, String(process.pid));
    if (mode === 'pipe-holder') process.exit(0);
    setInterval(() => {}, 1000);
  }, 10);
} else if (mode === 'unread-input') {
  process.exit(7);
} else if (mode === 'blocked-input') {
  setInterval(() => {}, 1000);
} else {
  const chunks = [];
  process.stdin.on('data', chunk => chunks.push(chunk));
  process.stdin.on('end', () => {
    fs.appendFileSync(process.env.RECORD, JSON.stringify({args, bytes: Buffer.concat(chunks).toString('base64'), utf8: process.env.WSL_UTF8, wslenv: process.env.WSLENV, cwd: process.cwd()}) + '\\n');
    if (args.includes('/usr/bin/getent')) process.stdout.write(process.env.PASSWD || 'dana:x:1000:1000::/home/dana:/bin/bash\\n');
    else if (mode === 'exact-cap') {
      const terminal = '\\n@@board step=node status=ok code=NODE_OK\\n';
      const payload = Buffer.concat([Buffer.from('x'.repeat(65536 - Buffer.byteLength(terminal) - 1) + terminal), Buffer.from([0xc2])]);
      if (payload.length !== 65536) throw new Error('bad exact-cap fixture');
      process.stdout.write(payload);
    }
    else if (mode === 'flood') { process.stdout.write('x'.repeat(2 * 1024 * 1024)); process.stderr.write('y'.repeat(2 * 1024 * 1024)); }
    else if (mode === 'utf8-flood') { process.stdout.write(Buffer.from(process.env.PAYLOAD, 'base64').toString().repeat(65536)); process.stderr.write(Buffer.alloc(65536, 255)); }
    else { process.stdout.write(Buffer.from(process.env.PAYLOAD, 'base64')); process.stderr.write(Buffer.from(process.env.PAYLOAD, 'base64')); }
    process.exitCode = Number(process.env.FAKE_EXIT || 0);
  });
}
`;
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "board-native-"));
  temporary.push(dir);
  await fs.writeFile(path.join(dir, "fake.cjs"), fake);
  const workerEnv = { CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_WSL_EXE: process.execPath,
    CAMPAIGN_BOARD_WSL_PREFIX: "fake.cjs", NATIVE_LIBRARY: library, NODE_EXE: process.execPath,
    RESULT: path.join(dir, "result.json"), RECORD: path.join(dir, "record.jsonl"),
    CHILD_PID: path.join(dir, "child.pid"), GRANDCHILD_PID: path.join(dir, "grandchild.pid"),
    PAYLOAD: Buffer.from(hebrew).toString("base64"), FIXTURE_DIR: dir, WSLENV: "INHERITED/p" };
  return { dir, workerEnv, env: { ...process.env, ...workerEnv } };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
// Shared by descendant discovery and the fake-candidate regression below.
const workerChildIdentity = `function Test-WorkerChildIdentity {
    param($Parent, $Child, $Candidate, [datetime]$ParentStarted)
    if ($Parent.HasExited) { return $false }
    $created = if ($Candidate.CreationDate -is [datetime]) {
        $Candidate.CreationDate
    } else {
        [Management.ManagementDateTimeConverter]::ToDateTime([string]$Candidate.CreationDate)
    }
    $started = $Child.StartTime
    return ($started -ge $ParentStarted -and [Math]::Abs(($started.ToUniversalTime() - $created.ToUniversalTime()).TotalSeconds) -le 1)
}`;
// The launcher bounds the wait and owns cleanup through its retained handle.
async function detachedResult(launched: Promise<{ error: unknown }>, dir: string) {
  const launch = await launched;
  const result = await fs.readFile(path.join(dir, "result.json"), "utf8").catch(() => null);
  const errorText = await fs.readFile(path.join(dir, "worker-error.txt"), "utf8").catch(() => null);
  const pid = await fs.readFile(path.join(dir, "worker.pid"), "utf8").catch(() => "PID unavailable");
  const exitCode = await fs.readFile(path.join(dir, "worker-exit.txt"), "utf8").catch(() => "unavailable");
  const read = (name: string) => fs.readFile(path.join(dir, name), "utf8").catch(() => null);
  const [timedOut, handleError, cleanupError] = await Promise.all([
    read("worker-timedout.txt"), read("worker-handle-error.txt"), read("worker-cleanup-error.txt"),
  ]);
  if (result !== null && exitCode.trim() === "0" && errorText === null && launch.error == null &&
      timedOut === null && handleError === null && cleanupError === null) return JSON.parse(result);
  const errors = [errorText, launch.error, timedOut, handleError, cleanupError].filter(value => value != null);
  throw new Error(`Detached worker ${pid}: exit code ${exitCode}\n${errors.length ? errors.join("\n") : "No worker error file."}`);
}
type DetachedVariant = { name: string; createFlags: number; mode: "control" | "command" | "file" | "wscript"; showWindow?: number };
const detachedVariants: DetachedVariant[] = [
  { name: "CONTROL: DETACHED_PROCESS cmd.exe", createFlags: 8, mode: "control" },
  { name: "DETACHED_PROCESS -Command", createFlags: 8, mode: "command" },
  { name: "CREATE_NEW_CONSOLE -File", createFlags: 16, mode: "file" },
  { name: "CREATE_NEW_CONSOLE + ShowWindow=0 -File", createFlags: 16, showWindow: 0, mode: "file" },
  { name: "DETACHED_PROCESS wscript.exe", createFlags: 8, mode: "wscript" },
  { name: "DETACHED_PROCESS -File", createFlags: 8, mode: "file" },
];
async function run(shell: string, f: Fixture, body: string, extra = {}, detached?: { variant: DetachedVariant; minimal?: boolean }) {
  const script = path.join(f.dir, "harness.ps1");
  const bootstrap = detached ? `$config = ConvertFrom-Json ([IO.File]::ReadAllText($args[0], [Text.Encoding]::UTF8))
foreach ($entry in $config.Environment.PSObject.Properties) { [Environment]::SetEnvironmentVariable($entry.Name, [string]$entry.Value, 'Process') }
[Environment]::CurrentDirectory = $config.WorkingDirectory
Set-Location -LiteralPath $config.WorkingDirectory` : '[Console]::InputEncoding = [Text.Encoding]::UTF8';
  const workerBody = `. $env:NATIVE_LIBRARY
$value = & {
${body}
}
[IO.File]::WriteAllText($env:RESULT, (ConvertTo-Json -InputObject $value -Depth 20 -Compress), (New-Object Text.UTF8Encoding $false))`;
  const guardedBody = detached ? `try {
${bootstrap}
${workerBody}
} catch {
    [IO.File]::WriteAllText($config.ErrorFile, ($_ | Out-String), (New-Object Text.UTF8Encoding $false))
    exit 1
}
exit 0` : `${bootstrap}\n${workerBody}`;
  const markerLine = "[IO.File]::WriteAllText($args[1], 'started ' + $PSVersionTable.PSVersion)\n";
  const source = detached?.minimal ? markerLine : `${detached ? markerLine : ""}$ErrorActionPreference = 'Stop'\nSet-StrictMode -Version 2\n${guardedBody}\n`;
  expect(source).toMatch(/^[\x00-\x7f]*$/);
  await fs.writeFile(script, source);
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script];
  const options = { cwd: f.dir, env: { ...f.env, ...extra } };
  if (detached) {
    // Win32_Process.Create uses the user's default environment, not the caller's.
    // The worker receives ASCII config and marker paths; test data travels as JSON.
    const config = path.join(f.dir, "worker.json");
    expect(config).toMatch(/^[\x00-\x7f]+$/);
    const marker = path.join(f.dir, detached.variant.mode === "control" ? "worker started.txt" : "worker-started.txt");
    const waitMs = detached.minimal ? 10000 : 20000;
    // Include CIM discovery, descendant cleanup and launcher startup overhead.
    const launcherTimeoutMs = waitMs + 25000;
    expect(marker).toMatch(/^[\x00-\x7f]+$/);
    const errorFile = path.join(f.dir, "worker-error.txt");
    const pidFile = path.join(f.dir, "worker.pid");
    const exitFile = path.join(f.dir, "worker-exit.txt");
    await fs.writeFile(config, JSON.stringify({ ErrorFile: errorFile, Environment: { ...f.workerEnv, ...extra }, WorkingDirectory: f.dir }));
    const launcher = path.join(f.dir, "launch.ps1");
    const launcherSource = `$ErrorActionPreference = 'Stop'
. $env:NATIVE_LIBRARY
$startup = Get-CimClass -ClassName Win32_ProcessStartup | New-CimInstance -ClientOnly -Property @{ CreateFlags = [uint32]${detached.variant.createFlags}${detached.variant.showWindow === 0 ? "; ShowWindow = [uint16]0" : ""} }
$command = (@((Get-Process -Id $PID).Path, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $env:WORKER_SCRIPT, $env:WORKER_CONFIG, $env:WORKER_MARKER) | ForEach-Object { ConvertTo-WindowsArgument $_ }) -join ' '
${detached.variant.mode === "command" ? `# Quote PowerShell literals separately from Windows command-line arguments.
$markerLiteral = "'" + $env:WORKER_MARKER.Replace("'", "''") + "'"
$scriptLiteral = "'" + $env:WORKER_SCRIPT.Replace("'", "''") + "'"
$configLiteral = "'" + $env:WORKER_CONFIG.Replace("'", "''") + "'"
$expression = ${detached.minimal ? `'[IO.File]::WriteAllText(' + $markerLiteral + ",'started')"` : `"& " + $scriptLiteral + ' ' + $configLiteral + ' ' + $markerLiteral`}
$command = (@((Get-Process -Id $PID).Path, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', $expression) | ForEach-Object { ConvertTo-WindowsArgument $_ }) -join ' '
` : ""}${detached.variant.mode === "wscript" ? `$vbs = Join-Path $env:FIXTURE_DIR 'launcher.vbs'
[IO.File]::WriteAllText((Join-Path $env:FIXTURE_DIR 'powershell-command.txt'), $command)
$vbsSource = 'Option Explicit' + [Environment]::NewLine + 'WScript.Quit CreateObject("WScript.Shell").Run("' + $command.Replace('"', '""') + '", 0, True)' + [Environment]::NewLine
[IO.File]::WriteAllText($vbs, $vbsSource, [Text.Encoding]::ASCII)
$command = (ConvertTo-WindowsArgument (Join-Path $env:SystemRoot 'System32\\wscript.exe')) + ' //B //Nologo ' + (ConvertTo-WindowsArgument $vbs)
` : ""}${detached.variant.mode === "control" ? `# cmd uses its own quoting rules for the redirection target.
$command = (ConvertTo-WindowsArgument (Join-Path $env:SystemRoot 'System32\\cmd.exe')) + ' /d /c echo started> "worker started.txt"'
` : ""}[IO.File]::WriteAllText((Join-Path $env:FIXTURE_DIR 'worker-command.txt'), $command)
$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $command; CurrentDirectory = $env:FIXTURE_DIR; ProcessStartupInformation = $startup }
if ($created.ReturnValue -ne 0) { throw ('Worker creation failed: ' + $created.ReturnValue) }
$worker = $null
try {
    $worker = [Diagnostics.Process]::GetProcessById([int]$created.ProcessId)
    # Open the handle while the worker is alive so ExitCode survives its exit.
    $null = $worker.Handle
} catch {
    [IO.File]::WriteAllText((Join-Path $env:FIXTURE_DIR 'worker-handle-error.txt'), ($_ | Out-String))
    if ($null -ne $worker) { $worker.Dispose(); $worker = $null }
}
[IO.File]::WriteAllText($env:WORKER_PID_FILE, [string]$created.ProcessId)
if ($null -ne $worker) {
    try {
        if (!$worker.WaitForExit(${waitMs})) {
            [IO.File]::WriteAllText((Join-Path $env:FIXTURE_DIR 'worker-timedout.txt'), 'Worker exceeded ${waitMs / 1000} seconds; terminating with retained handle')
${detached.variant.mode === "wscript" ? `            # Discover descendants while the wrapper is alive and its handle is held.
            $descendants = New-Object 'System.Collections.Generic.List[System.Diagnostics.Process]'
            $cleanupFile = Join-Path $env:FIXTURE_DIR 'worker-cleanup-error.txt'
${workerChildIdentity}
            function Add-WorkerChildren {
                param([Diagnostics.Process]$Parent, [int]$Depth)
                try {
                    if ($Parent.HasExited) { return }
                    $parentStarted = $Parent.StartTime
                    $children = @(Get-CimInstance Win32_Process -Filter ("ParentProcessId=" + $Parent.Id) -OperationTimeoutSec 3)
                    foreach ($candidate in $children) {
                        $child = $null
                        try {
                            if ($Parent.HasExited) { break }
                            $child = [Diagnostics.Process]::GetProcessById([int]$candidate.ProcessId)
                            $null = $child.Handle
                            if (!(Test-WorkerChildIdentity $Parent $child $candidate $parentStarted)) { continue }
                            if ($Depth -gt 1) { Add-WorkerChildren $child ($Depth - 1) }
                            # Postorder keeps grandchildren ahead of their parents.
                            $descendants.Add($child)
                            $child = $null
                        } catch {
                            [IO.File]::AppendAllText($cleanupFile, ($_ | Out-String))
                        } finally {
                            if ($null -ne $child) {
                                try { $child.Dispose() } catch { [IO.File]::AppendAllText($cleanupFile, ($_ | Out-String)) }
                            }
                        }
                    }
                } catch {
                    [IO.File]::AppendAllText($cleanupFile, ($_ | Out-String))
                }
            }
            Add-WorkerChildren $worker 2
            foreach ($child in $descendants) {
                try {
                    try { $child.Kill() } catch { if (!$child.HasExited) { throw } }
                } catch { [IO.File]::AppendAllText($cleanupFile, ($_ | Out-String)) }
            }
            # All descendants share one five-second wait budget after Kill.
            $cleanupClock = [Diagnostics.Stopwatch]::StartNew()
            foreach ($child in $descendants) {
                try {
                    $remaining = [int][Math]::Max(0, 5000 - $cleanupClock.ElapsedMilliseconds)
                    if (!$child.WaitForExit($remaining)) { throw ('Child did not exit after timeout: ' + $child.Id) }
                } catch {
                    [IO.File]::AppendAllText($cleanupFile, ($_ | Out-String))
                } finally {
                    try { $child.Dispose() } catch { [IO.File]::AppendAllText($cleanupFile, ($_ | Out-String)) }
                }
            }
` : ""}            # Use the retained handle, never a PID that could have been reused.
            try { $worker.Kill() } catch { if (!$worker.HasExited) { throw } }
            if (!$worker.WaitForExit(5000)) { throw 'Worker did not exit after timeout' }
        }
        [IO.File]::WriteAllText($env:WORKER_EXIT_FILE, [string]$worker.ExitCode)
    } catch {
        [IO.File]::AppendAllText((Join-Path $env:FIXTURE_DIR 'worker-cleanup-error.txt'), ($_ | Out-String))
        throw
    } finally {
        try { $worker.Dispose() } catch {
            [IO.File]::AppendAllText((Join-Path $env:FIXTURE_DIR 'worker-cleanup-error.txt'), ($_ | Out-String))
            throw
        }
    }
}
`;
    expect(launcherSource).toMatch(/^[\x00-\x7f]*$/);
    await fs.writeFile(launcher, launcherSource);
    const launched = exec(shell, [...args.slice(0, -1), launcher], { ...options, env: { ...options.env, WORKER_SCRIPT: script, WORKER_CONFIG: config, WORKER_MARKER: marker, WORKER_PID_FILE: pidFile, WORKER_EXIT_FILE: exitFile }, timeout: launcherTimeoutMs }).then(
      result => ({ result, error: null }), async error => {
        await fs.writeFile(path.join(f.dir, "launcher-error.txt"), error instanceof Error ? error.message : String(error));
        return { result: null, error };
      },
    );
    if (detached.minimal) {
      const launch = await launched;
      if (launch.error) throw launch.error;
      return null;
    }
    return detachedResult(launched, f.dir);
  } else {
    const result = await exec(shell, args, { ...options, timeout: 25000, maxBuffer: 8 * 1024 * 1024 });
    expect(result.stderr).toBe(""); expect(result.stdout).toBe("");
  }
  return JSON.parse(await fs.readFile(f.env.RESULT, "utf8"));
}
async function records(f: Fixture) {
  return (await fs.readFile(f.env.RECORD, "utf8")).trim().split("\n").map(line => JSON.parse(line));
}
async function detachedProbe(shell: string, variant: DetachedVariant, minimal: boolean) {
  const f = await fixture();
  const started = Date.now();
  let diagnostic: string | null = null;
  let byteTransferExact = false;
  try {
    const result = await run(shell, f, "Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs') -Stdin ([Convert]::FromBase64String($env:PAYLOAD)); Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs')", {}, { variant, minimal });
    if (variant.mode === "control") {
      expect((await fs.readFile(path.join(f.dir, "worker started.txt"), "utf8")).trim()).toBe("started");
    }
    if (!minimal) {
      expect(result).toEqual([
        expect.objectContaining({ ExitCode: 0, Stdout: hebrew, Stderr: hebrew }),
        expect.objectContaining({ ExitCode: 0, Stdout: hebrew, Stderr: hebrew }),
      ]);
      expect((await records(f)).map(call => call.bytes)).toEqual([f.env.PAYLOAD, ""]);
      byteTransferExact = true;
    }
  } catch (error) {
    diagnostic = error instanceof Error ? error.message : String(error);
  }
  const elapsedMs = Date.now() - started;
  // Read only after the launcher's bounded wait, including final error writes.
  const read = (name: string) => fs.readFile(path.join(f.dir, name), "utf8").catch(() => null);
  const [marker, result, errorText, exitCode, launcherError, timeoutText, handleError, cleanupError, commandLine, powershellCommandLine] = await Promise.all([
    read(variant.mode === "control" ? "worker started.txt" : "worker-started.txt"), read("result.json"), read("worker-error.txt"), read("worker-exit.txt"),
    read("launcher-error.txt"), read("worker-timedout.txt"), read("worker-handle-error.txt"), read("worker-cleanup-error.txt"),
    read("worker-command.txt"), read("powershell-command.txt"),
  ]);
  return { markerPresent: marker !== null, marker, resultPresent: result !== null,
    errorText, exitCode: exitCode === null ? "unavailable" : Number(exitCode), elapsedMs,
    launcherError, timedOut: timeoutText !== null, handleError, cleanupError,
    diagnostic, byteTransferExact, commandLine, powershellCommandLine,
    working: byteTransferExact && exitCode?.trim() === "0" && errorText === null && launcherError === null &&
      timeoutText === null && handleError === null && cleanupError === null && diagnostic === null };
}
async function detachedMatrix(shell: string) {
  const variants = [];
  for (const variant of detachedVariants) {
    const minimal = await detachedProbe(shell, variant, true);
    const full = variant.mode === "control" ? null : await detachedProbe(shell, variant, false);
    const row = { variant, minimal, full };
    variants.push(row);
    console.log(JSON.stringify({ shell, ...row }));
  }
  const evidence = { shell, variants };
  console.log(JSON.stringify(evidence));
  return evidence;
}
afterEach(async () => {
  await Promise.all(temporary.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("detached worker completion monitor", () => {
  it.each([
    { name: "launcher failure", file: null, text: "launcher failed", exit: "0" },
    { name: "worker error", file: "worker-error.txt", text: "worker failed", exit: "0" },
    { name: "empty worker error", file: "worker-error.txt", text: "", exit: "0" },
    { name: "nonzero exit", file: null, text: null, exit: "17" },
    { name: "missing exit", file: null, text: null, exit: null },
    { name: "timeout", file: "worker-timedout.txt", text: "worker timed out", exit: "0" },
    { name: "handle failure", file: "worker-handle-error.txt", text: "handle failed", exit: "0" },
    { name: "cleanup failure", file: "worker-cleanup-error.txt", text: "cleanup failed", exit: "0" },
  ])("does not let a result mask $name", async test => {
    const f = await fixture();
    await fs.writeFile(f.env.RESULT, '{"ok":true}');
    if (test.exit !== null) await fs.writeFile(path.join(f.dir, "worker-exit.txt"), test.exit);
    if (test.file !== null) await fs.writeFile(path.join(f.dir, test.file), test.text!);
    const error = test.name === "launcher failure" ? new Error(test.text!) : null;
    await expect(detachedResult(Promise.resolve({ error }), f.dir)).rejects.toThrow(test.text || /exit code/);
  });
  it("preserves both worker and launcher cleanup failures", async () => {
    const f = await fixture();
    await fs.writeFile(f.env.RESULT, '{"ok":true}');
    await fs.writeFile(path.join(f.dir, "worker-exit.txt"), "1");
    await fs.writeFile(path.join(f.dir, "worker-error.txt"), "worker failed");
    await expect(detachedResult(Promise.resolve({ error: new Error("launcher cleanup failed") }), f.dir))
      .rejects.toThrow(/worker failed[\s\S]*launcher cleanup failed/);
  });
  it.each(["result", "late error", "partial error", "no files"])("reads files after completion: %s", async schedule => {
    const f = await fixture();
    const errorFile = path.join(f.dir, "worker-error.txt");
    if (schedule === "partial error") await fs.writeFile(errorFile, "first line");
    let complete!: (value: { error: null }) => void;
    const launched = new Promise<{ error: null }>(resolve => { complete = resolve; });
    const read = vi.spyOn(fs, "readFile");
    const kill = vi.spyOn(process, "kill").mockImplementation(() => { throw new Error("Worker already exited; PID reused"); });
    try {
      const pending = detachedResult(launched, f.dir);
      // Attach rejection handling before releasing completion.
      const outcome = pending.then(value => ({ value, error: null }), error => ({ value: null, error }));
      await new Promise(resolve => setImmediate(resolve));
      expect(read).not.toHaveBeenCalled();
      // Simulate the worker writing and exiting after an earlier absent-file
      // check, or finishing an error file just before the launcher completes.
      if (schedule === "result") await fs.writeFile(f.env.RESULT, '{"ok":true}');
      if (schedule.includes("error")) await fs.writeFile(errorFile, "first line\nlate diagnostic\n");
      await fs.writeFile(path.join(f.dir, "worker.pid"), "12345");
      await fs.writeFile(path.join(f.dir, "worker-exit.txt"), schedule === "result" ? "0" : "17");
      complete({ error: null });
      const finished = await outcome;
      if (schedule === "result") expect(finished).toEqual({ value: { ok: true }, error: null });
      else expect(finished.error.message).toBe(`Detached worker 12345: exit code 17\n${schedule.includes("error") ? "first line\nlate diagnostic\n" : "No worker error file."}`);
      expect(kill).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      kill.mockRestore();
    }
  });
});

describe.skipIf(powershells.length === 0)("native helpers (requires PowerShell)", () => {
  for (const shell of powershells.length ? powershells : ["powershell"]) {
    describe(shell, { timeout: 30000 }, () => {
      it("skips reused child PIDs and children whose parent exited after handle acquisition", async () => {
        const f = await fixture();
        expect(await run(shell, f, `
${workerChildIdentity}
$created = [datetime]'2026-01-01T12:00:00Z'
$parentStarted = $created.AddSeconds(-10)
$parent = [pscustomobject]@{ HasExited = $false }
$candidates = @(
    [pscustomobject]@{ ProcessId = 41; CreationDate = $created },
    [pscustomobject]@{ ProcessId = 42; CreationDate = $created },
    [pscustomobject]@{ ProcessId = 43; CreationDate = $created },
    [pscustomobject]@{ ProcessId = 44; CreationDate = $created },
    [pscustomobject]@{ ProcessId = 45; CreationDate = $parentStarted.AddSeconds(-1) }
)
# Fake retained handles: PID 42 now belongs to a newer process.
$handles = @{
    41 = [pscustomobject]@{ StartTime = $created }
    42 = [pscustomobject]@{ StartTime = $created.AddSeconds(2) }
    43 = [pscustomobject]@{ StartTime = $created.AddSeconds(1) }
    44 = [pscustomobject]@{ StartTime = $created.AddMilliseconds(-1001) }
    45 = [pscustomobject]@{ StartTime = $parentStarted.AddSeconds(-1) }
}
$matched = @(foreach ($candidate in $candidates) {
    if (Test-WorkerChildIdentity $parent $handles[$candidate.ProcessId] $candidate $parentStarted) { $candidate.ProcessId }
})
$parent.HasExited = $true
@{ Matched = $matched; ExitedParentMatched = (Test-WorkerChildIdentity $parent $handles[41] $candidates[0] $parentStarted) }
`)).toEqual({ Matched: [41, 43], ExitedParentMatched: false });
      });
      it("dot-sources without output, state changes or loading native types", async () => {
        const f = await fixture();
        expect(await run(shell, f, "@{ JobLoaded = ($null -ne ('BoardInstallNativeV2' -as [type])); Cache = ($null -ne (Get-Variable BoardMessages -Scope Script -ErrorAction SilentlyContinue)) }")).toEqual({ JobLoaded: false, Cache: false });
      });
      it("uses exact WSL argv, resolves the home as root, and transfers raw UTF-8", async () => {
        const f = await fixture();
        const result = await run(shell, f, "Invoke-Wsl -User dana -Arguments @('/usr/bin/cat') -Stdin ([Convert]::FromBase64String($env:PAYLOAD))");
        expect(result).toMatchObject({ ExitCode: 0, Stdout: hebrew, Stderr: hebrew, TimedOut: false, StdoutTruncated: false, StderrTruncated: false });
        const calls = await records(f);
        expect(calls.map(call => call.args)).toEqual([
          ["-d", "Ubuntu-24.04", "-u", "root", "--exec", "/usr/bin/getent", "passwd", "dana"],
          ["-d", "Ubuntu-24.04", "-u", "dana", "--cd", "/home/dana", "--exec", "/usr/bin/cat"],
        ]);
        expect(calls[0].bytes).toBe(""); expect(calls[1].bytes).toBe(f.env.PAYLOAD);
        expect(calls.every(call => call.utf8 === "1" && call.wslenv === "")).toBe(true);
      });
      // Cache evidence, not fixture paths: afterEach removes the worker files.
      let matrixPromise: ReturnType<typeof detachedMatrix> | undefined;
      const matrix = () => matrixPromise ??= detachedMatrix(shell);
      it.skipIf(process.platform !== "win32")("transfers bytes from a worker without a console", async () => {
        const evidence = await matrix();
        // Passing on any variant is temporary until the start method is chosen.
        // windows-latest has no Windows Terminal default terminal: a pass proves
        // the script runs, not that no window appears.
        expect(evidence.variants.some(row => row.full?.working), JSON.stringify(evidence)).toBe(true);
      }, 500000); // Six minimal probes at 35 s + five full probes at 45 s = 435 s, plus overhead.
      it.skipIf(process.platform !== "win32")("reports detached worker errors and exit codes", async ctx => {
        const evidence = await matrix();
        const working = evidence.variants.find(row => row.full?.working);
        if (!working) {
          const message = "Skipping detached worker error probe: no variant completed the full harness with exact bytes.";
          console.log(message);
          ctx.skip(message);
          return;
        }
        const f = await fixture();
        await expect(run(shell, f, "throw 'DETACHED_WORKER_TEST_FAILURE'", {}, { variant: working.variant }), JSON.stringify(evidence)).rejects.toThrow(/exit code (?:1|unavailable)[\s\S]*DETACHED_WORKER_TEST_FAILURE/);
      }, 550000); // Matrix (435 s) + full error probe (45 s), plus overhead.
      it.skipIf(process.platform !== "win32")("ignores Job failure hooks outside test mode", async () => {
        const f = await fixture();
        expect(await run(shell, f, "Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs') -Stdin ([Convert]::FromBase64String($env:PAYLOAD))", { CAMPAIGN_BOARD_TEST: "0", CAMPAIGN_BOARD_NATIVE_NO_JOB: "1" })).toMatchObject({ ExitCode: 0 });
        expect((await records(f))[0].bytes).toBe(f.env.PAYLOAD);
      });
      it.skipIf(process.platform !== "win32")("releases pipe and process handles after repeated calls", async () => {
        const f = await fixture();
        const result = await run(shell, f, "$first = Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs'); $self = [Diagnostics.Process]::GetCurrentProcess(); $before = $self.HandleCount; for ($i = 0; $i -lt 20; $i++) { $last = Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs') }; $self.Refresh(); @{ Growth = ($self.HandleCount - $before); Last = $last.ExitCode }; $self.Dispose()");
        expect(result.Last).toBe(0);
        expect(result.Growth).toBeLessThan(20);
      });
      it("sends answers to the fixed receiver with an explicit home", async () => {
        const f = await fixture();
        await run(shell, f, "Send-WslInput -User dana -Home /home/dana -Kind answers -Bytes ([Convert]::FromBase64String($env:PAYLOAD))");
        expect((await records(f))[0]).toMatchObject({ args: ["-d", "Ubuntu-24.04", "-u", "dana", "--cd", "/home/dana", "--exec", "/usr/bin/bash", "--norc", "/home/dana/campaign-board/install/wsl/receive.sh", "answers"], bytes: f.env.PAYLOAD });
      });
      it.each(["has space", "\u05d3\u05e0\u05d4", "x;y", "x\ny", "x\n", "", 'a"b', "a\\b", "$(echo)"])("refuses non-token %j before starting any child", async token => {
        const f = await fixture();
        const result = await run(shell, f, "try { Invoke-Wsl -User dana -Arguments @('/usr/bin/echo', $env:BAD_TOKEN); 'started' } catch { 'refused' }", { BAD_TOKEN: token });
        expect(result).toBe("refused");
        await expect(fs.stat(f.env.RECORD)).rejects.toMatchObject({ code: "ENOENT" });
      });
      it.each(["Dana", "-root", "x y", "a".repeat(33), "dana\n"])("refuses invalid user %j", async user => {
        const f = await fixture();
        expect(await run(shell, f, "try { Invoke-Wsl -User $env:BAD_USER -Arguments @('/usr/bin/true'); 'started' } catch { 'refused' }", { BAD_USER: user })).toBe("refused");
        await expect(fs.stat(f.env.RECORD)).rejects.toMatchObject({ code: "ENOENT" });
      });
      it("validates direct native arguments before starting anything", async () => {
        const f = await fixture();
        expect(await run(shell, f, "try { Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs', 'has space'); 'started' } catch { 'refused' }")).toBe("refused");
        await expect(fs.stat(f.env.RECORD)).rejects.toMatchObject({ code: "ENOENT" });
      });
      it.each(["other", "ANSWERS"])("refuses receiver kind %j before starting anything", async kind => {
        const f = await fixture();
        expect(await run(shell, f, "try { Send-WslInput -User dana -Home /home/dana -Kind $env:BAD_KIND -Bytes ([byte[]]@()); 'started' } catch { 'refused' }", { BAD_KIND: kind })).toBe("refused");
        await expect(fs.stat(f.env.RECORD)).rejects.toMatchObject({ code: "ENOENT" });
      });
      it.each(["/home/dana", "/home/has space", "/home/\u05d3\u05e0\u05d4", "/home/../dana", "relative", "/home/dana\n"])("validates account home %j", async home => {
        const f = await fixture();
        const result = await run(shell, f, "Resolve-WslHome -User dana", { PASSWD: `dana:x:1000:1000::${home}:/bin/bash\n` });
        expect(result).toMatchObject(home === "/home/dana" ? { Success: true, Home: home } : { Success: false, Code: "HOME_INVALID" });
      });
      it("rejects a failed getent even with plausible output", async () => {
        const f = await fixture();
        expect(await run(shell, f, "Resolve-WslHome -User dana", { FAKE_EXIT: "2" })).toMatchObject({ Success: false, Code: "HOME_INVALID" });
      });
      it("passes every safe native token through without quotes", async () => {
        const f = await fixture();
        const values = ["--install", "-d", "Ubuntu-24.04", "--no-launch", "--status", "-u", "--exec", "--cd", "/home/board", "WSL_UTF8=1", "C:/Windows/System32/wsl.exe", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:/=@+,-"];
        expect(await run(shell, f, "$items = ConvertFrom-Json $env:QUOTE_VALUES; @($items | ForEach-Object { Test-NativeArguments @($_); ConvertTo-WindowsArgument $_ })", { QUOTE_VALUES: JSON.stringify(values) })).toEqual(values);
      });
      it("quotes Windows backslashes, embedded quotes, empty arguments and trailing slashes", async () => {
        const f = await fixture();
        const values = ["", "token", "has space", "C:\\some path\\", 'a\\"b', 'a"b', "\\\\", "trailing\\", "token\n", "\u212A", "\u00e9"];
        const expected = ['""', 'token', '"has space"', '"C:\\some path\\\\"', '"a\\\\\\"b"', '"a\\"b"', '"\\\\\\\\"', '"trailing\\\\"', '"token\n"', '"\u212A"', '"\u00e9"'];
        expect(await run(shell, f, "$items = ConvertFrom-Json $env:QUOTE_VALUES; @($items | ForEach-Object { ConvertTo-WindowsArgument $_ })", { QUOTE_VALUES: JSON.stringify(values) })).toEqual(expected);
      });
      // Windows PowerShell 5.1 runs on .NET Framework, where Environment.CommandLine
      // is the raw GetCommandLineW text (on .NET Core it is re-pasted argv and
      // would hide quotes), so the recorder is always System32 powershell.exe.
      // Other platforms cannot exercise wsl.exe's Windows command-line parsing.
      it.skipIf(process.platform !== "win32").each([
        { tokens: ["--install", "-d", "Ubuntu-24.04", "--no-launch"] },
        { tokens: ["--status"] },
        { tokens: ["-d", "Ubuntu-24.04", "-u", "board", "--cd", "/home/board", "--exec", "/usr/bin/true"] },
        { tokens: ["--set-version", "Ubuntu-24.04", "2"] },
      ])("passes unquoted raw WSL tokens (requires Windows): $tokens", async ({ tokens }) => {
        const f = await fixture();
        await fs.writeFile(path.join(f.dir, "raw-wsl.ps1"), "[IO.File]::WriteAllText($env:RECORD, [Environment]::CommandLine)\n");
        const result = await run(shell, f, `
$tokens = ConvertFrom-Json $env:WSL_TOKENS
$recorder = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\\v1.0\\powershell.exe'
Invoke-Native -File $recorder -Arguments (@('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'raw-wsl.ps1') + @($tokens))
`, { WSL_TOKENS: JSON.stringify(tokens) });
        expect(result).toMatchObject({ ExitCode: 0, TimedOut: false, Code: null });
        const raw = await fs.readFile(f.env.RECORD, "utf8");
        expect(raw).toContain(` -File raw-wsl.ps1 ${tokens.join(" ")}`);
        // Match WSL's whitespace splitter, which retains quote characters.
        const rawTokens = raw.trim().split(/\s+/);
        expect(rawTokens.slice(-tokens.length)).toEqual(tokens);
      });
      it.skipIf(process.platform !== "win32")("runs real wsl.exe --status without requiring a distro (requires Windows WSL)", async () => {
        const f = await fixture();
        const result = await run(shell, f, `
. (Join-Path (Split-Path $env:NATIVE_LIBRARY) 'entry.ps1')
Invoke-NativeWslCommand -Arguments @('--status')
`, { CAMPAIGN_BOARD_TEST: "0", CAMPAIGN_BOARD_WSL_EXE: "", CAMPAIGN_BOARD_WSL_PREFIX: "" });
        expect(result).toMatchObject({ ExitCode: 0, TimedOut: false, Code: null });
        expect(`${result.Stdout}\n${result.Stderr}`).not.toMatch(/no installed distributions/i);
      });
      it("supports Unicode working directories and reports nonzero exits", async () => {
        const f = await fixture();
        const work = path.join(f.dir, `space '\u05d3\u05e0\u05d4`);
        await fs.mkdir(work); await fs.writeFile(path.join(work, "fake.cjs"), fake);
        const result = await run(shell, f, "Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs') -WorkingDirectory $env:WORK -Environment @{ FAKE_EXIT = '7' }", { WORK: work });
        expect(result).toMatchObject({ ExitCode: 7, TimedOut: false });
        expect(await fs.realpath((await records(f))[0].cwd)).toBe(await fs.realpath(work));
      });
      it("launches executable paths containing spaces", async () => {
        const f = await fixture();
        const folder = path.join(f.dir, "bin with spaces");
        await fs.mkdir(folder);
        const executable = path.join(folder, path.basename(process.execPath));
        if (process.platform === "win32") await fs.copyFile(process.execPath, executable);
        else await fs.symlink(process.execPath, executable);
        expect(await run(shell, f, "Invoke-Native -File $env:SPACED_EXE -Arguments @('fake.cjs', '--status')", { SPACED_EXE: executable }))
          .toMatchObject({ ExitCode: 0, TimedOut: false, Code: null });
        expect((await records(f))[0].args).toEqual(["--status"]);
      });
      it("drains both streams while limiting stored bytes", async () => {
        const f = await fixture();
        const result = await run(shell, f, "Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs')", { FAKE_MODE: "flood" });
        expect(result).toMatchObject({ ExitCode: 0, TimedOut: false });
        expect(result).toMatchObject({ StdoutTruncated: true, StderrTruncated: true });
        expect(Buffer.byteLength(result.Stdout)).toBe(65536); expect(Buffer.byteLength(result.Stderr)).toBe(65536);
      });
      it("caps multibyte and invalid UTF-8 output without cutting characters", async () => {
        const f = await fixture();
        const result = await run(shell, f, "Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs')", { FAKE_MODE: "utf8-flood" });
        expect(result).toMatchObject({ ExitCode: 0, TimedOut: false });
        expect(result.Stdout).toBe(hebrew.repeat(8192));
        expect(Buffer.byteLength(result.Stderr)).toBeLessThanOrEqual(65536);
      });
      it("flushes an incomplete UTF-8 byte at the exact cap and rejects the terminal result", async () => {
        const f = await fixture();
        const result = await run(shell, f, `
. (Join-Path (Split-Path $env:NATIVE_LIBRARY) 'phases.ps1')
$native = Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs')
@{ Native = $native; Parsed = (Convert-PhaseResult $native 'node') }
`, { FAKE_MODE: "exact-cap" });
        expect(result.Native).toMatchObject({ ExitCode: 0, TimedOut: false, StdoutTruncated: true });
        expect(Buffer.byteLength(result.Native.Stdout)).toBeLessThanOrEqual(65536);
        expect(result.Parsed).toMatchObject({ Code: "PROTOCOL_ERROR", ExitCode: 20 });
      });
      it("preserves the exit code when 4 MiB of stdin goes unread", async () => {
        const f = await fixture();
        expect(await run(shell, f, "Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs') -Stdin (New-Object byte[] 4194304)", { FAKE_MODE: "unread-input" })).toMatchObject({ ExitCode: 7, TimedOut: false });
      });
      it("accepts an empty passwd shell field", async () => {
        const f = await fixture();
        expect(await run(shell, f, "Resolve-WslHome -User dana", { PASSWD: "dana:x:1000:1000::/home/dana:\n" })).toMatchObject({ Success: true, Home: "/home/dana" });
      });
      it.each(process.platform === "win32" ? ["relative.txt", "C:", "C:relative.txt", "\\rooted.txt"] : ["relative.txt"])("rejects non-absolute atomic path %s before writing", async target => {
        const f = await fixture();
        expect(await run(shell, f, "try { Write-AtomicUtf8 -Path $env:ATOMIC_PATH -Text x; 'bad' } catch { 'refused' }", { ATOMIC_PATH: target })).toBe("refused");
        await expect(fs.stat(path.join(f.dir, "relative.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      });
      it.skipIf(process.platform !== "win32").each(["", " -Stdin ([byte[]]@(1,2,3))"])("refuses launches when native compilation is unavailable (%s)", async stdin => {
        const f = await fixture();
        expect(await run(shell, f, `function Initialize-NativeJob { throw 'unavailable' }; Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs')${stdin}`)).toMatchObject({ ExitCode: -1, Code: "NATIVE_UNAVAILABLE", TimedOut: false });
        await expect(fs.stat(f.env.RECORD)).rejects.toMatchObject({ code: "ENOENT" });
      });
      it.skipIf(process.platform !== "win32").each(["", " -Stdin ([byte[]]@())", " -Stdin ([byte[]]@(1,2,3))", " -Cleanup"])("starts nothing without a Job (%s)", async options => {
        const f = await fixture();
        expect(await run(shell, f, `Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs')${options}`, { CAMPAIGN_BOARD_NATIVE_NO_JOB: "1" })).toMatchObject({ ExitCode: -1, Code: "NATIVE_UNAVAILABLE", TimedOut: false });
        await expect(fs.stat(f.env.RECORD)).rejects.toMatchObject({ code: "ENOENT" });
      });
      it.skipIf(process.platform !== "win32")("retries Job creation after a call fails", async () => {
        const f = await fixture();
        const result = await run(shell, f, "$env:CAMPAIGN_BOARD_NATIVE_NO_JOB = '1'; Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs'); $env:CAMPAIGN_BOARD_NATIVE_NO_JOB = '0'; Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs')");
        expect(result).toEqual([expect.objectContaining({ Code: "NATIVE_UNAVAILABLE", ExitCode: -1 }), expect.objectContaining({ Code: null, ExitCode: 0 })]);
        expect(await records(f)).toHaveLength(1);
      });
      it.skipIf(process.platform !== "win32")("caches native type compilation failures", async () => {
        const f = await fixture();
        const result = await run(shell, f, "$script:attempts = 0; function Initialize-NativeJob { $script:attempts++; throw 'unavailable' }; $first = Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs'); $second = Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs'); @{ Attempts = $script:attempts; Codes = @($first.Code, $second.Code) }");
        expect(result).toEqual({ Attempts: 1, Codes: ["NATIVE_UNAVAILABLE", "NATIVE_UNAVAILABLE"] });
        await expect(fs.stat(f.env.RECORD)).rejects.toMatchObject({ code: "ENOENT" });
      });
      it.skipIf(process.platform !== "win32")("refuses an already loaded helper without Launch", async () => {
        const f = await fixture();
        expect(await run(shell, f, "Add-Type -TypeDefinition 'public class BoardInstallNativeV2 { public void Ping() {} }'; Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs')")).toMatchObject({ ExitCode: -1, Code: "NATIVE_UNAVAILABLE" });
        await expect(fs.stat(f.env.RECORD)).rejects.toMatchObject({ code: "ENOENT" });
      });
      it.skipIf(process.platform !== "win32")("does not inherit unrelated inheritable handles", async () => {
        const f = await fixture();
        const result = await run(shell, f, `
Initialize-NativeJob
$job = New-Object BoardInstallNativeV2
$path = Join-Path $env:FIXTURE_DIR 'unrelated.txt'
$held = [IO.File]::Open($path, [IO.FileMode]::Create, [IO.FileAccess]::ReadWrite, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Inheritable))
$child = $null; $probe = $null
try {
    $child = $job.Launch($env:NODE_EXE, ((ConvertTo-WindowsArgument $env:NODE_EXE) + ' "fake.cjs"'), $env:FIXTURE_DIR, @{ FAKE_MODE = 'blocked-input' }, 0)
    $held.Dispose()
    $probe = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    @{ Running = !$child.HasExited; Exclusive = $probe.CanWrite }
} finally {
    $job.Dispose()
    if ($null -ne $child) { [void]$child.WaitForExit(1000); $child.Dispose() }
    if ($null -ne $probe) { $probe.Dispose() }
    $held.Dispose()
}`);
        expect(result).toEqual({ Running: true, Exclusive: true });
      });
      it("times out even when the child never reads a large stdin payload", async () => {
        const f = await fixture();
        const start = Date.now();
        expect(await run(shell, f, "Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs') -Stdin (New-Object byte[] 4194304) -TimeoutMs 1000", { FAKE_MODE: "blocked-input" })).toMatchObject({ TimedOut: true });
        expect(Date.now() - start).toBeLessThan(12000);
      });
      it("kills a sleeping process and its grandchild on timeout", async () => {
        const f = await fixture();
        const pids: number[] = [];
        try {
          const result = await run(shell, f, "Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs') -TimeoutMs 8000", { FAKE_MODE: "tree", CAMPAIGN_BOARD_NATIVE_ASSIGN_DELAY: "250" });
          expect(result.TimedOut).toBe(true);
          for (const file of [f.env.CHILD_PID, f.env.GRANDCHILD_PID]) pids.push(Number(await fs.readFile(file, "utf8")));
          await expect.poll(() => pids.every(pid => { try { process.kill(pid, 0); return false; } catch { return true; } }), { timeout: 5000 }).toBe(true);
        } finally { for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch {} } }
      }, 30000);
      it.skipIf(process.platform === "win32")("uses managed processes off Windows without the native helper", async () => {
        const f = await fixture();
        expect(await run(shell, f, "function Initialize-NativeJob { throw 'unavailable' }; Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs')")).toMatchObject({ ExitCode: 0, TimedOut: false });
      });
      it("kills inherited pipe holders after their parent exits", async () => {
        const f = await fixture();
        let grandchild = 0;
        try {
          const result = await run(shell, f, "Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs') -TimeoutMs 8000", { FAKE_MODE: "pipe-holder" });
          grandchild = Number(await fs.readFile(f.env.GRANDCHILD_PID, "utf8"));
          const parent = Number(await fs.readFile(f.env.CHILD_PID, "utf8"));
          expect(() => process.kill(parent, 0)).toThrow();
          expect(result.TimedOut).toBe(true);
          if (process.platform === "darwin") {
            // The managed macOS path cannot find descendants after the parent
            // exits. It has no private setsid group with a verifiable numeric
            // session ID, so report the failure and reap the survivor below.
            expect(result.Code).toBe("NATIVE_CLEANUP_FAILED");
            expect(() => process.kill(grandchild, 0)).not.toThrow();
          } else {
            // Windows Jobs and Linux's verified private group must reap it.
            expect(result.Code).not.toBe("NATIVE_CLEANUP_FAILED");
            await expect.poll(() => { try { process.kill(grandchild, 0); return false; } catch { return true; } }, { timeout: 5000 }).toBe(true);
          }
        } finally { if (grandchild) { try { process.kill(grandchild, "SIGKILL"); } catch {} } }
      }, 30000);
      it.skipIf(process.platform !== "linux")("kills descendants in another process group in the same session", async () => {
        const f = await fixture();
        const python = (await exec("python3", ["-c", "import sys; print(sys.executable)"])).stdout.trim();
        await fs.writeFile(path.join(f.dir, "groups.py"), `import json, os, time
child = os.fork()
if child == 0:
    os.setpgid(0, 0)
    with open(os.environ["GRANDCHILD_PID"], "w") as output:
        output.write(str(os.getpid()))
    with open("groups.json", "w") as output:
        json.dump(dict(parent=os.getppid(), group=os.getpgrp(), session=os.getsid(0)), output)
else:
    with open(os.environ["CHILD_PID"], "w") as output:
        output.write(str(os.getpid()))
while True:
    time.sleep(1)
`);
        const pids: number[] = [];
        try {
          const result = await run(shell, f, "Invoke-Native -File $env:PYTHON_EXE -Arguments @('groups.py') -TimeoutMs 8000", { PYTHON_EXE: python });
          const groups = JSON.parse(await fs.readFile(path.join(f.dir, "groups.json"), "utf8"));
          for (const file of [f.env.CHILD_PID, f.env.GRANDCHILD_PID]) pids.push(Number(await fs.readFile(file, "utf8")));
          expect(groups).toEqual({ parent: pids[0], group: pids[1], session: pids[0] });
          expect(groups.group).not.toBe(groups.session);
          expect(result).toMatchObject({ TimedOut: true, Code: null });
          await expect.poll(() => pids.every(pid => { try { process.kill(pid, 0); return false; } catch { return true; } }), { timeout: 5000 }).toBe(true);
        } finally {
          for (const file of [f.env.CHILD_PID, f.env.GRANDCHILD_PID]) {
            try { process.kill(Number(await fs.readFile(file, "utf8")), "SIGKILL"); } catch {}
          }
        }
      }, 30000);
      it.skipIf(process.platform === "win32").each([true, false])("preserves LASTEXITCODE after executable validation (executable=%s)", async executable => {
        const f = await fixture();
        const file = path.join(f.dir, "probe");
        await fs.writeFile(file, "#!/bin/sh\nexit 0\n", { mode: executable ? 0o700 : 0o600 });
        expect(await run(shell, f, "$global:LASTEXITCODE = 37; $result = Invoke-Native -File $env:PROBE -Arguments @(); @{ Last = $global:LASTEXITCODE; Exit = $result.ExitCode }", { PROBE: file })).toEqual({ Last: 37, Exit: executable ? 0 : -1 });
      });
      it.skipIf(process.platform === "win32").each([true, false])("preserves an absent LASTEXITCODE (executable=%s)", async executable => {
        const f = await fixture();
        const file = path.join(f.dir, "probe");
        await fs.writeFile(file, "#!/bin/sh\nexit 0\n", { mode: executable ? 0o700 : 0o600 });
        expect(await run(shell, f, "Remove-Variable LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue; $result = Invoke-Native -File $env:PROBE -Arguments @(); @{ Present = ($null -ne (Get-Variable LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue)); Exit = $result.ExitCode }", { PROBE: file })).toEqual({ Present: false, Exit: executable ? 0 : -1 });
      });
      it("returns a failed result when the executable cannot start", async () => {
        const f = await fixture();
        expect(await run(shell, f, "Invoke-Native -File (Join-Path $env:FIXTURE_DIR 'missing.exe') -Arguments @()")).toMatchObject({ ExitCode: -1, Stdout: "", Stderr: "", TimedOut: false });
      });
      it.skipIf(process.platform === "win32")("refuses a non-executable file before launching a session wrapper", async () => {
        const f = await fixture();
        const file = path.join(f.dir, "not-executable");
        await fs.writeFile(file, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
        expect(await run(shell, f, "Invoke-Native -File $env:BAD_EXE -Arguments @()", { BAD_EXE: file })).toMatchObject({ ExitCode: -1, Stdout: "", Stderr: "", TimedOut: false });
      });
      it.skipIf(process.platform === "win32").each([
        { name: "different session", stdout: "42 99", exit: 0, ok: false, signals: 0 },
        { name: "unreadable session", stdout: "42 unknown", exit: 0, ok: false, signals: 0 },
        { name: "failed ps", stdout: "42 42", exit: 1, ok: false, signals: 0 },
        { name: "verified session", stdout: "42 42\n42 42\n99 99", exit: 0, ok: true, signals: 1 },
      ])("checks group ownership before signalling: $name", async test => {
        const f = await fixture();
        expect(await run(shell, f, `
$script:signals = 0
function Invoke-Native {
    param($File, $Arguments, $TimeoutMs, [switch]$Cleanup)
    if ($File -eq '/bin/ps') { return @{ ExitCode = [int]$env:PS_EXIT; TimedOut = $false; Stdout = $env:PS_OUTPUT } }
    if ($File -ne '/bin/kill' -or ($Arguments -join ',') -ne '-KILL,--,-42') { throw 'Unexpected cleanup command' }
    $script:signals++; return @{ ExitCode = 0; TimedOut = $false }
}
$child = [pscustomobject]@{ Id = 42; HasExited = $true }
$child | Add-Member -MemberType ScriptMethod -Name Kill -Value { param($tree) }
$ok = Stop-NativeTree $child -ProcessGroup
@{ Ok = $ok; Signals = $script:signals }
`, { PS_EXIT: String(test.exit), PS_OUTPUT: test.stdout })).toEqual({ Ok: test.ok, Signals: test.signals });
      });
      it.skipIf(process.platform === "win32").each([false, true])("combines managed and verified group cleanup (managed failure=%s)", async fail => {
        const f = await fixture();
        expect(await run(shell, f, `
$script:events = @()
function Invoke-Native {
    param($File, $Arguments, $TimeoutMs, [switch]$Cleanup)
    if ($File -eq '/bin/ps') { $script:events += 'verify'; return @{ ExitCode = 0; TimedOut = $false; Stdout = '42 42' } }
    $script:events += 'signal'; return @{ ExitCode = 0; TimedOut = $false }
}
$child = [pscustomobject]@{ Id = 42; HasExited = $false }
$child | Add-Member -MemberType ScriptMethod -Name Kill -Value {
    param($tree)
    if (!$tree) { throw 'Expected tree cleanup' }
    $script:events += 'tree'
    if ($env:FAIL_KILL -eq '1') { throw 'Managed cleanup failed' }
}
$ok = Stop-NativeTree $child -ProcessGroup
@{ Ok = $ok; Events = $script:events }
`, { FAIL_KILL: fail ? "1" : "0" })).toEqual({ Ok: !fail, Events: ["tree", "verify", "signal"] });
      });
      it("atomically creates and replaces UTF-8 without a BOM and removes failed temps", async () => {
        const f = await fixture();
        const target = path.join(f.dir, "atomic.txt");
        await run(shell, f, "Write-AtomicUtf8 -Path $env:TARGET -Text first; Write-AtomicUtf8 -Path $env:TARGET -Text ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:PAYLOAD))); 'ok'", { TARGET: target });
        expect(await fs.readFile(target)).toEqual(Buffer.from(hebrew));
        expect(await run(shell, f, "$blocked = Join-Path $env:FIXTURE_DIR 'blocked'; [void][IO.Directory]::CreateDirectory($blocked); try { Write-AtomicUtf8 -Path $blocked -Text fail; 'bad' } catch { 'refused' }")).toBe("refused");
        expect((await fs.readdir(f.dir)).filter(file => file.endsWith(".tmp"))).toEqual([]);
      });
      it("selects Windows-specific support messages", async () => {
        const f = await fixture();
        expect(await run(shell, f, "Get-BoardMessage CLONE_FOLDER_EXISTS; Get-BoardMessage RUN_AS_ROOT"))
          .toEqual([messages["install.win.CLONE_FOLDER_EXISTS"], messages["install.win.RUN_AS_ROOT"]]);
      });
      it("reads Hebrew messages once and substitutes placeholders literally", async () => {
        const f = await fixture();
        const result = await run(shell, f, "Get-BoardMessage -Key HOME_INVALID; Get-BoardMessage -Key net.blocked -Values @{ host = 'example.test' }; function Get-Content { throw 'must be cached' }; Get-BoardMessage -Key HOME_INVALID");
        expect(result).toEqual([(messages as Record<string, string>).HOME_INVALID, messages["net.blocked"].replace("{host}", "example.test"), (messages as Record<string, string>).HOME_INVALID]);
      });
      it.skipIf(process.platform !== "win32")("ignores executable and prefix hooks outside test mode", async () => {
        const f = await fixture();
        const systemRoot = f.dir;
        const result = await run(shell, f, "function Invoke-Native { param($File, $Arguments, $Stdin, $TimeoutMs, $Environment) @{ File = $File; Arguments = $Arguments; Environment = $Environment; SystemDirectory = [Environment]::SystemDirectory } }; Invoke-Wsl -User root -Arguments @('/usr/bin/true')", { CAMPAIGN_BOARD_TEST: "0", SystemRoot: systemRoot });
        expect(result.File.replaceAll("\\", "/")).toBe(`${result.SystemDirectory.replaceAll("\\", "/")}/wsl.exe`);
        expect(result.Arguments).toEqual(["-d", "Ubuntu-24.04", "-u", "root", "--exec", "/usr/bin/true"]);
        expect(result.Environment).toEqual({ WSL_UTF8: "1", WSLENV: "" });
      });
    });
  }
});

async function psFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  return (await Promise.all(entries.map(entry => entry.isDirectory() ? psFiles(path.join(dir, entry.name)) : entry.name.endsWith(".ps1") ? [path.join(dir, entry.name)] : []))).flat();
}
describe("Windows installer static contracts", () => {
  // The only allowed stdin reopen is the exact root provisioner install: WSL's
  // stdin relay pipe is root-owned 0600, so ordinary users must read fd 0.
  const ROOT_STDIN_INSTALL = "$installed = Invoke-Wsl -User root -Arguments @('/usr/bin/install', '-m', '0700', '-o', 'root', '-g', 'root', '/dev/stdin', '/root/campaign-board-provision.sh') -Stdin $payload.Bytes -TimeoutMs (Get-PhaseTimeout 300000)";
  const STDIN_REOPEN = /\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0|\/dev\/['"]\s*\+/;
  function stdinReopenViolations(source: string): string[] {
    const lines = source.split(/\r?\n/);
    return lines.filter(line => STDIN_REOPEN.test(line) && line.trim() !== ROOT_STDIN_INSTALL);
  }
  it("reopens stdin only in the exact root provisioner install", async () => {
    let rootFound = 0;
    for (const file of await psFiles("install/windows")) {
      const source = await fs.readFile(file, "utf8");
      expect(stdinReopenViolations(source), file).toEqual([]);
      rootFound += source.split(/\r?\n/).filter(line => line.trim() === ROOT_STDIN_INSTALL).length;
    }
    expect(rootFound).toBe(1);
  });
  it("flags every other form of reopening stdin", () => {
    for (const bad of [
      "$copy = Invoke-Wsl -User $name -Arguments @('/usr/bin/install', '-m', '0600', '/dev/stdin', $t)",
      "Invoke-Wsl -User root -Arguments @('/usr/bin/true'); Invoke-Wsl -User $name -Arguments @('/usr/bin/install', '/dev/stdin', $t)",
      "Invoke-Wsl -User $name -Arguments /usr/bin/install,-m,0600,/dev/stdin,$t",
      'Invoke-Wsl -User $name -Arguments @("/usr/bin/cp", "/dev/fd/0", $t)',
      "Invoke-Wsl -User $name -Arguments @('/usr/bin/cp', '/proc/self/fd/0', $t)",
      "$path = '/dev/' + 'stdin'",
      ROOT_STDIN_INSTALL + "; Invoke-Wsl -User $name -Arguments @('/usr/bin/install', '/dev/stdin', $t)",
    ]) expect(stdinReopenViolations(bad), bad).toEqual([bad]);
    expect(stdinReopenViolations("    " + ROOT_STDIN_INSTALL)).toEqual([]);
  });
  it("keeps every PowerShell file ASCII and free of shell evaluation and native redirection", async () => {
    const files = await psFiles("install/windows");
    expect(files.map(file => file.replaceAll("\\", "/"))).toContain("install/windows/lib/native.ps1");
    for (const file of files) {
      const source = await fs.readFile(file, "utf8");
      expect(source, file).toMatch(/^[\x00-\x7f]*$/);
      expect(source, file).not.toMatch(/2>&1|bash\s+-c|Invoke-Expression|\biex\b/i);
      for (const line of source.split("\n").filter(line => /\bConvertTo-Json\b/i.test(line))) expect(line, file).toMatch(/-Depth\s+20\b/i);
      if (!["bootstrap.ps1", "board.ps1"].includes(path.basename(file))) expect(source, file).not.toMatch(/\[Console\]::|\$OutputEncoding/i);
      // Function bodies are delimited by an unindented closing brace.
      const outsideWsl = source.replace(/^function (?:Invoke-Wsl|Invoke-Native|Invoke-NativeWslCommand|Start-WslWindow)\b[^]*?^}/gm, "");
      expect(outsideWsl, file).not.toMatch(/wsl\.exe/i);
    }
  });
  it("uses raw async pipes, bounded reads and Windows Job Objects", async () => {
    const source = await fs.readFile(library, "utf8");
    for (const pattern of [/CreateNoWindow\s*=\s*\$true/, /UseShellExecute\s*=\s*\$false/, /StandardOutputEncoding/, /StandardErrorEncoding/, /StandardInput\.BaseStream/, /WriteAsync/, /ReadAsync/, /AssignProcessToJobObject/, /JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE/]) expect(source).toMatch(pattern);
    expect(source).not.toMatch(/ReadToEnd\(/);
  });
  it("launches suspended with raw inheritable pipes and atomically replaces with a null backup", async () => {
    const source = await fs.readFile(library, "utf8");
    for (const token of ["CreatePipe", "SetHandleInformation", "CreateProcessW", "CREATE_SUSPENDED", "CREATE_NO_WINDOW", "CREATE_UNICODE_ENVIRONMENT", "ResumeThread", "NATIVE_UNAVAILABLE", "[NullString]::Value"]) expect(source).toContain(token);
    expect(source.indexOf("Assign(processInfo.Process)")).toBeLessThan(source.indexOf("ResumeThread(processInfo.Thread)"));
    expect(source).toMatch(/New-Object byte\[\] 65536/);
  });
  it("restricts inherited handles and removes the Windows no-Job fallback", async () => {
    const source = await fs.readFile(library, "utf8");
    for (const token of ["StartupInfoEx", "PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x20002", "EXTENDED_STARTUPINFO_PRESENT = 0x80000", "InitializeProcThreadAttributeList", "UpdateProcThreadAttribute", "DeleteProcThreadAttributeList", "BoardInstallNativeV2", "GetMethod('Launch')"]) expect(source).toContain(token);
    expect(source).not.toMatch(/Get-CimInstance|taskkill|BoardNativeJobUnavailable|BoardInstallNativeJob/);
    expect(source).toContain("$Process.Kill($true)");
    expect((messages as Record<string, string>).NATIVE_UNAVAILABLE).toMatch(/[\u0590-\u05ff]/);
  });
  it("retains both PowerShell lanes and the whole install test directory in CI", async () => {
    const workflow = await fs.readFile(".github/workflows/check-files.yml", "utf8");
    expect(workflow).toContain("CAMPAIGN_BOARD_POWERSHELL: powershell");
    expect(workflow).toContain("CAMPAIGN_BOARD_POWERSHELL: pwsh");
    expect(workflow.match(/vitest run tests\/install --maxWorkers=2/g)?.length).toBeGreaterThanOrEqual(3);
  });
});
