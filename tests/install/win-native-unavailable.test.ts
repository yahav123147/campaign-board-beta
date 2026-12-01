import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { powershells } from "./shells";

const exec = promisify(execFile);
const lib = path.resolve("install/windows/lib");
const scenarios = [
  { name: "root install", call: "Install-PhaseRootScript", at: 1, fallback: "ROOT_SCRIPT_MISMATCH", returned: "ROOT_SCRIPT_MISMATCH" },
  { name: "root readback", call: "Install-PhaseRootScript", at: 2, fallback: "ROOT_SCRIPT_MISMATCH", returned: "ROOT_SCRIPT_MISMATCH" },
  { name: "passwd selection", call: "Get-PhaseLinuxName", at: 1, fallback: "ENTRY_STATE", returned: "LINUX_NAME_FAILED" },
  { name: "group selection", call: "Get-PhaseLinuxName", at: 2, fallback: "ENTRY_STATE", returned: "LINUX_NAME_FAILED", reply: "$r.ExitCode = 2" },
  ...[1, 2, 3].map(at => ({ name: `copy operation ${at}`, call: "try { $ok = Copy-WslUserBytes board /home/board /home/board/test ([byte[]]@(1)); New-PhaseResult 'fail' 'CLONE_STAGE_FAILED' } catch { Get-PhaseReleaseFailure $_ 'CLONE_STAGE_FAILED' }", at, fallback: "CLONE_STAGE_FAILED", returned: "CLONE_STAGE_FAILED" })),
  ...["Invoke-PhaseClone", "Invoke-PhaseNetProbe"].flatMap(call => [1, 2].map(at => ({ name: `${call} operation ${at}`, call, at, fallback: "ENTRY_STATE", returned: at === 1 ? "CLONE_STAGE_FAILED" : "PROTOCOL_ERROR", reply: "$r.Stdout = '/home/board/.campaign-board-stage-Abcd1234'" }))),
  { name: "root action", call: "Invoke-PhaseProvision", at: 1, fallback: "ENTRY_STATE", returned: "PROTOCOL_ERROR", setup: "function Install-PhaseRootScript { New-PhaseResult 'ok' 'ROOT_SCRIPT_READY' }" },
  { name: "Linux step", call: "Invoke-PhaseLinuxStep node", at: 1, fallback: "ENTRY_STATE", returned: "PROTOCOL_ERROR" },
  { name: "answers input", call: "Invoke-PhaseLinuxStep configure", at: 1, fallback: "ENTRY_STATE", returned: "PROTOCOL_ERROR", setup: "[IO.File]::WriteAllText((Join-Path $env:STATE 'answers.json'), '{}')" },
  { name: "CA action", call: "Invoke-PhaseCa", at: 1, fallback: "ENTRY_STATE", returned: "PROTOCOL_ERROR", setup: "function Install-PhaseRootScript { New-PhaseResult 'ok' 'ROOT_SCRIPT_READY' }" },
  { name: "first start", call: "Invoke-PhaseFirstStart", at: 1, fallback: "FIRST_START_FAILED", returned: "FIRST_START_NOT_READY" },
  ...["Invoke-PhaseClone", "Invoke-PhaseLinuxStep node", "Invoke-PhaseClaudeLogin", "Invoke-PhaseShortcut", "Invoke-PhaseFirstStart", "Invoke-PhaseNetProbe"].map(call => ({ name: `${call} home lookup`, call, at: 1, fallback: "HOME_INVALID", returned: "HOME_INVALID", setup: ". (Join-Path $env:LIB 'native.ps1')" })),
];
for (const shell of powershells.length ? powershells : ["unavailable"]) describe.skipIf(!powershells.length)(`native failure propagation (${shell})`, () => {
  for (const scenario of scenarios) it.each(["throw", "code", "other", "addtype", "cleanup"])(`${scenario.name}: %s`, async mode => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "native-unavailable-"));
    try {
      const script = `
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
. (Join-Path $env:LIB 'native.ps1')
. (Join-Path $env:LIB 'entry.ps1')
. (Join-Path $env:LIB 'phases.ps1')
. (Join-Path $env:LIB 'network.ps1')
function Get-EntryRoot { $env:STATE }
function Read-EntryJson { param($Path); if ($Path.EndsWith('linux-user.json')) { return $null }; [pscustomobject]@{ repository = 'example/board'; commit = ('a' * 40); version = 1; inspectionRootFingerprint = ('a' * 64) } }
function Get-PhaseReleaseData { @{ Files = @{ 'install/wsl/root-provision.sh' = @{ Bytes = [byte[]]@(1); Hash = ('a' * 64) }; 'install/wsl/clone.sh' = @{ Bytes = [byte[]]@(1) }; 'install/wsl/net-probe.sh' = @{ Bytes = [byte[]]@(1) }; 'install/endpoints.txt' = @{ Bytes = [byte[]]@(1) } }; Manifest = [byte[]]@(1); Commit = ('a' * 40) } }
function Resolve-PhaseName { @{ Name = 'board'; Result = $null } }
function Confirm-PhaseOwner { New-PhaseResult 'ok' 'USER_OURS' }
function Resolve-WslHome { @{ Success = $true; Home = '/home/board' } }
${scenario.name.startsWith("copy") ? "" : "function Copy-WslUserBytes { $true }"}
function Get-NetworkHosts { 'example.com' }
function Get-NetworkObservation { [pscustomobject]@{ Reachable = $true; Mozilla = $false; Fingerprint = ('a' * 64); Pem = [byte[]]@(1) } }
function Get-NetworkDecision { New-PhaseResult 'ok' 'NET_OK' }
[IO.File]::WriteAllBytes((Join-Path $env:STATE 'filter.pem'), [byte[]]@(1))
${"setup" in scenario ? scenario.setup : ""}
$script:calls = 0
function Invoke-Wsl {
    $script:calls++
    $r = @{ TimedOut = $false; Code = $null; ExitCode = 0; Stdout = ''; StdoutTruncated = $false }
    if ($script:calls -eq ${scenario.at}) {
        switch ($env:MODE) {
            'throw' { throw 'NATIVE_UNAVAILABLE' }
            'other' { throw 'UNRELATED_FAILURE' }
            'addtype' { throw 'ADDTYPE_TEMP' }
            'cleanup' { $r.Code = 'NATIVE_CLEANUP_FAILED'; $r.ExitCode = -1; return $r }
            'code' { $r.Code = 'NATIVE_UNAVAILABLE'; return $r }
        }
    }
    ${"reply" in scenario ? scenario.reply : ""}
    return $r
}
$r = & { ${scenario.call} }
@{ Status = $r.Status; Code = $r.Code; ExitCode = $r.ExitCode; Calls = $script:calls } | ConvertTo-Json -Compress
`;
      const { stdout, stderr } = await exec(shell, ["-NoProfile", "-NonInteractive", "-Command", script], {
        env: { ...process.env, LIB: lib, STATE: dir, MODE: mode, CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_WINDOWS_NAME: "board" }, timeout: 30000,
      });
      expect(stderr).toBe("");
      const value = JSON.parse(stdout);
      const needUser = mode === "cleanup" && scenario.returned === "FIRST_START_NOT_READY";
      expect(value).toMatchObject({
        Status: needUser ? "need-user" : "fail",
        Code: mode === "cleanup" ? scenario.returned : mode === "other" ? scenario.fallback : mode === "addtype" ? "ADDTYPE_TEMP" : "NATIVE_UNAVAILABLE",
        ExitCode: needUser ? 10 : 20,
      });
      // Net-probe also performs its existing best-effort stage cleanup.
      expect(value.Calls).toBe(scenario.at + (scenario.call === "Invoke-PhaseNetProbe" && scenario.at === 2 ? 1 : 0));
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
  it.each([
    { status: "fail", code: "NATIVE_UNAVAILABLE", expectedStatus: "fail", expectedCode: "NATIVE_UNAVAILABLE", exit: 20 },
    { status: "fail", code: "PROTOCOL_ERROR", expectedStatus: "need-user", expectedCode: "CLAUDE_LOGIN_TIMEOUT", exit: 10 },
    { status: "need-user", code: "CLAUDE_LOGIN", expectedStatus: "need-user", expectedCode: "CLAUDE_LOGIN_TIMEOUT", exit: 10 },
  ])("preserves login deadline handling for $status/$code", async ({ status, code, expectedStatus, expectedCode, exit }) => {
    const { stdout } = await exec(shell, ["-NoProfile", "-NonInteractive", "-Command", `
. (Join-Path $env:LIB 'phases.ps1')
$script:calls = 0
function Invoke-PhaseLinuxStep { $script:calls++; Start-Sleep -Milliseconds 10; New-PhaseResult '${status}' '${code}' }
$r = Invoke-PhaseLoginWait
@{ Code = $r.Code; Status = $r.Status; ExitCode = $r.ExitCode; Calls = $script:calls } | ConvertTo-Json -Compress
`], { env: { ...process.env, LIB: lib, CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_LOGIN_DEADLINE_MS: "1" } });
    expect(JSON.parse(stdout)).toEqual({ Code: expectedCode, Status: expectedStatus, ExitCode: exit, Calls: 1 });
  });
  it("preserves exact native codes and existing protocol/timeout fallbacks", async () => {
    const { stdout } = await exec(shell, ["-NoProfile", "-NonInteractive", "-Command", `
. (Join-Path $env:LIB 'phases.ps1')
@('NATIVE_UNAVAILABLE', 'OTHER', 'native_unavailable', '') | ForEach-Object {
    (Convert-PhaseResult @{ Code = $_; TimedOut = $false; StdoutTruncated = $false; Stdout = ''; ExitCode = -1 } node) | ConvertTo-Json -Compress
}
(Convert-PhaseResult @{ Code = 'OTHER'; TimedOut = $true } node) | ConvertTo-Json -Compress
`], { env: { ...process.env, LIB: lib } });
    expect(stdout.trim().split(/\r?\n/).map(line => JSON.parse(line).Code)).toEqual(["NATIVE_UNAVAILABLE", "PROTOCOL_ERROR", "PROTOCOL_ERROR", "PROTOCOL_ERROR", "STEP_TIMEOUT"]);
  });
});
