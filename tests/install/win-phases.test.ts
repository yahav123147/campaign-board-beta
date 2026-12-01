import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { powershells } from "./shells";
import { writeClientZip } from "../../scripts/client-zip.mjs";

const exec = promisify(execFile);
const root = process.cwd();
const temporary: string[] = [];
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const commit = "a".repeat(40);
async function directory() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "board-phases-")); temporary.push(dir); return dir;
}
async function run(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  try { return { ...await exec(file, args, { cwd, env, timeout: 120000 }), code: 0 }; }
  catch (error) {
    const result = error as { code: number; stdout: string; stderr: string };
    if (typeof result.code !== "number") throw error;
    return result;
  }
}
function result(value: { code: number; stdout: string; stderr: string }, code: string, exit: number) {
  expect(value.stderr).toBe(""); expect(value.code, value.stdout).toBe(exit);
  expect(value.stdout.trim().split(/\r?\n/).at(-1)).toMatch(new RegExp(`^@@board step=[a-z-]+ status=[a-z-]+ code=${code}$`));
  expect(value.stdout.match(/@@board /g)).toHaveLength(1);
}
afterEach(async () => { await Promise.all(temporary.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true }))); });

async function windowsFixture() {
  const dir = await directory(), local = path.join(dir, "\u05d3\u05e0\u05d4 folder's"), state = path.join(local, "CampaignBoard");
  const release = path.join(state, "releases", commit);
  await fs.mkdir(release, { recursive: true });
  await fs.cp(path.join(root, "install"), path.join(release, "install"), { recursive: true });
  const names = ["install/wsl/root-provision.sh", "install/wsl/clone.sh"];
  await fs.writeFile(path.join(release, "MANIFEST.sha256"), `# commit ${commit}\n` + (await Promise.all(names.map(async name => `${hash(await fs.readFile(path.join(release, name)))}  ${name}\n`))).join(""));
  await fs.writeFile(path.join(state, "current.json"), JSON.stringify({ commit, zipSha256: "b".repeat(64), manifestSha256: hash(await fs.readFile(path.join(release, "MANIFEST.sha256"))) }));
  await fs.writeFile(path.join(state, "linux-user.json"), JSON.stringify({ name: "board" }));
  await fs.writeFile(path.join(state, "source.json"), JSON.stringify({ repository: "example/board", commit }));
  await fs.writeFile(path.join(dir, "fake.cjs"), `const fs = require('node:fs');
const args = process.argv.slice(2); const chunks = [];
process.stdin.on('data', c => chunks.push(c));
process.stdin.on('end', () => {
 const bytes = Buffer.concat(chunks);
 fs.appendFileSync(process.env.RECORD, JSON.stringify({args, bytes: bytes.toString('base64')}) + '\\n');
 const command = args[args.indexOf('--exec') + 1];
 if (command === '/usr/bin/getent') {
   const name = args.at(-1);
   if (args.at(-2) === 'group') { if (!(process.env.GROUPS_TAKEN || '').split(',').includes(name)) process.exit(2); console.log(name + ':x:1001:'); return; }
   if (process.env.SELECT_NAME === '1' && !(process.env.TAKEN || '').split(',').includes(name)) process.exit(2);
   console.log(name + ':x:1001:1001::' + (process.env.ACCOUNT_HOME || '/home/' + name) + ':/bin/bash'); return;
 }
 const isStage = args.some(a => a.includes('.campaign-board-stage-'));
 if (isStage && command === process.env.STAGE_HANG) { setInterval(() => {}, 1000); return; }
 const stageFile = target => 'stage-' + require('node:path').basename(target);
 if (command === '/usr/bin/install') {
   if (isStage) { if (process.env.COPY_FAIL) process.exit(1); fs.writeFileSync(stageFile(args.at(-1)), Buffer.alloc(0)); }
   else if (args.at(-1).startsWith('/root/')) fs.writeFileSync('root-bytes', bytes);
   return;
 }
 if (command === '/usr/bin/dd') {
   if (process.env.DD_FAIL) process.exit(1);
   const target = args.find(a => a.startsWith('of=')).slice(3);
   if (!fs.existsSync(stageFile(target))) process.exit(1);
   fs.writeFileSync(stageFile(target), bytes); return;
 }
 if (command === '/usr/bin/sha256sum') {
   if (isStage && process.env.HASH_FAIL) process.exit(1);
   const digest = (isStage ? process.env.STAGE_BAD_HASH : process.env.BAD_HASH) || require('node:crypto').createHash('sha256').update(fs.readFileSync(isStage ? stageFile(args.at(-1)) : 'root-bytes')).digest('hex');
   console.log(digest + '  ' + args.at(-1)); return;
 }
 if (command === '/usr/bin/mktemp') { console.log(process.env.STAGE_OUTPUT || '/home/board/.campaign-board-stage-Abcd1234'); process.exit(Number(process.env.STAGE_EXIT || 0)); }
 const action = command === '/usr/bin/env' ? args[args.indexOf('/root/campaign-board-provision.sh') + 1] : args.at(-1);
 if (args.includes('-s') && bytes.toString().includes('ANSWERS_RETAINED')) {
   const saved = fs.existsSync('linux-answers');
   const code = saved ? 'ANSWERS_RETAINED' : fs.existsSync('configured') ? 'CONFIGURE_READY' : 'ANSWERS_NONE';
   console.log('@@board step=answers-ready status=' + (code === 'ANSWERS_NONE' ? 'need-user' : 'ok') + ' code=' + code);
   process.exit(code === 'ANSWERS_NONE' ? 10 : 0);
 }
 if (action === 'answers' && !process.env.FAIL_ACTION) {
   fs.writeFileSync('linux-answers', bytes);
   if (process.env.REPLACE_DURING_RECEIPT) {
     const file = process.env.REPLACE_DURING_RECEIPT;
     fs.writeFileSync(file + '.replacement', 'replacement answers'); fs.renameSync(file + '.replacement', file);
   }
 }
 if (action === 'configure' && process.env.CONFIGURE_RESULT) {
   const code = process.env.CONFIGURE_RESULT;
   if (code === 'CONFIGURE_OK') { fs.rmSync('linux-answers', {force:true}); fs.writeFileSync('configured', 'yes'); }
   console.log('@@board step=configure status=' + (code === 'CONFIGURE_OK' ? 'ok' : 'need-user') + ' code=' + code);
   process.exit(code === 'CONFIGURE_OK' ? 0 : 10);
 }
 if (process.env.HANG === action) { setInterval(() => {}, 1000); return; }
 const step = command === '/usr/bin/env' ? 'root-' + action : action === 'answers' ? 'receive' : args.some(a => a.endsWith('/clone.sh')) ? 'clone' : action;
 if (process.env.TRUNCATED && step === 'node') { process.stdout.write('x'.repeat(65536 - Buffer.byteLength('\\n@@board step=node status=ok code=NODE_OK\\n')) + '\\n@@board step=node status=ok code=NODE_OK\\n' + 'garbage'.repeat(10000)); return; }
 if (action === 'owner' && process.env.OWNER_BUSY) { console.log('@@board step=root-owner status=fail code=ROOT_BUSY'); process.exit(20); }
 if (action === 'owner') { const ours = !(process.env.FOREIGN || '').split(',').includes(args.at(-1)) && (process.env.SELECT_NAME !== '1' || process.env.OWNED === args.at(-1)); console.log('@@board step=root-owner status=' + (ours ? 'ok code=USER_OURS' : 'need-user code=USER_NOT_OURS')); process.exit(ours ? 0 : 10); }
 if (action === 'user' && (process.env.CONFLICT_NAMES || '').split(',').includes(args.at(-1))) { console.log('@@board step=root-user status=' + (process.env.CONFLICT_CODE === 'USER_NOT_OURS' ? 'skip' : 'fail') + ' code=' + (process.env.CONFLICT_CODE || 'USER_CONFLICT')); process.exit(process.env.CONFLICT_CODE === 'USER_NOT_OURS' ? 0 : 20); }
 if (process.env.BAD_OUTPUT) { process.stdout.write(process.env.BAD_OUTPUT); process.exit(Number(process.env.RESULT_EXIT || 0)); }
 if (action === 'user' && process.env.USER_RESULT) { console.log('@@board step=root-user ' + process.env.USER_RESULT); process.exit(0); }
 if (step === 'claude-status') {
   const countFile = 'auth-count'; const count = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile)) : 0;
   fs.writeFileSync(countFile, String(count + 1));
   const sequence = (process.env.AUTH_SEQUENCE || 'CLAUDE_READY').split(',');
   const code = sequence[Math.min(count, sequence.length - 1)];
   const status = code === 'STEP_BUSY' ? 'running' : ['CLAUDE_LOGIN','CLAUDE_CLI_MISSING'].includes(code) ? 'need-user' : ['CLAUDE_READY','CLAUDE_TIER_UNKNOWN'].includes(code) ? 'ok' : 'fail';
   console.log('@@board step=claude-status status=' + status + ' code=' + code);
   process.exit(status === 'running' ? 30 : status === 'need-user' ? 10 : status === 'ok' ? 0 : 20);
 }
 const codes = {packages:'PACKAGES_INSTALLED',user:'USER_CREATED',wslconf:'WSLCONF_UPDATED',answers:'RECEIVE_OK'};
 const failed = process.env.FAIL_ACTION === action;
 if (command === '/usr/bin/env') console.log('@@board step=' + step + ' status=start code=ROOT_STARTED');
 console.log('@@board step=' + step + ' status=' + (failed ? 'fail' : 'ok') + ' code=' + (failed ? 'ROOT_FAILED' : codes[action] || (step === 'clone' ? 'CLONE_OK' : 'NODE_OK')));
 process.exit(failed ? 20 : 0);
});
`);
  const env = { ...process.env, CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_LOCALAPPDATA: local,
    CAMPAIGN_BOARD_WSL_EXE: process.execPath, CAMPAIGN_BOARD_WSL_PREFIX: "fake.cjs", RECORD: path.join(dir, "record.jsonl") };
  return { dir, state, release, env };
}
type WindowsFixture = Awaited<ReturnType<typeof windowsFixture>>;
function phase(shell: string, f: WindowsFixture, args: string[], extra = {}, entry = "phase-test.ps1") {
  return run(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(f.release, "install/windows", entry), ...args], f.dir, { ...f.env, ...extra });
}
async function calls(f: WindowsFixture): Promise<{ args: string[]; bytes: string }[]> {
  return (await fs.readFile(f.env.RECORD, "utf8")).trim().split("\n").map(line => JSON.parse(line));
}
const rootArgs = ["-d", "Ubuntu-24.04", "-u", "root", "--exec"];
const userArgs = ["-d", "Ubuntu-24.04", "-u", "board", "--cd", "/home/board", "--exec"];
for (const shell of powershells.length ? powershells : ["unavailable"]) describe.skipIf(!powershells.length)(`Windows phase bodies (${shell})`, { timeout: 120000 }, () => {
  it("validates exact user staging hashes, native failures and per-call budgets", async () => {
    const dir = await directory(), target = "/home/board/.campaign-board-stage-Abcd1234/clone.sh";
    const bytes = Buffer.from([0, 255, 13, 10, 65]), expected = `${hash(bytes)}  ${target}`;
    const cases = [
      ...["", "\n", "\r\n"].map(ending => ({ output: expected + ending, success: true, calls: 3 })),
      ...[expected.toUpperCase(), expected + "\nextra", expected + "\n\n", expected + "\r", expected.replace("  ", " "), expected.replace("clone.sh", "cloneXsh"), ` ${expected}`]
        .map(output => ({ output, success: false, calls: 3 })),
      ...[1, 2, 3].flatMap(at => ["timeout", "code", "exit", "throw"].map(failure => ({ output: expected, at, failure, success: false, calls: at }))),
      { output: expected, at: 3, failure: "truncated", success: false, calls: 3 },
    ];
    const script = `
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
. $env:NATIVE_LIB
. $env:PHASE_LIB
$cases = ConvertFrom-Json $env:CASES
$results = @()
function Get-PhaseTimeout { param($Milliseconds); $script:budgets++; return ($Milliseconds - $script:budgets) }
function Invoke-Wsl {
    param($User, [Alias('Home')]$LinuxHome, $Arguments, [byte[]]$Stdin = @(), $TimeoutMs)
    Test-NativeArguments $Arguments
    $script:count++
    if ($User -cne 'board' -or $LinuxHome -cne '/home/board' -or $TimeoutMs -ne (120000 - $script:count)) { throw 'bad invocation' }
    if ($script:count -eq 2 -and [Convert]::ToBase64String($Stdin) -cne $env:BYTES) { throw 'bad stdin' }
    $reply = @{ TimedOut = $false; Code = $null; ExitCode = 0; Stdout = $case.output; StdoutTruncated = $false }
    if ($case.PSObject.Properties['at'] -and $case.at -eq $script:count) {
        switch ($case.failure) {
            'timeout' { $reply.TimedOut = $true }
            'code' { $reply.Code = 'NATIVE_CLEANUP_FAILED' }
            'exit' { $reply.ExitCode = 1 }
            'truncated' { $reply.StdoutTruncated = $true }
            'throw' { throw 'NATIVE_ARGUMENT_INVALID' }
        }
    }
    return $reply
}
foreach ($case in $cases) {
    $script:count = 0; $script:budgets = 0
    $ok = Copy-WslUserBytes -User board -LinuxHome /home/board -Target $env:TARGET -Bytes ([Convert]::FromBase64String($env:BYTES)) -TimeoutMs 120000
    $results += @{ success = $ok; calls = $script:count; budgets = $script:budgets }
}
ConvertTo-Json -InputObject $results -Depth 20 -Compress
`;
    const output = await run(shell, ["-NoProfile", "-NonInteractive", "-Command", script], dir, {
      ...process.env, NATIVE_LIB: path.join(root, "install/windows/lib/native.ps1"), PHASE_LIB: path.join(root, "install/windows/lib/phases.ps1"),
      CASES: JSON.stringify(cases), TARGET: target, BYTES: bytes.toString("base64"),
    });
    expect(output.code, output.stderr).toBe(0);
    expect(JSON.parse(output.stdout)).toEqual(cases.map(test => ({ success: test.success, calls: test.calls, budgets: test.calls })));
  });
  it.each(["phase-test.ps1", "board.ps1"])("maps claude-status and the exact detached login invocation through %s", async entry => {
    const f = await windowsFixture(), record = path.join(f.dir, "login-start.json");
    result(await phase(shell, f, ["claude-status"], {}, entry), "CLAUDE_READY", 0);
    result(await phase(shell, f, ["claude-login"], { AUTH_SEQUENCE: "CLAUDE_LOGIN", CAMPAIGN_BOARD_LOGIN_START_RECORD: record, WSLENV: "UNSAFE", WSL_UTF8: "0" }, entry), "CLAUDE_LOGIN_WINDOW", 10);
    const launch = JSON.parse((await fs.readFile(record, "utf8")).replace(/^\uFEFF/, ""));
    expect(launch.File).toBe(process.execPath);
    expect(launch.Arguments).toEqual(["fake.cjs", "-d", "Ubuntu-24.04", "-u", "board", "--cd", "/home/board", "--exec", "/usr/bin/bash", "--norc", "-p", "/home/board/campaign-board/install/wsl/login-window.sh"]);
    expect(launch.CommandLine).toBe(launch.Arguments.join(' '));
    expect(launch.Environment).toEqual({ WSL_UTF8: "1", WSLENV: "" });
  });
  it.skipIf(process.platform !== "win32")("launches one visible system WSL console in production and restores the environment", async () => {
    const f = await windowsFixture(), harness = path.join(f.dir, "production-launch.ps1");
    await fs.writeFile(harness, `$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
. (Join-Path $env:PHASE_LIB 'native.ps1')
. (Join-Path $env:PHASE_LIB 'phases.ps1')
function Resolve-PhaseName { return @{ Name = 'board'; Result = $null } }
function Confirm-PhaseOwner { return (New-PhaseResult 'ok' 'USER_OURS') }
function Resolve-WslHome { return @{ Success = $true; Home = '/home/board' } }
function Invoke-PhaseLinuxStep { return (New-PhaseResult 'need-user' 'CLAUDE_LOGIN') }
$script:starts = @()
function Start-Process {
    param($FilePath, $ArgumentList, [switch]$PassThru, $ErrorAction)
    $script:starts += @{ File = $FilePath; Arguments = $ArgumentList; Utf8 = $env:WSL_UTF8; WslEnv = [string]$env:WSLENV }
    return (New-Object IO.MemoryStream)
}
$env:CAMPAIGN_BOARD_TEST = '0'
$env:SystemRoot = $env:UNTRUSTED_ROOT
$env:WSL_UTF8 = 'previous'; $env:WSLENV = 'previous-env'
$result = Invoke-PhaseClaudeLogin
@{ Result = $result; Starts = @($script:starts); SystemDirectory = [Environment]::SystemDirectory; Utf8 = $env:WSL_UTF8; WslEnv = $env:WSLENV } | ConvertTo-Json -Depth 6 -Compress
`);
    const value = await run(shell, ["-NoProfile", "-NonInteractive", "-File", harness], f.dir,
      { ...f.env, PHASE_LIB: path.join(f.release, "install/windows/lib"), UNTRUSTED_ROOT: f.dir });
    expect(value.stderr).toBe(""); expect(value.code).toBe(0);
    const record = JSON.parse(value.stdout);
    expect(record.Result.Code).toBe("CLAUDE_LOGIN_WINDOW"); expect(record.Starts).toHaveLength(1);
    expect(record.Starts[0]).toEqual({ File: path.join(record.SystemDirectory, "wsl.exe"),
      Arguments: ['-d', 'Ubuntu-24.04', '-u', 'board', '--cd', '/home/board', '--exec', '/usr/bin/bash', '--norc', '-p', '/home/board/campaign-board/install/wsl/login-window.sh'].join(' '), Utf8: '1', WslEnv: '' });
    expect(record.Utf8).toBe('previous'); expect(record.WslEnv).toBe('previous-env');
  });
  it.each([["CLAUDE_READY", 0], ["CLAUDE_TIER_UNKNOWN", 0], ["CLAUDE_TIER", 20], ["CLAUDE_CLI_MISSING", 10], ["STEP_BUSY", 10]])("does not open a login window for %s", async (code, exit) => {
    const f = await windowsFixture(), record = path.join(f.dir, "login-start.json");
    result(await phase(shell, f, ["claude-login"], { AUTH_SEQUENCE: code, CAMPAIGN_BOARD_LOGIN_START_RECORD: record }), String(code), Number(exit));
    await expect(fs.stat(record)).rejects.toThrow();
  });
  it("reports an actual process start failure without leaking errors", async () => {
    const f = await windowsFixture(), harness = path.join(f.dir, "start-failure.ps1");
    await fs.writeFile(harness, `$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
. (Join-Path $env:PHASE_LIB 'native.ps1')
. (Join-Path $env:PHASE_LIB 'entry.ps1')
. (Join-Path $env:PHASE_LIB 'phases.ps1')
function Start-Process { throw 'PRIVATE_START_FAILURE' }
Invoke-PhaseClaudeLogin | ConvertTo-Json -Compress
`);
    const value = await run(shell, ["-NoProfile", "-NonInteractive", "-File", harness], f.dir,
      { ...f.env, PHASE_LIB: path.join(f.release, "install/windows/lib"), AUTH_SEQUENCE: "CLAUDE_LOGIN" });
    expect(value.stderr).toBe(""); expect(value.code).toBe(0);
    expect(JSON.parse(value.stdout)).toMatchObject({ Status: "fail", Code: "LOGIN_WINDOW_FAILED", ExitCode: 20 });
    expect(value.stdout).not.toContain("PRIVATE_START_FAILURE");
  });
  it("uses strict shortening-only polling overrides and shares the native deadline", async () => {
    const f = await windowsFixture(), harness = path.join(f.dir, "poll-options.ps1");
    await fs.writeFile(harness, `$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
. (Join-Path $env:PHASE_LIB 'phases.ps1')
function Invoke-PhaseLinuxStep {
    $script:polls++
    $script:budget = Get-PhaseTimeout 900000
    if ($script:polls -eq 1) { return (New-PhaseResult 'need-user' 'CLAUDE_LOGIN') }
    return (New-PhaseResult 'ok' 'CLAUDE_READY')
}
function Start-Sleep { param($Milliseconds); $script:interval = $Milliseconds }
$output = @()
foreach ($case in @(@('1','2','2000'), @('1','99999999','99999999'), @('1','-1','1x'), @('1','1.5','0'), @('0','2','2000'))) {
    $env:CAMPAIGN_BOARD_TEST = $case[0]
    $env:CAMPAIGN_BOARD_LOGIN_INTERVAL_MS = $case[1]
    $env:CAMPAIGN_BOARD_LOGIN_DEADLINE_MS = $case[2]
    $script:polls = 0
    $result = Invoke-PhaseLoginWait
    $output += @{ Code = $result.Code; Interval = $script:interval; Budget = $script:budget }
}
$output | ConvertTo-Json -Compress
`);
    const value = await run(shell, ["-NoProfile", "-NonInteractive", "-File", harness], f.dir,
      { ...f.env, PHASE_LIB: path.join(f.release, "install/windows/lib") });
    expect(value.stderr).toBe(""); expect(value.code).toBe(0);
    const values = JSON.parse(value.stdout);
    expect(values.map((v: { Interval: number }) => v.Interval)).toEqual([2, 10000, 10000, 10000, 10000]);
    for (const [index, item] of values.entries()) {
      expect(item.Code).toBe("CLAUDE_READY");
      expect(item.Budget).toBeGreaterThan(index === 0 ? 1000 : 590000);
      expect(item.Budget).toBeLessThanOrEqual(index === 0 ? 2000 : 600000);
    }
  });
  it.each(["CLAUDE_LOGIN,CLAUDE_LOGIN,CLAUDE_READY", "STEP_BUSY,CLAUDE_LOGIN,CLAUDE_READY"])("polls through %s", async sequence => {
    const f = await windowsFixture();
    result(await phase(shell, f, ["login-wait"], { AUTH_SEQUENCE: sequence, CAMPAIGN_BOARD_LOGIN_INTERVAL_MS: "1", CAMPAIGN_BOARD_LOGIN_DEADLINE_MS: "30000" }), "CLAUDE_READY", 0);
    expect((await calls(f)).filter(c => c.args.at(-1) === "claude-status")).toHaveLength(3);
  });
  it.each(['CLAUDE_READY', 'CLAUDE_TIER_UNKNOWN', 'CLAUDE_LOGIN', 'CLAUDE_TIER'])("classifies late %s before reporting deadline expiry", async code => {
    const f = await windowsFixture(), harness = path.join(f.dir, "late-result.ps1");
    await fs.writeFile(harness, `$ErrorActionPreference = 'Stop'
. (Join-Path $env:PHASE_LIB 'phases.ps1')
function Invoke-PhaseLinuxStep {
    Start-Sleep -Milliseconds 100
    return (New-PhaseResult '${['CLAUDE_READY', 'CLAUDE_TIER_UNKNOWN'].includes(code) ? 'ok' : code === 'CLAUDE_LOGIN' ? 'need-user' : 'fail'}' '${code}')
}
Invoke-PhaseLoginWait | ConvertTo-Json -Depth 20 -Compress
`);
    const value = await run(shell, ["-NoProfile", "-NonInteractive", "-File", harness], f.dir,
      { ...f.env, PHASE_LIB: path.join(f.release, "install/windows/lib"), CAMPAIGN_BOARD_LOGIN_DEADLINE_MS: '50' });
    expect(value.stderr).toBe(''); expect(value.code).toBe(0);
    expect(JSON.parse(value.stdout)).toMatchObject(['CLAUDE_READY', 'CLAUDE_TIER_UNKNOWN'].includes(code)
      ? { Code: code, ExitCode: 0 } : { Code: 'CLAUDE_LOGIN_TIMEOUT', ExitCode: 10 });
  });
  it("times out at the shortened deadline", async () => {
    const f = await windowsFixture();
    result(await phase(shell, f, ["login-wait"], { AUTH_SEQUENCE: "CLAUDE_LOGIN", CAMPAIGN_BOARD_LOGIN_INTERVAL_MS: "1", CAMPAIGN_BOARD_LOGIN_DEADLINE_MS: "1000" }), "CLAUDE_LOGIN_TIMEOUT", 10);
  });
  it.each(["CLAUDE_TIER", "CLAUDE_CLI_MISSING", "STEP_NO_RESULT"])("returns %s without another poll", async code => {
    const f = await windowsFixture();
    result(await phase(shell, f, ["login-wait"], { AUTH_SEQUENCE: code, CAMPAIGN_BOARD_LOGIN_INTERVAL_MS: "1" }), code, code === "CLAUDE_CLI_MISSING" ? 10 : 20);
    expect((await calls(f)).filter(c => c.args.at(-1) === "claude-status")).toHaveLength(1);
  });
  it.each(["provision", "clone", "node"])("authenticates the manifest before %s", async step => {
    const f = await windowsFixture();
    const pointer = path.join(f.state, "current.json");
    await fs.writeFile(pointer, JSON.stringify({ commit, zipSha256: "b".repeat(64) }));
    result(await phase(shell, f, [step]), "BOOT_RERUN", 10);
    await fs.writeFile(pointer, JSON.stringify({ commit, zipSha256: "b".repeat(64), manifestSha256: "0".repeat(64) }));
    result(await phase(shell, f, [step]), "ENTRY_STATE", 20);
    await expect(fs.stat(f.env.RECORD)).rejects.toThrow();
  });
  it("rejects changing both the root script and its manifest record", async () => {
    const f = await windowsFixture(), script = path.join(f.release, "install/wsl/root-provision.sh");
    await fs.appendFile(script, "# changed\n");
    const manifest = path.join(f.release, "MANIFEST.sha256");
    await fs.writeFile(manifest, (await fs.readFile(manifest, "utf8")).replace(/^[a-f0-9]{64}  install\/wsl\/root-provision.sh$/m, hash(await fs.readFile(script)) + "  install/wsl/root-provision.sh"));
    result(await phase(shell, f, ["provision"]), "ENTRY_STATE", 20);
    await expect(fs.stat(f.env.RECORD)).rejects.toThrow();
  });
  it.each(["USER_CONFLICT", "USER_NOT_OURS"])("retries %s in the same provision call", async code => {
    const f = await windowsFixture();
    result(await phase(shell, f, ["provision"], { SELECT_NAME: "1", CAMPAIGN_BOARD_WINDOWS_NAME: "board", CONFLICT_NAMES: "board", CONFLICT_CODE: code }), "WSLCONF_UPDATED", 0);
    expect(JSON.parse(await fs.readFile(path.join(f.state, "linux-user.json"), "utf8"))).toEqual({ name: "board2" });
    const records = await calls(f);
    expect(records.filter(r => r.args.includes("user")).map(r => r.args.at(-1))).toEqual(["board", "board2"]);
    expect(records.filter(r => r.args.includes("wslconf")).map(r => r.args.at(-1))).toEqual(["board2"]);
  });
  it("advances past a conflicting saved fallback instead of restarting selection", async () => {
    const f = await windowsFixture();
    await fs.writeFile(path.join(f.state, "linux-user.json"), JSON.stringify({ name: "board5" }));
    result(await phase(shell, f, ["provision"], { SELECT_NAME: "1", CAMPAIGN_BOARD_WINDOWS_NAME: "board", CONFLICT_NAMES: "board5" }), "WSLCONF_UPDATED", 0);
    expect((await calls(f)).filter(r => r.args.includes("user")).map(r => r.args.at(-1))).toEqual(["board5", "board6"]);
  });
  it("reuses an existing owned candidate even with its matching group", async () => {
    const f = await windowsFixture(); await fs.rm(path.join(f.state, "linux-user.json"));
    result(await phase(shell, f, ["linux-name"], { SELECT_NAME: "1", CAMPAIGN_BOARD_WINDOWS_NAME: "board", TAKEN: "board", GROUPS_TAKEN: "board", OWNED: "board" }), "LINUX_NAME_SAVED", 0);
    expect(JSON.parse(await fs.readFile(path.join(f.state, "linux-user.json"), "utf8"))).toEqual({ name: "board" });
    expect((await calls(f)).at(-1)?.args).toContain("owner");
  });
  it.each(["status=ok code=USER_CREATED", "status=skip code=USER_PRESENT", "status=skip code=UNEXPECTED"])("requires an owned user result: %s", async userResult => {
    const f = await windowsFixture();
    const accepted = !userResult.includes("UNEXPECTED");
    result(await phase(shell, f, ["provision"], { USER_RESULT: userResult }), accepted ? "WSLCONF_UPDATED" : "PROTOCOL_ERROR", accepted ? 0 : 20);
    expect((await calls(f)).some(r => r.args.includes("wslconf"))).toBe(accepted);
  });
  it.each([
    { STAGE_EXIT: "1" }, { COPY_FAIL: "1" }, { DD_FAIL: "1" },
    { HASH_FAIL: "1" }, { STAGE_BAD_HASH: "0".repeat(64) },
    ...["/usr/bin/install", "/usr/bin/dd", "/usr/bin/sha256sum"].map(command => ({ STAGE_HANG: command, CAMPAIGN_BOARD_PHASE_TIMEOUT_MS: "1000" })),
  ])("reports staging failures separately: %j", async extra => {
    const f = await windowsFixture(); result(await phase(shell, f, ["clone"], extra), "CLONE_STAGE_FAILED", 20);
    expect((await calls(f)).some(r => r.args.includes("/usr/bin/bash") && r.args.some(a => a.endsWith("/clone.sh")))).toBe(false);
  });
  it("skips group-only names and exhausts conflicting candidates", async () => {
    const f = await windowsFixture(); await fs.rm(path.join(f.state, "linux-user.json"));
    result(await phase(shell, f, ["linux-name"], { SELECT_NAME: "1", CAMPAIGN_BOARD_WINDOWS_NAME: "board", GROUPS_TAKEN: "board" }), "LINUX_NAME_SAVED", 0);
    expect(JSON.parse(await fs.readFile(path.join(f.state, "linux-user.json"), "utf8"))).toEqual({ name: "board2" });
    result(await phase(shell, f, ["provision"], { SELECT_NAME: "1", CAMPAIGN_BOARD_WINDOWS_NAME: "board", CONFLICT_NAMES: "board,board2,board3,board4,board5,board6,board7,board8,board9" }), "LINUX_NAME_TAKEN", 10);
    await expect(fs.stat(path.join(f.state, "linux-user.json"))).rejects.toThrow();
    expect((await calls(f)).some(r => r.args.includes("wslconf"))).toBe(false);
  });
  it.each(["clone", "node", "python", "claude-install", "deps", "browser", "configure", "doctor"])("checks saved ownership before %s", async step => {
    const f = await windowsFixture();
    result(await phase(shell, f, [step], { FOREIGN: "board" }), "USER_NOT_OURS", 10);
    expect((await calls(f)).at(-1)?.args).toContain("owner");
    expect((await calls(f)).every(r => r.args.includes("root"))).toBe(true);
  });
  it.each(["/home/board/.campaign-board/stage", "/home/board/.campaign-board-stage-Abcd1234\nextra", "/home/board/.campaign-board-stage-../evil"])("refuses unsafe stage output %j", async output => {
    const f = await windowsFixture();
    result(await phase(shell, f, ["clone"], { STAGE_OUTPUT: output }), "CLONE_STAGE_FAILED", 20);
    expect((await calls(f)).at(-1)?.args).toContain("/usr/bin/mktemp");
  });
  it("fails closed on truncated child stdout", async () => {
    const f = await windowsFixture(); result(await phase(shell, f, ["node"], { TRUNCATED: "1" }), "PROTOCOL_ERROR", 20);
  });
  it("refuses the test entry without test mode", async () => {
    const f = await windowsFixture(); result(await phase(shell, f, ["provision"], { CAMPAIGN_BOARD_TEST: "0" }), "USAGE", 20);
    await expect(fs.stat(f.env.RECORD)).rejects.toThrow();
  });
  it("saves validated source coordinates and refuses invalid tokens", async () => {
    const f = await windowsFixture();
    result(await phase(shell, f, ["source", "owner/repo", commit], {}, "board.ps1"), "SOURCE_SAVED", 0);
    expect(JSON.parse(await fs.readFile(path.join(f.state, "source.json"), "utf8"))).toEqual({ repository: "owner/repo", commit });
    for (const args of [["owner/repo;bad", commit], ["owner/repo", commit.toUpperCase()], ["owner/repo"]]) {
      result(await phase(shell, f, ["source", ...args], {}, "board.ps1"), "USAGE", 20);
    }
  });
  it.each(["missing", "invalid"])("refuses %s source before WSL", async mode => {
    const f = await windowsFixture(); const target = path.join(f.state, "source.json");
    if (mode === "missing") await fs.rm(target); else await fs.writeFile(target, '{}');
    result(await phase(shell, f, ["clone"]), "SOURCE_MISSING", 10);
    await expect(fs.stat(f.env.RECORD)).rejects.toThrow();
  });
  it("streams verified root bytes, reads back the hash, then provisions in order", async () => {
    const f = await windowsFixture(); result(await phase(shell, f, ["provision"]), "WSLCONF_UPDATED", 0);
    const records = await calls(f);
    expect(records[0].args).toEqual([...rootArgs, "/usr/bin/install", "-m", "0700", "-o", "root", "-g", "root", "/dev/stdin", "/root/campaign-board-provision.sh"]);
    expect(Buffer.from(records[0].bytes, "base64")).toEqual(await fs.readFile(path.join(f.release, "install/wsl/root-provision.sh")));
    expect(records[1].args).toEqual([...rootArgs, "/usr/bin/sha256sum", "/root/campaign-board-provision.sh"]);
    expect(records.slice(2).map(r => r.args)).toEqual(["packages", "user", "wslconf"].map(action => [...rootArgs, "/usr/bin/env", "-i", "/usr/bin/bash", "-p", "/root/campaign-board-provision.sh", action, ...(action === "packages" ? [] : ["board"])]));
    for (const r of records) for (const token of r.args) expect(token).toMatch(/^[A-Za-z0-9._:/=@+,-]+$/);
  });
  it.each(["file", "readback"])("refuses a changed root script %s", async mode => {
    const f = await windowsFixture();
    if (mode === "file") await fs.appendFile(path.join(f.release, "install/wsl/root-provision.sh"), "# changed\n");
    result(await phase(shell, f, ["provision"], mode === "readback" ? { BAD_HASH: "0".repeat(64) } : {}), "ROOT_SCRIPT_MISMATCH", 20);
    if (mode === "file") await expect(fs.stat(f.env.RECORD)).rejects.toThrow();
    else expect((await calls(f)).length).toBe(2);
  });
  it.each(["packages", "user", "wslconf"])("stops on failed %s", async action => {
    const f = await windowsFixture(); result(await phase(shell, f, ["provision"], { FAIL_ACTION: action }), "ROOT_FAILED", 20);
    expect((await calls(f)).at(-1)?.args).toContain(action);
  });
  it.each(["garbage\n", "@@board step=python status=ok code=NODE_OK\n", "@@board step=node status=ok code=NODE_OK\nextra\n", "@@board step=node status=ok code=NODE_OK extra=x\n"])("rejects malformed terminal output %j", async output => {
    const f = await windowsFixture(); result(await phase(shell, f, ["node"], { BAD_OUTPUT: output }), "PROTOCOL_ERROR", 20);
  });
  it.each(["\u05d3\u05e0\u05d4", "two words", "root", "systemd-test", "ubuntu"])("falls back from Windows name %j", async name => {
    const f = await windowsFixture(); await fs.rm(path.join(f.state, "linux-user.json"));
    result(await phase(shell, f, ["linux-name"], { CAMPAIGN_BOARD_WINDOWS_NAME: name, SELECT_NAME: "1", TAKEN: "board" }), "LINUX_NAME_SAVED", 0);
    expect(JSON.parse(await fs.readFile(path.join(f.state, "linux-user.json"), "utf8"))).toEqual({ name: "board2" });
    expect((await calls(f)).filter(r => r.args.includes("/usr/bin/getent")).map(r => r.args)).toEqual([[...rootArgs, "/usr/bin/getent", "passwd", "board"], [...rootArgs, "/usr/bin/getent", "passwd", "board2"], [...rootArgs, "/usr/bin/getent", "group", "board2"]]);
    await fs.rm(f.env.RECORD);
    result(await phase(shell, f, ["linux-name"], { CAMPAIGN_BOARD_WINDOWS_NAME: "changed" }), "LINUX_NAME_SAVED", 0);
    await expect(fs.stat(f.env.RECORD)).rejects.toThrow();
  });
  it("lowercases valid Windows names and handles exhausted fallbacks", async () => {
    const f = await windowsFixture(); await fs.rm(path.join(f.state, "linux-user.json"));
    result(await phase(shell, f, ["linux-name"], { CAMPAIGN_BOARD_WINDOWS_NAME: "Dana_1", SELECT_NAME: "1" }), "LINUX_NAME_SAVED", 0);
    expect(JSON.parse(await fs.readFile(path.join(f.state, "linux-user.json"), "utf8"))).toEqual({ name: "dana_1" });
    await fs.rm(path.join(f.state, "linux-user.json"));
    result(await phase(shell, f, ["linux-name"], { CAMPAIGN_BOARD_WINDOWS_NAME: "root", SELECT_NAME: "1", TAKEN: "board,board2,board3,board4,board5,board6,board7,board8,board9" }), "LINUX_NAME_TAKEN", 10);
  });
  it("stages the clone script and manifest through stdin as the ordinary user", async () => {
    const f = await windowsFixture(), y = "b".repeat(40);
    await fs.writeFile(path.join(f.state, "source.json"), JSON.stringify({ repository: "example/board", commit: y }));
    result(await phase(shell, f, ["clone"]), "CLONE_OK", 0);
    const records = (await calls(f)).filter(r => !r.args.includes("/root/campaign-board-provision.sh"));
    expect(records[0].args).toEqual([...rootArgs, "/usr/bin/getent", "passwd", "board"]);
    expect(records[1].args).toEqual([...userArgs, "/usr/bin/mktemp", "-d", "/home/board/.campaign-board-stage-XXXXXXXX"]);
    for (const [i, name] of ["clone.sh", "MANIFEST.sha256"].entries()) {
      const target = `/home/board/.campaign-board-stage-Abcd1234/${name}`;
      const [create, fill, verify] = records.slice(2 + i * 3, 5 + i * 3);
      expect(create.args).toEqual([...userArgs, "/usr/bin/install", "-m", "0600", "/dev/null", target]);
      expect(fill.args).toEqual([...userArgs, "/usr/bin/dd", `of=${target}`, "conv=notrunc,nocreat", "status=none"]);
      expect(verify.args).toEqual([...userArgs, "/usr/bin/sha256sum", target]);
      expect(create.bytes).toBe(""); expect(verify.bytes).toBe("");
      expect(Buffer.from(fill.bytes, "base64")).toEqual(await fs.readFile(path.join(f.release, name === "clone.sh" ? "install/wsl/clone.sh" : name)));
    }
    expect(records).toHaveLength(9);
    for (const record of records) for (const token of record.args) expect(token).toMatch(/^[A-Za-z0-9._:/=@+,-]+$/);
    expect(records.at(-1)?.args).toEqual([...userArgs, "/usr/bin/bash", "--norc", "/home/board/.campaign-board-stage-Abcd1234/clone.sh", "example/board", y, commit]);
  });
  it.each(["node", "python", "claude-install", "deps", "browser", "configure", "doctor"])("runs %s using the resolved home", async step => {
    const f = await windowsFixture(); result(await phase(shell, f, [step]), "NODE_OK", 0);
    expect((await calls(f)).at(-1)?.args).toEqual([...userArgs, "/usr/bin/bash", "--norc", "/home/board/campaign-board/board.sh", "run", step]);
  });
  it.each(["clone", "node"])("maps owner contention and timeouts during %s", async step => {
    const f = await windowsFixture();
    for (const extra of [{ OWNER_BUSY: "1" }, { HANG: "owner", CAMPAIGN_BOARD_PHASE_TIMEOUT_MS: "1000" }]) {
      result(await phase(shell, f, [step], extra), "ROOT_WAIT", 20);
      expect((await calls(f)).at(-1)?.args).toContain("owner");
    }
  });
  it("normalizes a trailing home slash before staging and refuses root home", async () => {
    const f = await windowsFixture();
    result(await phase(shell, f, ["clone"], { ACCOUNT_HOME: "/home/board/" }), "CLONE_OK", 0);
    const stage = (await calls(f)).find(record => record.args.includes("/usr/bin/mktemp"));
    expect(stage?.args.at(-1)).toBe("/home/board/.campaign-board-stage-XXXXXXXX");
    result(await phase(shell, f, ["clone"], { ACCOUNT_HOME: "/" }), "HOME_INVALID", 20);
  });
  it('maps answers-ready owner contention to need-user ROOT_WAIT', async () => {
    const f = await windowsFixture();
    const response = await phase(shell, f, ['answers-ready'], { OWNER_BUSY: '1' }, 'board.ps1');
    result(response, 'ROOT_WAIT', 10);
    expect(response.stdout).toContain('status=need-user code=ROOT_WAIT');
    expect((await calls(f)).at(-1)?.args).toContain('owner');
  });
  it.skipIf(process.platform !== 'win32')("passes answers only as stdin and stops if the receiver fails", async () => {
    const f = await windowsFixture(), answers = Buffer.from(JSON.stringify({ name: "\u05e2\u05e1\u05e7", fact: "literal $() ' data" }));
    await fs.writeFile(path.join(f.state, "answers.json"), answers);
    result(await phase(shell, f, ["configure"]), "NODE_OK", 0);
    const records = await calls(f), receiver = records.find(r => r.args.at(-1) === "answers")!;
    expect(Buffer.from(receiver.bytes, "base64")).toEqual(answers);
    expect(receiver.args).toEqual([...userArgs, "/usr/bin/bash", "--norc", "/home/board/campaign-board/install/wsl/receive.sh", "answers"]);
    expect(records.every(r => r.args.every(arg => /^[\x00-\x7f]+$/.test(arg)))).toBe(true);
    await expect(fs.stat(path.join(f.state, "answers.json"))).rejects.toThrow();
    await fs.writeFile(path.join(f.state, "answers.json"), answers);
    await fs.rm(f.env.RECORD);
    result(await phase(shell, f, ["configure"], { FAIL_ACTION: "answers" }), "ROOT_FAILED", 20);
    expect((await calls(f)).at(-1)?.args.at(-1)).toBe("answers");
    expect(await fs.readFile(path.join(f.state, "answers.json"))).toEqual(answers);
  });
  it.skipIf(process.platform !== 'win32')("reports saved answers without disclosing them and replaces only that regular file", async () => {
    const f = await windowsFixture(), file = path.join(f.state, 'answers.json');
    const invoke = (args: string[]) => phase(shell, f, args, {}, 'board.ps1');
    result(await invoke(['answers-ready']), 'ANSWERS_NONE', 10);
    result(await invoke(['answers-ready', '--replace']), 'ANSWERS_NONE', 10);
    const privateText = JSON.stringify({ name: 'PRIVATE BUSINESS', fact: 'PRIVATE FACT' });
    await fs.writeFile(file, privateText);
    await fs.writeFile(path.join(f.state, 'untouched.json'), privateText);
    const present = await invoke(['answers-ready']);
    result(present, 'ANSWERS_PRESENT', 0);
    expect(present.stdout).not.toContain('PRIVATE');
    expect(await fs.readFile(file, 'utf8')).toBe(privateText);
    for (const args of [['answers-ready', '--wrong'], ['answers-ready', '--replace', 'extra']]) {
      expect((await invoke(args)).code).toBe(2);
      expect(await fs.readFile(file, 'utf8')).toBe(privateText);
    }
    result(await invoke(['answers-ready', '--replace']), 'ANSWERS_NONE', 10);
    await expect(fs.stat(file)).rejects.toThrow();
    expect(await fs.readFile(path.join(f.state, 'untouched.json'), 'utf8')).toBe(privateText);
    await fs.mkdir(file);
    result(await invoke(['answers-ready', '--replace']), 'ENTRY_STATE', 20);
    expect((await fs.stat(file)).isDirectory()).toBe(true);
  });
  it('preserves answers replaced during successful receipt', async () => {
    const f = await windowsFixture(), file = path.join(f.state, 'answers.json');
    const original = Buffer.from('{"name":"first","fact":"sent bytes"}');
    await fs.writeFile(file, original);
    result(await phase(shell, f, ['configure'], { REPLACE_DURING_RECEIPT: file }), 'NODE_OK', 0);
    expect(await fs.readFile(file, 'utf8')).toBe('replacement answers');
    expect(Buffer.from((await calls(f)).find(c => c.args.at(-1) === 'answers')!.bytes, 'base64')).toEqual(original);
  });
  it.skipIf(process.platform !== 'win32').each(['CONFIGURE_OK', 'CONFIGURE_PORTS_BUSY', 'CONFIGURE_BUSY'])('resumes step 8 after %s using one owned-user check', async code => {
    const f = await windowsFixture(), file = path.join(f.state, 'answers.json');
    const library = path.join(f.release, 'install/windows/lib/phases.ps1');
    await fs.writeFile(library, (await fs.readFile(library, 'utf8')).replace(/\r?\n/g, '\r\n'));
    await fs.writeFile(file, '{"name":"first","fact":"saved fact"}');
    result(await phase(shell, f, ['configure'], { CONFIGURE_RESULT: code }), code, code === 'CONFIGURE_OK' ? 0 : 10);
    await expect(fs.stat(file)).rejects.toThrow();
    await fs.rm(f.env.RECORD);
    result(await phase(shell, f, ['answers-ready'], {}, 'board.ps1'), code === 'CONFIGURE_OK' ? 'CONFIGURE_READY' : 'ANSWERS_RETAINED', 0);
    const records = await calls(f), checks = records.filter(c => c.args.includes('-s'));
    expect(checks).toHaveLength(1);
    expect(checks[0].args).toEqual([...userArgs, '/usr/bin/bash', '--norc', '-p', '-s']);
    expect(Buffer.from(checks[0].bytes, 'base64').toString()).not.toContain('\r');
    expect(records.some(c => c.args.includes('/usr/bin/install'))).toBe(false);
    expect(records.some(c => c.args.includes('owner'))).toBe(true);
  });
  it.skipIf(process.platform !== 'win32')('serializes replacement with configure receipt and releases the answers lock', async () => {
    const f = await windowsFixture(), harness = path.join(f.dir, 'answers-lock.ps1');
    await fs.writeFile(path.join(f.state, 'answers.json'), 'original');
    await fs.writeFile(harness, `$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
. (Join-Path $env:PHASE_LIB 'native.ps1')
. (Join-Path $env:PHASE_LIB 'entry.ps1')
. (Join-Path $env:PHASE_LIB 'phases.ps1')
function Send-WslInput {
    $busy = Invoke-PhaseAnswersReady -Replace
    if ($busy.Code -cne 'ANSWERS_BUSY' -or $busy.ExitCode -ne 10) { throw 'replacement was not locked' }
    return [pscustomobject]@{ TimedOut = $false; Code = ''; StdoutTruncated = $false; ExitCode = 0; Stdout = '@@board step=receive status=ok code=RECEIVE_OK' }
}
$configured = Invoke-PhaseLinuxStep configure
$replaced = Invoke-PhaseAnswersReady -Replace
@{ Configured = $configured; Replaced = $replaced } | ConvertTo-Json -Depth 5 -Compress
`);
    const value = await run(shell, ['-NoProfile', '-NonInteractive', '-File', harness], f.dir,
      { ...f.env, PHASE_LIB: path.join(f.release, 'install/windows/lib') });
    expect(value.code, value.stderr).toBe(0);
    expect(JSON.parse(value.stdout)).toMatchObject({ Configured: { Code: 'NODE_OK' }, Replaced: { Code: 'ANSWERS_NONE' } });
    await expect(fs.stat(path.join(f.state, 'answers.json'))).rejects.toThrow();
  });
  it.skipIf(process.platform === 'win32')('refuses answers symlinks in readiness, replacement and configure', async () => {
    const f = await windowsFixture(), file = path.join(f.state, 'answers.json'), target = path.join(f.dir, 'private.json');
    await fs.writeFile(target, 'private'); await fs.symlink(target, file);
    for (const args of [['answers-ready'], ['answers-ready', '--replace']]) result(await phase(shell, f, args, {}, 'board.ps1'), 'ENTRY_STATE', 20);
    result(await phase(shell, f, ['configure']), 'ENTRY_STATE', 20);
    expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(target, 'utf8')).toBe('private');
  });
  it("returns one silent result object and uses the production timeout budgets", async () => {
    const f = await windowsFixture(), harness = path.join(f.dir, "budgets.ps1");
    await fs.writeFile(harness, `$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
. (Join-Path $env:PHASE_LIB 'native.ps1')
. (Join-Path $env:PHASE_LIB 'entry.ps1')
. (Join-Path $env:PHASE_LIB 'phases.ps1')
$script:actualWsl = \${function:Invoke-Wsl}
$script:budgets = @()
function Invoke-Wsl {
    param($User, $Arguments, [byte[]]$Stdin = @(), [int]$TimeoutMs = 120000, [Alias('Home')][string]$LinuxHome)
    $script:budgets += @{ Arguments = $Arguments; TimeoutMs = $TimeoutMs }
    & $script:actualWsl @PSBoundParameters
}
$results = @(Invoke-PhaseProvision)
foreach ($step in @('node', 'python', 'claude-install', 'deps', 'browser', 'configure', 'doctor', 'claude-status')) {
    $results += Invoke-PhaseLinuxStep $step
}
@{ Results = $results; Budgets = $script:budgets } | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $env:RESULT -Encoding UTF8
`);
    const output = path.join(f.dir, "budgets.json");
    const value = await run(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", harness], f.dir,
      { ...f.env, PHASE_LIB: path.join(f.release, "install/windows/lib"), RESULT: output });
    expect(value).toMatchObject({ code: 0, stdout: "", stderr: "" });
    const record = JSON.parse((await fs.readFile(output, "utf8")).replace(/^\uFEFF/, ""));
    expect(record.Results).toHaveLength(9);
    for (const item of record.Results) {
      expect(Object.keys(item).sort()).toEqual(["Code", "ExitCode", "LastLine", "Status"]);
      expect(item.Status).toBe("ok"); expect(item.ExitCode).toBe(0);
      expect(item.LastLine).toMatch(/^@@board step=/);
    }
    const actions = record.Budgets.filter((b: { Arguments: string[] }) => b.Arguments[0] === "/usr/bin/env" && !b.Arguments.includes("owner"));
    expect(actions.map((b: { TimeoutMs: number }) => b.TimeoutMs)).toEqual([1800000, 300000, 300000]);
    const steps = record.Budgets.filter((b: { Arguments: string[] }) => b.Arguments.includes("run"));
    expect(steps.map((b: { TimeoutMs: number }) => b.TimeoutMs)).toEqual([900000, 900000, 1200000, 1800000, 1800000, 1800000, 300000, 120000]);
  });
  it("accepts preceding notices and skip results but rejects exit disagreement", async () => {
    const f = await windowsFixture();
    const line = "@@board step=node status=skip code=NODE_PRESENT\n";
    result(await phase(shell, f, ["node"], { BAD_OUTPUT: "notice\n" + line + "\n" }), "NODE_PRESENT", 0);
    result(await phase(shell, f, ["node"], { BAD_OUTPUT: line, RESULT_EXIT: "20" }), "PROTOCOL_ERROR", 20);
    result(await phase(shell, f, ["node"], { BAD_OUTPUT: "@@board step=node status=running code=STEP_BUSY\n", RESULT_EXIT: "30" }), "STEP_BUSY", 10);
  });
  it("rejects an invalid saved name and a mismatching explicit account", async () => {
    const f = await windowsFixture();
    result(await phase(shell, f, ["provision", "someone-else"]), "USAGE", 20);
    await fs.writeFile(path.join(f.state, "linux-user.json"), JSON.stringify({ name: "root" }));
    result(await phase(shell, f, ["linux-name"], { CAMPAIGN_BOARD_WINDOWS_NAME: "root", SELECT_NAME: "1" }), "LINUX_NAME_SAVED", 0);
    expect(JSON.parse(await fs.readFile(path.join(f.state, "linux-user.json"), "utf8"))).toEqual({ name: "board" });
  });
  it.each([["provision", "packages", "PROVISION_TIMEOUT"], ["node", "node", "STEP_TIMEOUT"]])("maps %s timeouts", async (step, action, code) => {
    const f = await windowsFixture(); result(await phase(shell, f, [step], { HANG: action, CAMPAIGN_BOARD_PHASE_TIMEOUT_MS: "1000" }), code, 20);
  });
});

const bash = process.platform !== "win32";
const python = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout?.trim();
async function cloneFixture(ignoreRules = "node_modules/\n.env.local\n") {
  const dir = await directory(), home = path.join(dir, "account"), repo = path.join(dir, "repo");
  await fs.mkdir(repo); await fs.mkdir(home);
  await exec("git", ["init", "-q", "--object-format=sha1", repo]);
  const git = (...args: string[]) => exec("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
  await fs.writeFile(path.join(repo, "board.sh"), "hello\n"); await fs.writeFile(path.join(repo, "other.txt"), "other\n");
  await fs.chmod(path.join(repo, "board.sh"), 0o755);
  await fs.writeFile(path.join(repo, ".gitattributes"), "/CLAUDE.md export-ignore\n/docs export-ignore\n");
  await fs.writeFile(path.join(repo, ".gitignore"), ignoreRules);
  await fs.writeFile(path.join(repo, "CLAUDE.md"), "trusted instructions\n");
  await fs.mkdir(path.join(repo, "docs")); await fs.writeFile(path.join(repo, "docs/private.txt"), "private\n");
  await fs.writeFile(path.join(repo, "unicode\u2028name.txt"), "line separator in name\n");
  await fs.writeFile(path.join(repo, "INSTALL-WITH-CLAUDE.md"), "instructions X\n");
  await git("add", "."); await git("add", "-f", "CLAUDE.md", "docs/private.txt"); await git("commit", "-qm", "X");
  const x = (await git("rev-parse", "HEAD")).stdout.trim();
  const rawTree = (await git("ls-tree", "-rz", x)).stdout;
  const allNames = rawTree.split("\0").filter(Boolean).map(record => record.slice(record.indexOf("\t") + 1));
  const prefixes = (name: string) => name.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"));
  const attrs = exec("git", ["check-attr", "--cached", "-z", "--stdin", "export-ignore"], { cwd: repo });
  attrs.child.stdin!.end([...new Set(allNames.flatMap(prefixes))].join("\0") + "\0");
  const fields = (await attrs).stdout.split("\0"), ignored = new Set<string>();
  for (let i = 0; i + 2 < fields.length; i += 3) if (fields[i + 2] === "set") ignored.add(fields[i]);
  const names = allNames.filter(name => !prefixes(name).some(prefix => ignored.has(prefix))).map(name => "campaign-council/" + name);
  const zip = path.join(dir, "release.zip");
  await writeClientZip(zip, async (name: string) => { const data = await fs.readFile(path.join(repo, name)); return { size: data.length, read: async () => data }; }, names, rawTree, x);
  const manifest = (await exec("unzip", ["-p", zip, "campaign-council/MANIFEST.sha256"])).stdout;
  expect(manifest).not.toContain("  CLAUDE.md"); expect(manifest).not.toContain("  docs/private.txt");
  expect(manifest).toContain("  unicode\u2028name.txt\n");
  await fs.writeFile(path.join(repo, "INSTALL-WITH-CLAUDE.md"), "instructions Y\n");
  await git("commit", "-qam", "Y");
  const sha = (await git("rev-parse", "HEAD")).stdout.trim();
  const bare = path.join(dir, "origin.git"); await exec("git", ["clone", "-q", "--bare", repo, bare]);
  const env = { ...process.env, HOME: path.join(dir, "trap"), CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_CLONE_HOME: home,
    CAMPAIGN_BOARD_CLONE_URL: `file://${bare}`, CAMPAIGN_BOARD_PYTHON: python };
  const invoke = async (revision = sha, extra = {}, header = x, stageMode = 0o700) => {
    const stage = await fs.mkdtemp(path.join(home, ".campaign-board-stage-xx")); await fs.chmod(stage, stageMode);
    await fs.copyFile(path.join(root, "install/wsl/clone.sh"), path.join(stage, "clone.sh"));
    await fs.writeFile(path.join(stage, "MANIFEST.sha256"), manifest);
    return run("/bin/bash", ["--norc", path.join(stage, "clone.sh"), "example/board", revision, header], dir, { ...env, ...extra });
  };
  return { dir, home, repo, bare, git, sha, x, invoke, env };

}
describe.skipIf(!bash || !python || process.getuid?.() === 0)("Linux clone body with a local bare repository", { timeout: 120000 }, () => {
  it("verifies X's manifest against Y, ignores HOME and reuses a good folder without writes", async () => {
    const f = await cloneFixture(); result(await f.invoke(), "CLONE_OK", 0);
    const file = path.join(f.home, "campaign-board/board.sh"), before = await fs.stat(file);
    const index = path.join(f.home, "campaign-board/.git/index"), indexBefore = await fs.stat(index);
    result(await f.invoke(), "CLONE_PRESENT", 0);
    expect((await fs.stat(file)).mtimeMs).toBe(before.mtimeMs); expect((await fs.stat(index)).mtimeMs).toBe(indexBefore.mtimeMs);
    await expect(fs.stat(f.env.HOME!)).rejects.toThrow();
  });
  it.each(["changed", "extra", "missing", "mode", "ignored"])("rejects a %s tracked file and removes temporary checkout", async mode => {
    const f = await cloneFixture();
    if (mode === "mode") await fs.chmod(path.join(f.repo, "other.txt"), 0o755);
    if (mode === "ignored") await fs.writeFile(path.join(f.repo, "CLAUDE.md"), "untrusted\n");
    if (mode === "changed") await fs.writeFile(path.join(f.repo, "board.sh"), "changed\n");
    if (mode === "extra") await fs.writeFile(path.join(f.repo, "extra.txt"), "extra\n");
    if (mode === "missing") await fs.rm(path.join(f.repo, "other.txt"));
    await f.git("add", "-A"); await f.git("commit", "-qm", "bad");
    const bad = (await f.git("rev-parse", "HEAD")).stdout.trim(); await f.git("push", f.bare, "HEAD:refs/heads/bad");
    result(await f.invoke(bad), "CLONE_MISMATCH", 20);
    expect(await fs.readdir(f.home)).toEqual([]);
  });
  it.each(["head", "bytes", "extra", "missing", "link", "mode", "parent-link", "head-link"])("preserves an existing bad folder (%s)", async mode => {
    const f = await cloneFixture(); result(await f.invoke(), "CLONE_OK", 0);
    const folder = path.join(f.home, "campaign-board"), file = path.join(folder, "board.sh");
    if (mode === "head") {
      await exec("git", ["-C", folder, "fetch", f.bare, f.x]);
      await exec("git", ["-C", folder, "checkout", "--detach", f.x]);
    }
    if (mode === "mode") await fs.chmod(file, 0o644);
    if (mode === "parent-link") { await fs.rm(path.join(folder, "docs"), { recursive: true }); await fs.symlink(path.join(f.repo, "docs"), path.join(folder, "docs")); }
    if (mode === "head-link") { await fs.rm(path.join(folder, ".git/HEAD")); await fs.symlink(path.join(f.repo, ".git/HEAD"), path.join(folder, ".git/HEAD")); }
    if (mode === "bytes") await fs.writeFile(file, "buyer bytes\n");
    if (mode === "extra") await fs.writeFile(path.join(folder, "extra"), "buyer data\n");
    if (mode === "missing") await fs.rm(file);
    if (mode === "link") { await fs.rm(file); await fs.symlink(path.join(f.repo, "board.sh"), file); }
    const before = await fs.stat(folder);
    result(await f.invoke(), "CLONE_FOLDER_EXISTS", 10);
    expect((await fs.stat(folder)).mtimeMs).toBe(before.mtimeMs);
    if (mode === "bytes") expect(await fs.readFile(file, "utf8")).toBe("buyer bytes\n");
  });
  it("refuses hostile existing Git config without loading it", async () => {
    const f = await cloneFixture(); result(await f.invoke(), "CLONE_OK", 0);
    const folder = path.join(f.home, "campaign-board"), marker = path.join(f.dir, "executed"), evil = path.join(f.dir, "evil.sh");
    await fs.writeFile(evil, `#!/bin/bash\ntouch '${marker}'\nexit 1\n`, { mode: 0o700 });
    await fs.writeFile(path.join(folder, ".git/config"), `[core]\nrepositoryformatversion = 1\nfsmonitor = ${evil}\naskPass = ${evil}\n[extensions]\npartialClone = evil\n[remote "evil"]\nurl = file://${f.bare}\npromisor = true\nuploadpack = ${evil}\n[include]\npath = ${evil}\n`);
    await fs.mkdir(path.join(folder, "node_modules")); await fs.writeFile(path.join(folder, "node_modules/kept"), "buyer");
    await fs.writeFile(path.join(folder, ".env.local"), "secret");
    const before = await fs.readFile(path.join(folder, ".git/config"));
    result(await f.invoke(), "CLONE_FOLDER_EXISTS", 10);
    expect(await fs.readFile(path.join(folder, ".git/config"))).toEqual(before);
    expect(await fs.readFile(path.join(folder, ".env.local"), "utf8")).toBe("secret");
    await expect(fs.stat(marker)).rejects.toThrow();
    await fs.writeFile(path.join(folder, "other.txt"), "changed");
    result(await f.invoke(), "CLONE_FOLDER_EXISTS", 10); await expect(fs.stat(marker)).rejects.toThrow();
  });
  it.each(["config", "config-link", "commondir", "alternates", "attributes", "hook", "objects", "objects-link"])("refuses unsafe existing Git metadata (%s)", async kind => {
    const f = await cloneFixture(); result(await f.invoke(), "CLONE_OK", 0);
    const metadata = path.join(f.home, "campaign-board/.git");
    if (kind === "config") await fs.appendFile(path.join(metadata, "config"), "[include]\npath = /tmp/hostile\n");
    if (kind === "config-link") { await fs.rm(path.join(metadata, "config")); await fs.symlink(path.join(f.repo, ".git/config"), path.join(metadata, "config")); }
    for (const [key, name] of [["commondir", "commondir"], ["alternates", "objects/info/alternates"], ["attributes", "info/attributes"], ["hook", "hooks/pre-commit"]]) {
      if (kind === key) { await fs.mkdir(path.dirname(path.join(metadata, name)), { recursive: true }); await fs.writeFile(path.join(metadata, name), "hostile\n"); }
    }
    if (kind.startsWith("objects")) {
      await fs.rm(path.join(metadata, "objects"), { recursive: true });
      if (kind === "objects-link") await fs.symlink(path.join(f.repo, ".git/objects"), path.join(metadata, "objects"));
    }
    result(await f.invoke(), "CLONE_FOLDER_EXISTS", 10);
  });
  it.each(["node_modules", "yarn"])("rejects re-included extras in partly ignored %s", async kind => {
    const rules = kind === "node_modules" ? "node_modules/*\n!node_modules/keep\n" : await fs.readFile(path.join(root, ".gitignore"), "utf8");
    const f = await cloneFixture(rules); result(await f.invoke(), "CLONE_OK", 0);
    const extra = path.join(f.home, "campaign-board", kind === "node_modules" ? "node_modules/keep" : ".yarn/releases/x");
    await fs.mkdir(path.dirname(extra), { recursive: true });
    await fs.writeFile(extra, "buyer data\n");
    result(await f.invoke(), "CLONE_FOLDER_EXISTS", 10);
    expect(await fs.readFile(extra, "utf8")).toBe("buyer data\n");
  });
  it.each([
    ["node_modules/*\n!node_modules/keep/\n", "node_modules/keep/buyer.txt"],
    ["/node_modules\n!node_modules/\n", "node_modules/x"],
    ["node_modules/*\n!node_modules/keep/\nnode_modules/keep/*\n!node_modules/keep/buyer.txt\n", "node_modules/keep/buyer.txt"],
  ])("rejects extras re-included by a directory-only negation (%s)", async (rules, name) => {
    const f = await cloneFixture(rules); result(await f.invoke(), "CLONE_OK", 0);
    const extra = path.join(f.home, "campaign-board", name);
    await fs.mkdir(path.dirname(extra), { recursive: true });
    await fs.writeFile(extra, "buyer data\n");
    result(await f.invoke(), "CLONE_FOLDER_EXISTS", 10);
    expect(await fs.readFile(extra, "utf8")).toBe("buyer data\n");
  });
  it("descends into a content-only ignored container and accepts ignored children", async () => {
    const f = await cloneFixture("node_modules/*\n!node_modules/keep\n"); result(await f.invoke(), "CLONE_OK", 0);
    const modules = path.join(f.home, "campaign-board/node_modules");
    await fs.mkdir(modules); await fs.writeFile(path.join(modules, "ignored"), "buyer data\n");
    result(await f.invoke(), "CLONE_PRESENT", 0);
  });
  it.each(["empty", "unrelated-loose", "loose", "packed"])("checks existing HEAD object presence (%s)", async kind => {
    const f = await cloneFixture(); result(await f.invoke(), "CLONE_OK", 0);
    const folder = path.join(f.home, "campaign-board"), objects = path.join(folder, ".git/objects");
    if (kind === "packed") {
      await exec("git", ["-C", folder, "repack", "-ad"]);
      expect((await fs.readdir(path.join(objects, "pack"))).some(name => name.endsWith(".idx"))).toBe(true);
      await expect(fs.stat(path.join(objects, f.sha.slice(0, 2), f.sha.slice(2)))).rejects.toThrow();
    } else {
      await fs.rm(objects, { recursive: true }); await fs.mkdir(objects);
      if (kind !== "empty") {
        const revision = kind === "loose" ? f.sha : f.x;
        const name = path.join(revision.slice(0, 2), revision.slice(2));
        await fs.mkdir(path.join(objects, revision.slice(0, 2)));
        await fs.copyFile(path.join(f.repo, ".git/objects", name), path.join(objects, name));
      }
    }
    result(await f.invoke(), ["loose", "packed"].includes(kind) ? "CLONE_PRESENT" : "CLONE_FOLDER_EXISTS", ["loose", "packed"].includes(kind) ? 0 : 10);
  });
  it.each(["directory-rule", "repository-rules"])("prunes 20,000 ignored node_modules files and accepts sample hooks (%s)", async kind => {
    const rules = kind === "directory-rule" ? "node_modules/\n.env.local\n" : await fs.readFile(path.join(root, ".gitignore"), "utf8");
    if (kind === "repository-rules") expect(rules.split("\n")).toContain("/node_modules");
    const f = await cloneFixture(rules); result(await f.invoke(), "CLONE_OK", 0);
    const folder = path.join(f.home, "campaign-board"), modules = path.join(folder, "node_modules");
    await fs.mkdir(modules); await fs.mkdir(path.join(folder, ".git/hooks"));
    await fs.writeFile(path.join(folder, ".git/hooks/pre-commit.sample"), "sample");
    await fs.writeFile(path.join(folder, ".env.local"), "secret");
    // An unreadable ignored directory proves pruning, not just a fast full walk.
    await fs.mkdir(path.join(modules, "unreadable"), { mode: 0o700 });
    for (let batch = 0; batch < 200; batch++) await Promise.all(Array.from({ length: 100 }, (_, i) => fs.writeFile(path.join(modules, String(batch * 100 + i)), "x")));
    await fs.chmod(path.join(modules, "unreadable"), 0);
    const start = Date.now();
    try { result(await f.invoke(), "CLONE_PRESENT", 0); }
    finally { await fs.chmod(path.join(modules, "unreadable"), 0o700); }
    expect(Date.now() - start).toBeLessThan(30000);
    expect(await fs.readFile(path.join(folder, ".env.local"), "utf8")).toBe("secret");
  });
  it("normalizes one trailing home slash and refuses root home", async () => {
    const f = await cloneFixture();
    result(await f.invoke(f.sha, { CAMPAIGN_BOARD_CLONE_HOME: f.home + "/" }), "CLONE_OK", 0);
    result(await f.invoke(f.sha, { CAMPAIGN_BOARD_CLONE_HOME: "/" }), "HOME_INVALID", 20);
  });
  it("rejects header disagreement and unsafe stage permissions", async () => {
    const f = await cloneFixture(); result(await f.invoke(f.sha, {}, f.sha), "CLONE_MISMATCH", 20);
    result(await f.invoke(f.sha, {}, f.x, 0o755), "CLONE_STAGE_FAILED", 20);
  });
  it("sweeps only stale real temporary directories", async () => {
    const f = await cloneFixture();
    for (const name of [".campaign-board-clone-old", ".campaign-board-stage-old", ".campaign-board-clone-new"]) await fs.mkdir(path.join(f.home, name));
    const old = new Date(Date.now() - 1900000);
    for (const name of [".campaign-board-clone-old", ".campaign-board-stage-old"]) await fs.utimes(path.join(f.home, name), old, old);
    await fs.symlink(f.repo, path.join(f.home, ".campaign-board-clone-link"));
    result(await f.invoke(), "CLONE_OK", 0);
    expect((await fs.readdir(f.home)).sort()).toEqual([".campaign-board-clone-link", ".campaign-board-clone-new", "campaign-board"]);
  });
  it("refuses test hooks outside test mode and refuses a root account record", async () => {
    const f = await cloneFixture(); result(await f.invoke(f.sha, { CAMPAIGN_BOARD_TEST: "0" }), "CLONE_ARGUMENTS", 20);
    const id = path.join(f.dir, "id"); await fs.writeFile(id, "#!/bin/bash\nprintf '0\\n'\n", { mode: 0o700 });
    result(await f.invoke(f.sha, { CAMPAIGN_BOARD_CLONE_ID: id }), "RUN_AS_ROOT", 20);
  });
});
it.skipIf(!bash || !python || process.getuid?.() !== 0)("refuses the actual root UID even with test mode", async () => {
  const dir = await directory();
  result(await run("/bin/bash", ["--norc", path.join(root, "install/wsl/clone.sh"), "example/board", commit, commit], dir,
    { ...process.env, CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_PYTHON: python }), "RUN_AS_ROOT", 20);
});
describe("phase static contracts", () => {
  it("login-wait probes at least once before it can report a timeout", async () => {
    const source = await fs.readFile("install/windows/lib/phases.ps1", "utf8");
    const body = source.slice(source.indexOf("function Invoke-PhaseLoginWait"), source.indexOf("function Get-PhaseShortcutProfile"));
    expect(body).toMatch(/\bdo \{\s*(?:#.*\s*)*\$result = Invoke-PhaseLinuxStep 'claude-status' \$Name/);
    expect(body).toMatch(/\} while \(\$clock\.ElapsedMilliseconds -lt \$deadline\)\s*return \(New-PhaseResult 'need-user' 'CLAUDE_LOGIN_TIMEOUT'\)/);
    expect(body).not.toMatch(/\n\s*while \(/);
  });
  it("keeps owner waits separate from ordinary timeout guidance", async () => {
    const messages = JSON.parse(await fs.readFile("install/messages-he.json", "utf8"));
    expect(messages.ROOT_WAIT).toBe("המחשב עסוק בשלב הקודם. צריך להמתין ואז להדביק שוב את המשפט.");
    expect(messages.STEP_TIMEOUT).toBe("השלב נמשך יותר מדי זמן. צריך לנסות שוב, ואם זה חוזר לפנות לעזרה.");
  });
  it("gates hooks, does not read shell HOME, and keeps libraries silent", async () => {
    const source = await fs.readFile("install/wsl/clone.sh", "utf8");
    expect(source).not.toMatch(/\$(?:HOME\b|\{HOME)|environ(?:\.get\(["']HOME|\[["']HOME)/);
    expect(source).toContain('CAMPAIGN_BOARD_TEST');
    expect(source).toMatch(/if .*test_mode/);
    const embedded = source.split("<<'PY'\n")[1].split("\nPY\n")[0];
    if (python) {
      const check = spawnSync(python, ["-c", `import ast, sys
root = ast.parse(sys.stdin.read())
for node in ast.walk(root):
    if isinstance(node, ast.If) and isinstance(node.test, ast.BoolOp):
        text = ast.unparse(node.test)
        if "not test_mode" in text and "hooks" in text:
            assert any(isinstance(child, ast.Raise) for child in ast.walk(node))
            break
else:
    raise AssertionError("missing production hook refusal")
def visit(node, guarded=False):
    if isinstance(node, ast.If):
        guarded = guarded or ast.unparse(node.test).startswith("test_mode and ")
    if isinstance(node, ast.Constant) and node.value == "protocol.file.allow=always":
        assert guarded, "file transport outside test gate"
    for child in ast.iter_child_nodes(node):
        visit(child, guarded)
visit(root)
`, ], { encoding: "utf8", input: embedded });
      expect(check.status).toBe(0);
      expect(check.stderr).toBe("");
    }
    expect(source).toContain('protocol.file.allow=always');
    expect(source).toContain('GIT_ATTR_NOSYSTEM="1"');
    expect(source).toContain('core.excludesFile=/dev/null');
    expect(source).toContain('GIT_ASKPASS="/usr/bin/false"');
    expect(source).toContain('core.askPass=/usr/bin/false');
    expect(source).toContain('protocol.file.allow=never');
    const library = await fs.readFile("install/windows/lib/phases.ps1", "utf8");
    expect(library).not.toMatch(/Write-Host|Write-Output|\[Console\]|--terminate/);
    expect(library).toMatch(/^[\x00-\x7f]*$/);
  });
});

it("keeps login launch and polling hooks test-only, uses the system directory and never selects identity fields", async () => {
  const phases = await fs.readFile("install/windows/lib/phases.ps1", "utf8");
  const native = await fs.readFile("install/windows/lib/native.ps1", "utf8");
  const window = native.match(/^function Start-WslWindow\b[^]*?^}/m)?.[0];
  expect(window).toBeDefined();
  expect(phases).toContain("Start-WslWindow -User $account.Name -Home $resolved.Home");
  expect(phases).not.toMatch(/wsl\.exe/i);
  const login = phases.slice(phases.indexOf("function Invoke-PhaseClaudeLogin")) + window;
  expect(login).toContain("[Environment]::SystemDirectory");
  expect(login).not.toMatch(/SystemRoot|Get-Command|where.exe/);
  expect(login).toContain("ConvertTo-WindowsArgument");
  expect(window).toContain("Test-NativeArguments $arguments");
  expect(login).toContain("Test-WslUser"); expect(login).toContain("Test-WslHome");
  for (const hook of ["CAMPAIGN_BOARD_LOGIN_INTERVAL_MS", "CAMPAIGN_BOARD_LOGIN_DEADLINE_MS", "CAMPAIGN_BOARD_LOGIN_START_RECORD", "CAMPAIGN_BOARD_WSL_EXE"]) {
    expect(login).toMatch(new RegExp("if \\(\\$env:CAMPAIGN_BOARD_TEST -ceq '1'[^\\n]*" + hook));
  }
  for (const file of ["install/windows/lib/phases.ps1", "install/wsl/login-window.sh", "install/steps/claude-status.sh", "install/lib/linux-auth.py"]) {
    expect(await fs.readFile(file, "utf8")).not.toMatch(/email|orgId|orgName|accountUuid/);
  }
});
