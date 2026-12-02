import { spawn, spawnSync, ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { powershells } from "./shells";

const repo = process.cwd();
const read = (file: string) => fs.readFileSync(file, "utf8");
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
function write(file: string, text: string, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode });
}
let base: string, root: string, state: string, env: NodeJS.ProcessEnv;
const children: ChildProcess[] = [];
const shellBody = `function read() { if [ "$*" != "-r -t 600" ]; then builtin read "$@"; return $?; fi; printf 'WAIT:%s\\n' "$*"; }
launcher="$1/install/wsl/launch.sh"; shift
source "$launcher" --test "$@"`;
function run(setup = "", args: string[] = []) {
  return spawnSync("/bin/bash", ["--norc", "-p", "-c", setup + "\n" + shellBody, "test", root, ...args], { env, input: "\n", encoding: "utf8", timeout: 15000 });
}
function start(pause = false) {
  const child = spawn("/bin/bash", ["--norc", "-p", "-c", pause ? shellBody.replace("; }\n", "; builtin read -r -t 600; }\n") : shellBody, "test", root], { env, stdio: ["pipe", "pipe", "pipe"] });
  let output = ""; child.stdout!.on("data", b => { output += b; }); child.stderr!.on("data", b => { output += b; });
  const done = new Promise<number | null>(resolve => child.on("close", resolve));
  children.push(child); return { child, done, output: () => output };
}
async function until(check: () => boolean, timeout = 10000) {
  const end = Date.now() + timeout;
  while (!check() && Date.now() < end) await new Promise(r => setTimeout(r, 30));
  expect(check()).toBe(true);
}
function message(key: string) { return JSON.parse(read(path.join(root, "install/messages-he.json")))[key]; }

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("WSL visible launcher lifecycle", { timeout: 30000 }, () => {
  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-launch ")));
    root = path.join(base, "campaign-board"); state = path.join(base, "state");
    fs.cpSync(path.join(repo, "install"), path.join(root, "install"), { recursive: true });
    env = { ...process.env, CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_STATE_DIR: state, CAMPAIGN_BOARD_HTTP_SECONDS: "1", NEXT_TELEMETRY_DISABLED: "0" };
    const fake = (name: string, body: string) => { const file = path.join(base, name); write(file, '#!/bin/bash\n' + body + '\n', 0o700); env[`CAMPAIGN_BOARD_${name.toUpperCase()}`] = file; return file; };
    fake("uname", 'case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac');
    env.CAMPAIGN_BOARD_OS_RELEASE = path.join(base, "os-release"); write(env.CAMPAIGN_BOARD_OS_RELEASE, 'ID=ubuntu\nVERSION_ID="24.04"\n');
    const cli = fake("claude", 'exit 0'); fake("claude_check", '[ -x "$1" ]');
    write(path.join(state, "env"), `export CAMPAIGN_COUNCIL_CLAUDE_BIN=${quote(cli)}\n`);
    fake("curl", `[ -f ${quote(path.join(base, "http-fail"))} ] && echo 503 || echo 200`);
    fake("browser", `printf '%s\\n' "$@" >> ${quote(path.join(base, "browser.args"))}; [ ! -f ${quote(path.join(base, "browser-fail"))} ]`);
    const version = JSON.parse(read(path.join(root, "install/tools.lock.json"))).node.version;
    write(path.join(state, `tools/node-v${version}-linux-x64/bin/node`), `#!${process.execPath}
const fs = require('node:fs'), cp = require('node:child_process'), base = ${JSON.stringify(base)};
const args = process.argv.slice(2);
if (args[0] === '--input-type=module') {
 fs.writeFileSync(base + '/resolver.env', JSON.stringify(process.env));
 if (fs.existsSync(base + '/resolver-timeout')) cp.spawnSync('/bin/sleep', ['20']);
 console.log('/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe');
 process.exit(fs.existsSync(base + '/resolver-fail') ? 1 : 0);
}
if (args[0]?.endsWith('/doctor.mjs')) {
 fs.writeFileSync(base + '/doctor.args', JSON.stringify({args, env:process.env}));
 if (fs.existsSync(base + '/doctor-wait')) cp.spawnSync('/bin/sleep', ['4']);
 process.exit(fs.existsSync(base + '/doctor-fail') ? 1 : 0);
}
if (args[1] === 'port') { if (fs.existsSync(base + '/ports-busy')) process.exit(1); console.log('4310'); process.exit(0); }
const r = cp.spawnSync(${JSON.stringify(process.execPath)}, args, {stdio:'inherit'}); process.exit(r.status ?? 2);
`, 0o700);
    write(path.join(root, ".env.local"), 'PREVIEW_PORT=4326\n');
    write(path.join(root, "node_modules/.bin/next"), `#!/bin/bash\nprintf '%s\\n' "$@" "$PATH" "$PREVIEW_PORT" >> ${quote(path.join(base, "next.args"))}\nprintf '%s' "\${CAMPAIGN_BOARD_POWERSHELL_PATH-unset}" > ${quote(path.join(base, "next.powershell"))}\nprintf '%s' "\${NEXT_TELEMETRY_DISABLED-unset}" > ${quote(path.join(base, "next.telemetry"))}\nwhile [ ! -f ${quote(path.join(base, "release"))} ]; do /bin/sleep .1; done\n`, 0o700);
    // The shared protocol identity implementation has its own platform tests.
    fs.appendFileSync(path.join(root, "install/lib/protocol.sh"), `\ncb_proc_started() { /usr/bin/perl -e 'exit(kill(0,$ARGV[0]) ? 0 : 1)' "$1" || return 1; printf 'fixture:%s\\n' "$1"; }\n`);
  });
  afterEach(async () => {
    for (const child of children.splice(0)) if (child.exitCode === null) child.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 200)); fs.rmSync(base, { recursive: true, force: true });
  });
  it("refuses root before loading the environment and waits", () => {
    const r = run('function /usr/bin/id() { echo 0; }');
    expect(r.status).toBe(20); expect(r.stdout).toContain('RUN_AS_ROOT'); expect(r.stdout).toContain(message('RUN_AS_ROOT')); expect(r.stdout).toContain('WAIT:-r -t 600');
    expect(message('RUN_AS_ROOT')).not.toContain('התקנה');
    expect(fs.existsSync(path.join(base, 'doctor.args'))).toBe(false);
  });
  it.each([['doctor-fail', 'launcher.doctor'], ['ports-busy', 'launcher.ports'], ['http-fail', 'launcher.timeout']])("shows %s and waits", (file, key) => {
    write(path.join(base, file), ''); const r = run();
    expect(r.status, r.stderr).toBe(20); expect(r.stdout).toContain(message(key)); expect(r.stdout).toContain('WAIT:-r -t 600');
    expect(fs.existsSync(path.join(state, 'server.json'))).toBe(false);
  });
  it("starts once, publishes its record, reopens the browser and cleans up on normal exit", async () => {
    const first = start(); await until(() => fs.existsSync(path.join(base, 'browser.args')));
    const record = JSON.parse(read(path.join(state, 'server.json')));
    expect(read(path.join(base, 'next.telemetry'))).toBe('1');
    expect(record).toEqual({ pid: expect.any(Number), started: `fixture:${record.pid}`, port: 4310, boardRoot: root });
    expect(read(path.join(base, 'next.args'))).toContain('dev\n-H\n127.0.0.1\n--port\n4310\n');
    expect(JSON.parse(read(path.join(base, 'doctor.args'))).env.PORT).toBe('4310');
    expect(read(path.join(base, 'next.args'))).toContain(':/usr/bin:/bin\n4326\n');
    await until(() => first.output().includes(message('launcher.win.keep_open')));
    const second = run(); expect(second.status, second.stderr).toBe(0); expect(second.stdout).toContain(message('launcher.already_open'));
    expect(read(path.join(base, 'browser.args'))).toBe('http://127.0.0.1:4310\n'.repeat(2));
    expect(read(path.join(base, 'next.args')).match(/^dev$/gm)).toHaveLength(1);
    write(path.join(base, 'release'), ''); expect(await first.done).toBe(0);
    expect(first.output()).not.toContain('WAIT:'); expect(fs.existsSync(path.join(state, 'server.json'))).toBe(false);
  });
  it("reports already starting during doctor", async () => {
    write(path.join(base, 'doctor-wait'), ''); const first = start();
    await until(() => fs.existsSync(path.join(base, 'doctor.args')));
    const second = run(); expect(second.status, second.stderr).toBe(10); expect(second.stdout).toContain(message('launcher.already_starting')); expect(second.stdout).toContain('WAIT:');
    write(path.join(base, 'release'), ''); await first.done;
  });
  it.each([false, true])("signal cleanup kills only its server and preserves replacement records (%s)", async replace => {
    const unrelated = spawn('/bin/sleep', ['20']); children.push(unrelated);
    const first = start(); await until(() => fs.existsSync(path.join(base, 'browser.args')));
    const file = path.join(state, 'server.json'), owned = JSON.parse(read(file));
    if (replace) write(file, JSON.stringify({ ...owned, pid: unrelated.pid, started: `fixture:${unrelated.pid}` }));
    first.child.kill('SIGTERM'); await first.done;
    expect(() => process.kill(owned.pid, 0)).toThrow(); expect(() => process.kill(unrelated.pid!, 0)).not.toThrow();
    expect(fs.existsSync(file)).toBe(replace); expect(first.output()).not.toContain('WAIT:');
  });
  it("prints a usable URL when opening the browser fails", async () => {
    write(path.join(base, 'browser-fail'), ''); const first = start();
    await until(() => first.output().includes('http://127.0.0.1:4310'));
    expect(first.output()).toContain(message('launcher.win.url').replace('{url}', 'http://127.0.0.1:4310'));
    write(path.join(base, 'release'), ''); await first.done;
  });
  it("releases startup locks while doctor failure is still waiting for Enter", async () => {
    write(path.join(base, 'doctor-fail'), ''); const first = start(true);
    await until(() => first.output().includes('WAIT:'));
    expect(first.child.exitCode).toBeNull();
    const second = run();
    expect(second.status, second.stderr).toBe(20);
    expect(second.stdout).toContain(message('launcher.doctor'));
    expect(second.stdout).not.toContain(message('launcher.already_starting'));
    first.child.stdin!.end('\n'); await first.done;
  });
  it("keeps the already-open URL visible when the browser fails", async () => {
    const first = start(); await until(() => fs.existsSync(path.join(base, 'browser.args')));
    write(path.join(base, 'browser-fail'), ''); const second = run();
    expect(second.status, second.stderr).toBe(10);
    expect(second.stdout).toContain('http://127.0.0.1:4310'); expect(second.stdout).toContain('WAIT:');
    write(path.join(base, 'release'), ''); await first.done;
  });
  it("keeps an already-starting live server message visible", async () => {
    const first = start(); await until(() => fs.existsSync(path.join(base, 'browser.args')));
    write(path.join(base, 'http-fail'), ''); const second = run();
    expect(second.status).toBe(10); expect(second.stdout).toContain(message('launcher.already_starting'));
    expect(second.stdout).toContain('WAIT:'); write(path.join(base, 'release'), ''); await first.done;
  });
  it("never recreates missing state", () => {
    fs.rmSync(state, { recursive: true }); const result = run();
    expect(result.status).toBe(20); expect(fs.existsSync(state)).toBe(false);
  });
  it.each(['missing', 'not executable'])("reports a %s pinned Node as launcher.failed", kind => {
    const node = path.join(state, 'tools', fs.readdirSync(path.join(state, 'tools'))[0], 'bin/node');
    if (kind === 'missing') fs.rmSync(node); else fs.chmodSync(node, 0o600);
    const result = run(); expect(result.status).toBe(20);
    expect(result.stdout).toContain(message('launcher.failed')); expect(result.stdout).not.toContain(message('launcher.ports'));
  });
  it("retains resolved Windows PowerShell across the restricted PATH", () => {
    env.PATH = '/c/Windows/System32/WindowsPowerShell/v1.0:' + env.PATH;
    write(path.join(base, 'doctor-fail'), ''); run();
    expect(JSON.parse(read(path.join(base, 'resolver.env'))).PATH).toBe(env.PATH);
    const doctorEnv = JSON.parse(read(path.join(base, 'doctor.args'))).env;
    expect(doctorEnv.CAMPAIGN_BOARD_POWERSHELL_PATH).toBe('/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe');
    expect(doctorEnv.PATH).not.toContain('/c/Windows');
  });
  it.each(['resolver-fail', 'resolver-timeout'])("starts with the application's default lookup after %s", async failure => {
    write(path.join(base, failure), '');
    env.CAMPAIGN_BOARD_POWERSHELL_PATH = '/inherited/override.exe';
    fs.appendFileSync(path.join(state, 'env'), "export CAMPAIGN_BOARD_POWERSHELL_PATH='/saved/override.exe'\n");
    const first = start();
    await until(() => fs.existsSync(path.join(base, 'resolver.env')));
    await until(() => fs.existsSync(path.join(base, 'next.powershell')), 15000);
    expect(JSON.parse(read(path.join(base, 'doctor.args'))).env).not.toHaveProperty('CAMPAIGN_BOARD_POWERSHELL_PATH');
    expect(read(path.join(base, 'next.powershell'))).toBe('unset');
    // next.powershell is written before the launcher checks HTTP readiness.
    // Keep the fake server alive until the browser proves that check finished.
    await until(() => fs.existsSync(path.join(base, 'browser.args')));
    write(path.join(base, 'release'), ''); expect(await first.done, first.output()).toBe(0);
  });
  it.each([{ args: [] }, { args: ['--check-ready', '--test'] }])("ignores inherited test hooks without a leading --test ($args)", ({ args }) => {
    // Stop immediately after the production guard, before any real account state is accessed.
    fs.appendFileSync(path.join(root, 'install/lib/protocol.sh'), `\nprintf 'HOOKS:%s:%s:%s\\n' "\${CAMPAIGN_BOARD_TEST-unset}" "\${CAMPAIGN_BOARD_BROWSER-unset}" "\${CAMPAIGN_BOARD_STATE_DIR-unset}"; exit 20\n`);
    const body = shellBody.replace('source "$launcher" --test "$@"', 'source "$launcher" "$@"');
    const result = spawnSync('/bin/bash', ['--norc', '-p', '-c', body, 'test', root, ...args], { env, encoding: 'utf8' });
    expect(result.stdout).toContain('HOOKS:unset:unset:unset');
    expect(fs.existsSync(path.join(base, 'browser.args'))).toBe(false);
  });
  it("requires matching completed doctor state for the first-start probe", () => {
    const probe = () => spawnSync('/bin/bash', ['--norc', '-p', path.join(root, 'install/wsl/launch.sh'), '--test', '--check-ready'], { env, encoding: 'utf8', timeout: 5000 });
    expect(probe().status).toBe(10);
    write(path.join(state, 'install-state.json'), JSON.stringify({ boardRoot: root, releaseCommit: 'unknown', completedSteps: [{step:'doctor'}] }));
    expect(probe().status).toBe(0);
    write(path.join(state, 'install-state.json'), JSON.stringify({ boardRoot: '/another', releaseCommit: 'unknown', completedSteps: [{step:'doctor'}] }));
    expect(probe().status).toBe(10);
  });
  it("ignores hostile BASH_ENV with -p, with a positive control", () => {
    const hostile = path.join(base, 'hostile'), marker = path.join(base, 'executed');
    write(hostile, `touch ${quote(marker)}\n`); env.BASH_ENV = hostile;
    write(path.join(base, 'doctor-fail'), ''); expect(run().status).toBe(20); expect(fs.existsSync(marker)).toBe(false);
    spawnSync('/bin/bash', ['--norc', '-c', ':'], { env }); expect(fs.existsSync(marker)).toBe(true);
  });
});

// Each case spawns real PowerShell (each call bounded at 15 s below); the default
// 5 s test limit was shorter than one call and flaked on slow hosted runners.
for (const shell of powershells.length ? powershells : ['unavailable']) describe.skipIf(!powershells.length)(`Windows shortcut (${shell})`, { timeout: 60000 }, () => {
  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'board-shortcut '))); root = path.join(base, 'release');
    fs.cpSync(path.join(repo, 'install'), path.join(root, 'install'), { recursive: true });
    state = path.join(base, 'CampaignBoard'); fs.mkdirSync(state);
    env = { ...process.env, CAMPAIGN_BOARD_TEST: '1', CAMPAIGN_BOARD_LOCALAPPDATA: base,
      CAMPAIGN_BOARD_SHORTCUT_DESKTOP: path.join(base, 'Desktop'), CAMPAIGN_BOARD_SHORTCUT_PROFILE: path.join(base, 'Profile'),
      CAMPAIGN_BOARD_WSL_EXE: path.join(base, 'wsl.exe'), CAMPAIGN_BOARD_ERROR_RECORD: path.join(base, 'shortcut-error.txt'),
      CAMPAIGN_BOARD_SHORTCUT_RECORD: path.join(base, 'created.json'), CAMPAIGN_BOARD_LOGIN_START_RECORD: path.join(base, 'started.json') };
    fs.mkdirSync(env.CAMPAIGN_BOARD_SHORTCUT_DESKTOP!); fs.mkdirSync(env.CAMPAIGN_BOARD_SHORTCUT_PROFILE!);
  });
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));
  function ps(body: string) {
    const driver = path.join(base, 'driver.ps1');
    write(driver, `\uFEFF[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false\n$OutputEncoding = New-Object Text.UTF8Encoding $false\n$ErrorActionPreference = 'Stop'\n. '${root}/install/windows/lib/native.ps1'\n. '${root}/install/windows/lib/entry.ps1'\n. '${root}/install/windows/lib/phases.ps1'\nfunction Resolve-PhaseName { return @{ Name = 'board'; Result = $null } }\nfunction Confirm-PhaseOwner { return (New-PhaseResult 'ok' 'USER_OURS') }\nfunction Resolve-WslHome { return @{ Success = $true; Home = '/home/board' } }\n${body}\n`);
    const r = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-File', driver], { env, encoding: 'utf8', timeout: 15000 });
    expect(r.status, r.stderr + '\n' + shortcutError()).toBe(0); return JSON.parse(r.stdout.replace(/^\uFEFF/, ''));
  }
  function shortcutError() {
    const file = env.CAMPAIGN_BOARD_ERROR_RECORD!;
    return fs.existsSync(file) && fs.statSync(file).isFile() ? read(file) : 'No shortcut diagnostic recorded';
  }
  const invoke = "Invoke-PhaseShortcut | ConvertTo-Json -Depth 20";
  it("creates an exact Unicode shortcut, records ownership and skips its own", () => {
    expect(ps(invoke).Code, shortcutError()).toBe('SHORTCUT_CREATED');
    const saved = JSON.parse(read(env.CAMPAIGN_BOARD_SHORTCUT_RECORD!));
    expect(saved.Arguments).toBe('-d Ubuntu-24.04 -u board --cd /home/board --exec /usr/bin/bash --norc -p /home/board/campaign-board/install/wsl/launch.sh');
    expect(saved.WorkingDirectory).toBe(env.CAMPAIGN_BOARD_SHORTCUT_PROFILE);
    expect(saved.IconLocation).toBe(saved.TargetPath + ',0');
    expect(saved.TargetPath).toMatch(/(?:^|[\\/])wsl\.exe$/);
    expect(path.basename(saved.Path)).toBe(JSON.parse(read('install/messages-he.json'))['install.win.SHORTCUT_NAME'] + '.lnk');
    expect(JSON.parse(read(path.join(state, 'shortcut.json'))).TargetPath).toBe(saved.TargetPath);
    expect(ps(invoke), shortcutError()).toMatchObject({Status:'skip', Code:'SHORTCUT_PRESENT'});
  });
  it("copies a shipped icon into the account state", () => {
    write(path.join(root, 'app/favicon.ico'), 'icon bytes'); expect(ps(invoke).Code, shortcutError()).toBe('SHORTCUT_CREATED');
    expect(read(path.join(state, 'board.ico'))).toBe('icon bytes');
    expect(ps(invoke).Code, shortcutError()).toBe('SHORTCUT_PRESENT');
    expect(JSON.parse(read(env.CAMPAIGN_BOARD_SHORTCUT_RECORD!)).IconLocation).toBe(path.join(state, 'board.ico') + ',0');
  });
  it("records hashes from temporary files without hashing the published destinations", () => {
    write(path.join(root, 'app/favicon.ico'), 'icon bytes');
    expect(ps(`function Get-FileHash {
  param($LiteralPath, $Algorithm)
  if ([IO.Path]::GetFileName($LiteralPath) -notlike '.board-*') { throw 'hash must precede publication' }
  Microsoft.PowerShell.Utility\\Get-FileHash -LiteralPath $LiteralPath -Algorithm $Algorithm
}
${invoke}`).Code, shortcutError()).toBe('SHORTCUT_CREATED');
    const record = JSON.parse(read(path.join(state, 'shortcut.json')));
    expect(record.Sha256.toLowerCase()).toBe(createHash('sha256').update(fs.readFileSync(record.Path)).digest('hex'));
    expect(record.IconSha256.toLowerCase()).toBe(createHash('sha256').update('icon bytes').digest('hex'));
  });
  it("uses only app/favicon.ico and records its hash", () => {
    write(path.join(root, 'agents/first.ico'), 'wrong'); write(path.join(root, 'app/favicon.ico'), 'right');
    ps(invoke); const record = JSON.parse(read(path.join(state, 'shortcut.json')));
    expect(read(path.join(state, 'board.ico'))).toBe('right');
    expect(record.IconSha256.toLowerCase()).toBe(createHash('sha256').update('right').digest('hex'));
  });
  it("refreshes an owned icon from the new release and records the new hash", () => {
    write(path.join(root, 'app/favicon.ico'), 'old icon'); ps(invoke);
    write(path.join(root, 'app/favicon.ico'), 'new icon');
    expect(ps(invoke).Code, shortcutError()).toBe('SHORTCUT_CREATED');
    expect(read(path.join(state, 'board.ico'))).toBe('new icon');
    const record = JSON.parse(read(path.join(state, 'shortcut.json')));
    expect(record.IconSha256.toLowerCase()).toBe(createHash('sha256').update('new icon').digest('hex'));
    expect(record.Sha256.toLowerCase()).toBe(createHash('sha256').update(fs.readFileSync(record.Path)).digest('hex'));
    expect(ps(invoke).Code, shortcutError()).toBe('SHORTCUT_PRESENT');
    expect(fs.readdirSync(state).some(name => name.startsWith('.board-'))).toBe(false);
  });
  it("restores the previous owned icon when recording a refresh fails", () => {
    write(path.join(root, 'app/favicon.ico'), 'old icon'); ps(invoke);
    const before = read(path.join(state, 'shortcut.json'));
    write(path.join(root, 'app/favicon.ico'), 'new icon');
    expect(ps(`$originalWrite = \${function:Write-AtomicUtf8}
function Write-AtomicUtf8 {
  param($Path, $Text)
  if ($Path -ceq (Join-Path (Get-EntryRoot) 'shortcut.json')) { throw 'record failure' }
  & $originalWrite $Path $Text
}
${invoke}`).Code, shortcutError()).toBe('ENTRY_STATE');
    expect(shortcutError()).toContain('record failure');
    expect(read(path.join(state, 'board.ico'))).toBe('old icon');
    expect(read(path.join(state, 'shortcut.json'))).toBe(before);
    expect(fs.readdirSync(state).some(name => name.startsWith('.board-'))).toBe(false);
  });
  it.each([false, true])("continues after icon Replace fails (ownership changed: %s)", changed => {
    write(path.join(root, 'app/favicon.ico'), 'old icon'); ps(invoke);
    write(path.join(root, 'app/favicon.ico'), 'new icon');
    const phases = path.join(root, 'install/windows/lib/phases.ps1');
    const source = read(phases);
    const injected = source.replace(/\[IO.File\]::Replace\(\$iconTemp, \$iconPath, [^\n]+/, `${changed ? "[IO.File]::WriteAllText($iconPath, 'buyer icon'); " : ''}throw [IO.IOException]::new('sharing violation')`);
    expect(injected).not.toBe(source); write(phases, injected);
    expect(ps(invoke).Code, shortcutError()).toBe(changed ? 'SHORTCUT_CREATED' : 'SHORTCUT_PRESENT');
    expect(read(path.join(state, 'board.ico'))).toBe(changed ? 'buyer icon' : 'old icon');
    const record = JSON.parse(read(path.join(state, 'shortcut.json')));
    expect(record.IconLocation).toBe(changed ? record.TargetPath + ',0' : path.join(state, 'board.ico') + ',0');
    expect(fs.readdirSync(state).some(name => name.startsWith('.board-'))).toBe(false);
  });
  it.each([false, true])("preserves a foreign backup during cleanup (rollback: %s)", rollback => {
    write(path.join(root, 'app/favicon.ico'), 'old icon'); ps(invoke);
    write(path.join(root, 'app/favicon.ico'), 'new icon');
    expect(ps(`$originalWrite = \${function:Write-AtomicUtf8}
function Write-AtomicUtf8 {
  param($Path, $Text)
  if ($Path -ceq (Join-Path (Get-EntryRoot) 'shortcut.json')) {
    # -Force: dot-named files are hidden from Get-ChildItem on Unix PowerShell.
    $backup = @(Get-ChildItem -LiteralPath (Get-EntryRoot) -Filter '.board-*.bak' -Force)
    if ($backup.Count -ne 1) { throw "expected one icon backup at record time, found $($backup.Count)" }
    [IO.File]::WriteAllText($backup[0].FullName, 'foreign backup')
    ${rollback ? "throw 'record failure'" : ''}
  }
  & $originalWrite $Path $Text
}
${invoke}`).Code, shortcutError()).toBe(rollback ? 'ENTRY_STATE' : 'SHORTCUT_CREATED');
    if (rollback) expect(shortcutError()).toContain('record failure');
    const backups = fs.readdirSync(state).filter(name => name.endsWith('.bak'));
    expect(backups).toHaveLength(1);
    expect(read(path.join(state, backups[0]))).toBe('foreign backup');
    expect(fs.existsSync(path.join(state, 'board.ico')) && read(path.join(state, 'board.ico'))).not.toBe('foreign backup');
  });
  it.each(['iconTemp', 'temp'])("keeps one successful result when %s cleanup throws", variable => {
    write(path.join(root, 'app/favicon.ico'), 'icon');
    const phases = path.join(root, 'install/windows/lib/phases.ps1');
    const source = read(phases);
    const cleanup = `if ([IO.File]::Exists($${variable})) { [IO.File]::Delete($${variable}) }`;
    const injected = source.replace(cleanup, "throw 'temp cleanup failure'");
    expect(injected).not.toBe(source); write(phases, injected);
    expect(ps(invoke).Code, shortcutError()).toBe('SHORTCUT_CREATED');
  });
  it("keeps the successful result when backup deletion throws", () => {
    write(path.join(root, 'app/favicon.ico'), 'old icon'); ps(invoke);
    write(path.join(root, 'app/favicon.ico'), 'new icon');
    const phases = path.join(root, 'install/windows/lib/phases.ps1');
    const source = read(phases);
    const injected = source.replace('[IO.File]::Delete($iconBackup)', "throw 'backup delete failure'");
    expect(injected).not.toBe(source); write(phases, injected);
    expect(ps(invoke).Code, shortcutError()).toBe('SHORTCUT_CREATED');
    expect(read(path.join(state, 'board.ico'))).toBe('new icon');
  });
  it("restores the old icon when refresh Replace moves it then fails", () => {
    write(path.join(root, 'app/favicon.ico'), 'old icon'); ps(invoke);
    write(path.join(root, 'app/favicon.ico'), 'new icon');
    const phases = path.join(root, 'install/windows/lib/phases.ps1');
    const source = read(phases);
    const injected = source.replace('[IO.File]::Replace($iconTemp, $iconPath, $iconBackup)',
      "[IO.File]::Move($iconPath, $iconBackup); throw 'partial Replace failure'");
    expect(injected).not.toBe(source); write(phases, injected);
    expect(ps(invoke).Code, shortcutError()).toBe('SHORTCUT_PRESENT');
    expect(read(path.join(state, 'board.ico'))).toBe('old icon');
    expect(fs.readdirSync(state).some(name => name.endsWith('.bak'))).toBe(false);
  });
  it("rechecks icon ownership after staging a refresh", () => {
    write(path.join(root, 'app/favicon.ico'), 'old icon'); ps(invoke);
    write(path.join(root, 'app/favicon.ico'), 'new icon');
    ps(`function Get-FileHash {
  param($LiteralPath, $Algorithm)
  if ([IO.Path]::GetFileName($LiteralPath) -like '.board-*.ico') {
    [IO.File]::WriteAllText((Join-Path (Get-EntryRoot) 'board.ico'), 'buyer icon')
  }
  Microsoft.PowerShell.Utility\\Get-FileHash -LiteralPath $LiteralPath -Algorithm $Algorithm
}
${invoke}`);
    expect(read(path.join(state, 'board.ico'))).toBe('buyer icon');
    const record = JSON.parse(read(path.join(state, 'shortcut.json')));
    expect(record.IconSha256).toBeNull();
    expect(record.IconLocation).toBe(record.TargetPath + ',0');
  });
  it("ignores icons outside the fixed release path", () => {
    write(path.join(root, 'agents/first.ico'), 'unrelated icon'); ps(invoke);
    expect(fs.existsSync(path.join(state, 'board.ico'))).toBe(false);
    const saved = JSON.parse(read(env.CAMPAIGN_BOARD_SHORTCUT_RECORD!));
    expect(saved.IconLocation).toBe(saved.TargetPath + ',0');
  });
  it.each([false, true])("preserves an unowned or modified icon (%s)", modified => {
    write(path.join(root, 'app/favicon.ico'), 'shipped');
    if (modified) ps(invoke);
    write(path.join(state, 'board.ico'), 'buyer icon');
    ps(invoke);
    expect(read(path.join(state, 'board.ico'))).toBe('buyer icon');
    const saved = JSON.parse(read(env.CAMPAIGN_BOARD_SHORTCUT_RECORD!));
    expect(saved.IconLocation).toBe(saved.TargetPath + ',0');
  });
  it("updates an unchanged owned shortcut when the desired home changes", () => {
    ps(invoke); const old = JSON.parse(read(env.CAMPAIGN_BOARD_SHORTCUT_RECORD!));
    expect(ps("function Resolve-WslHome { return @{ Success = $true; Home = '/home/newboard' } }; " + invoke).Code, shortcutError()).toBe('SHORTCUT_CREATED');
    const saved = JSON.parse(read(env.CAMPAIGN_BOARD_SHORTCUT_RECORD!));
    expect(saved.Path).toBe(old.Path); expect(saved.Arguments).toContain('/home/newboard');
    expect(ps("function Resolve-WslHome { return @{ Success = $true; Home = '/home/newboard' } }; " + invoke), shortcutError()).toMatchObject({ Code: 'SHORTCUT_PRESENT', Folder: env.CAMPAIGN_BOARD_SHORTCUT_DESKTOP });
  });
  it.each(['owned', 'modified', 'unrecorded'])("handles a legacy quoted shortcut that is %s", ownership => {
    // Reproduce an earlier build through the real phase, including its file hash.
    expect(ps(`function ConvertTo-WindowsArgument {
  param([string]$Argument)
  return ('"' + $Argument + '"')
}
${invoke}`).Code, shortcutError()).toBe('SHORTCUT_CREATED');
    const recordPath = path.join(state, 'shortcut.json');
    const oldRecord = read(recordPath);
    const old = JSON.parse(oldRecord);
    expect(old.Arguments).toContain('"-d" "Ubuntu-24.04"');
    expect(old.Sha256.toLowerCase()).toBe(createHash('sha256').update(fs.readFileSync(old.Path)).digest('hex'));
    if (ownership === 'modified') write(old.Path, 'buyer shortcut');
    if (ownership === 'unrecorded') fs.rmSync(recordPath);
    const before = fs.readFileSync(old.Path);
    const result = ps(invoke);
    if (ownership === 'owned') {
      expect(result.Code, shortcutError()).toBe('SHORTCUT_CREATED');
      const refreshed = JSON.parse(read(recordPath));
      expect(refreshed.Path).toBe(old.Path);
      expect(refreshed.Arguments).toBe(old.Arguments.replaceAll('"', ''));
      expect(JSON.parse(read(old.Path)).Arguments).toBe(refreshed.Arguments);
      expect(refreshed.Sha256).not.toBe(old.Sha256);
      expect(refreshed.Sha256.toLowerCase()).toBe(createHash('sha256').update(fs.readFileSync(old.Path)).digest('hex'));
      expect(ps(invoke).Code, shortcutError()).toBe('SHORTCUT_PRESENT');
    } else {
      expect(result).toMatchObject({ Status: 'need-user', Code: 'SHORTCUT_EXISTS' });
      expect(fs.readFileSync(old.Path)).toEqual(before);
      if (ownership === 'modified') expect(read(recordPath)).toBe(oldRecord);
      else expect(fs.existsSync(recordPath)).toBe(false);
    }
  });
  it("removes its published shortcut when recording ownership fails", () => {
    fs.mkdirSync(path.join(state, 'shortcut.json'));
    expect(ps(invoke).Code, shortcutError()).toBe('ENTRY_STATE');
    const saved = JSON.parse(read(env.CAMPAIGN_BOARD_SHORTCUT_RECORD!));
    expect(fs.existsSync(saved.Path)).toBe(false);
  });
  it.each([false, true])("preserves replacements after publication when recording ownership fails (refresh: %s)", refresh => {
    write(path.join(root, 'app/favicon.ico'), 'old icon');
    if (refresh) ps(invoke);
    write(path.join(root, 'app/favicon.ico'), 'new icon');
    const result = ps(`$originalWrite = \${function:Write-AtomicUtf8}
function Write-AtomicUtf8 {
  param($Path, $Text)
  if ($Path -ceq (Join-Path (Get-EntryRoot) 'shortcut.json')) {
    $saved = $Text | ConvertFrom-Json
    [IO.File]::WriteAllText(($saved.Path + '.replacement'), 'buyer shortcut')
    [IO.File]::Replace(($saved.Path + '.replacement'), $saved.Path, [NullString]::Value)
    [IO.File]::WriteAllText(($saved.IconPath + '.replacement'), 'buyer icon')
    [IO.File]::Replace(($saved.IconPath + '.replacement'), $saved.IconPath, [NullString]::Value)
    throw 'simulated record-write failure'
  }
  & $originalWrite $Path $Text
}
${invoke}`);
    expect(result.Code, shortcutError()).toBe('ENTRY_STATE');
    const saved = JSON.parse(read(env.CAMPAIGN_BOARD_SHORTCUT_RECORD!));
    expect(read(saved.Path)).toBe('buyer shortcut');
    expect(read(path.join(state, 'board.ico'))).toBe('buyer icon');
  });
  it.each(['before staging', 'during staging', 'after publication'])("records ENTRY_STATE diagnostics %s without a BOM", failure => {
    const setup = failure === 'before staging'
      ? "function Get-PhaseShortcutProfile { throw 'diagnostic failure' }"
      : failure === 'during staging'
        ? "function Write-AtomicUtf8 { throw 'diagnostic failure' }"
        : "function Write-AtomicUtf8 { param($Path, $Text); if ($Path -like '*shortcut.json') { throw 'diagnostic failure' }; [IO.File]::WriteAllText($Path, $Text) }";
    expect(ps(setup + '; ' + invoke).Code, shortcutError()).toBe('ENTRY_STATE');
    const diagnostic = shortcutError();
    expect(diagnostic.charCodeAt(0)).not.toBe(0xfeff);
    expect(diagnostic).toContain('diagnostic failure');
    expect(diagnostic).toContain('Invoke-PhaseShortcut');
  });
  it.each(['disabled', 'relative', 'unwritable'])("ignores %s diagnostic destinations without changing the failure", kind => {
    if (kind === 'disabled') env.CAMPAIGN_BOARD_TEST = '0';
    if (kind === 'relative') env.CAMPAIGN_BOARD_ERROR_RECORD = 'shortcut-error.txt';
    if (kind === 'unwritable') env.CAMPAIGN_BOARD_ERROR_RECORD = base;
    expect(ps("function Get-PhaseShortcutProfile { throw 'diagnostic failure' }; " + invoke).Code, shortcutError()).toBe('ENTRY_STATE');
    if (kind !== 'unwritable') expect(fs.existsSync(env.CAMPAIGN_BOARD_ERROR_RECORD!)).toBe(false);
  });
  it.each([1023, 1024, 1025])("handles the shell-link argument buffer boundary at %s characters", length => {
    const result = ps(`function Start-WslWindow {
  return @{ File = $env:CAMPAIGN_BOARD_WSL_EXE; CommandLine = ('a' * ${length}) }
}
${invoke}`);
    expect(result.Code, shortcutError()).toBe(length < 1024 ? 'SHORTCUT_CREATED' : 'ENTRY_STATE');
    if (length < 1024) {
      expect(JSON.parse(read(env.CAMPAIGN_BOARD_SHORTCUT_RECORD!)).Arguments).toBe('a'.repeat(length));
    } else {
      expect(fs.existsSync(path.join(state, 'shortcut.json'))).toBe(false);
      expect(fs.readdirSync(env.CAMPAIGN_BOARD_SHORTCUT_DESKTOP!)).toEqual([]);
      expect(shortcutError()).toContain('INFOTIPSIZE');
    }
  });
  it.skipIf(process.platform !== 'win32')("round trips real COM shortcuts in Hebrew Desktop and working folders", () => {
    delete env.CAMPAIGN_BOARD_SHORTCUT_RECORD;
    delete env.CAMPAIGN_BOARD_WSL_EXE;
    env.CAMPAIGN_BOARD_SHORTCUT_DESKTOP = path.join(base, 'שולחן העבודה');
    env.CAMPAIGN_BOARD_SHORTCUT_PROFILE = path.join(base, 'משתמש');
    fs.mkdirSync(env.CAMPAIGN_BOARD_SHORTCUT_DESKTOP); fs.mkdirSync(env.CAMPAIGN_BOARD_SHORTCUT_PROFILE);
    expect(ps(invoke).Code, shortcutError()).toBe('SHORTCUT_CREATED');
    const record = JSON.parse(read(path.join(state, 'shortcut.json')));
    const actual = ps(`Initialize-PhaseShellLink
$r = Read-EntryJson (Join-Path (Get-EntryRoot) 'shortcut.json')
[BoardInstallShellLinkV1]::Read($r.Path) | ConvertTo-Json -Depth 20`);
    // Windows paths are case-insensitive; the shell link API returns the canonical case (System32).
    expect(actual.TargetPath.toLowerCase()).toBe(record.TargetPath.toLowerCase());
    expect({ Arguments: actual.Arguments, WorkingDirectory: actual.WorkingDirectory, IconLocation: actual.IconLocation })
      .toEqual({ Arguments: record.Arguments, WorkingDirectory: env.CAMPAIGN_BOARD_SHORTCUT_PROFILE, IconLocation: record.IconLocation });
    expect(record.Path).toBe(path.join(env.CAMPAIGN_BOARD_SHORTCUT_DESKTOP, JSON.parse(read('install/messages-he.json'))['install.win.SHORTCUT_NAME'] + '.lnk'));
  });
  it("preserves foreign files, including replaced owned shortcuts", () => {
    ps(invoke); const saved = JSON.parse(read(env.CAMPAIGN_BOARD_SHORTCUT_RECORD!));
    write(saved.Path, 'buyer file'); expect(ps(invoke), shortcutError()).toMatchObject({ Status:'need-user', Code:'SHORTCUT_EXISTS', Folder: env.CAMPAIGN_BOARD_SHORTCUT_DESKTOP });
    expect(read(saved.Path)).toBe('buyer file');
    fs.rmSync(path.join(state, 'shortcut.json')); expect(ps(invoke).Code, shortcutError()).toBe('SHORTCUT_EXISTS');
  });
  it("keeps the Desktop diagnostic when no fallback folder remains", () => {
    expect(ps(`function Get-PhaseShortcutProfile { return $null }
function Start-WslWindow { return @{ File = 'wsl.exe'; CommandLine = 'launch' } }
function Write-AtomicUtf8 { throw 'desktop failure' }
${invoke}`).Code, shortcutError()).toBe('ENTRY_STATE');
    expect(shortcutError()).toContain('desktop failure');
  });
  it("falls back to the profile when Desktop cannot be written", () => {
    fs.rmSync(env.CAMPAIGN_BOARD_SHORTCUT_DESKTOP!, { recursive:true }); write(env.CAMPAIGN_BOARD_SHORTCUT_DESKTOP!, 'blocked');
    expect(ps(invoke), shortcutError()).toMatchObject({ Code:'SHORTCUT_HOME', Folder:env.CAMPAIGN_BOARD_SHORTCUT_PROFILE });
    expect(ps(invoke), shortcutError()).toMatchObject({ Code:'SHORTCUT_PRESENT', Folder:env.CAMPAIGN_BOARD_SHORTCUT_PROFILE });
  });
  it("gates first-start on doctor and launches the shortcut command", () => {
    expect(ps("function Invoke-Wsl { return @{ ExitCode = 10 } }; Invoke-PhaseFirstStart | ConvertTo-Json -Depth 20").Code, shortcutError()).toBe('FIRST_START_NOT_READY');
    expect(fs.existsSync(env.CAMPAIGN_BOARD_LOGIN_START_RECORD!)).toBe(false);
    ps(invoke); const saved = JSON.parse(read(env.CAMPAIGN_BOARD_SHORTCUT_RECORD!));
    expect(ps("function Invoke-Wsl { return @{ ExitCode = 0 } }; Invoke-PhaseFirstStart | ConvertTo-Json -Depth 20").Code, shortcutError()).toBe('FIRST_START_OPENED');
    const startRecord = read(env.CAMPAIGN_BOARD_LOGIN_START_RECORD!);
    expect(startRecord.charCodeAt(0)).not.toBe(0xfeff);
    const started = JSON.parse(startRecord);
    expect(started.File).toBe(saved.TargetPath); expect(started.CommandLine).toBe(saved.Arguments); expect(started.WorkingDirectory).toBe(saved.WorkingDirectory);
    expect(ps("function Invoke-Wsl { return @{ ExitCode = 0 } }; function Start-WslWindow { throw 'failed' }; Invoke-PhaseFirstStart | ConvertTo-Json -Depth 20").Code, shortcutError()).toBe('FIRST_START_FAILED');
  });
});

it('uses Unicode shell links and BOM-free Windows test record writers', () => {
  function check(folder: string) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) check(file);
      else {
        const source = read(file);
        expect(source, file).not.toMatch(/WScript\.Shell/i);
        expect(source, file).not.toMatch(/Set-Content[^\r\n]*-Encoding\s+UTF8/i);
      }
    }
  }
  check('install/windows');
});

it('keeps launch paths system-resolved, source ASCII and JSON depth explicit', () => {
  const native = read('install/windows/lib/native.ps1'), phases = read('install/windows/lib/phases.ps1');
  const window = native.match(/^function Start-WslWindow\b[^]*?^}/m)![0];
  expect(window).toContain('[Environment]::SystemDirectory'); expect(window).not.toMatch(/SystemRoot|Get-Command/);
  expect(phases).toContain("[Environment]::GetFolderPath('Desktop')");
  for (const source of [native, phases]) { expect(source).toMatch(/^[\x00-\x7f]*$/); expect(source).not.toMatch(/ConvertTo-Json(?! -Depth 20)/); }
  const launcher = read('install/wsl/launch.sh');
  expect(launcher).not.toMatch(/caffeinate/); expect(launcher).toContain('unset BASH_ENV ENV');
});

describe('Windows browser wrapper URL boundary', () => {
  it.each(['http://example.com:4310', 'https://127.0.0.1:4310', 'http://127.0.0.1:4310/path', 'http://127.0.0.1:4310?x=1', 'http://user@127.0.0.1:4310', 'http://127.0.0.1:4309', 'http://127.0.0.1:4320', 'http://127.0.0.1:4310\n'])('rejects %j before helper or spawn', url => {
    const source = read('install/wsl/open-browser.mjs').replace(/^#![^\n]*\n/, '')
      .replace("import { spawn } from 'node:child_process';", "const spawn = () => { console.log('SPAWN'); throw Error(); };")
      .replace("import { importTypeScriptModule } from '../../scripts/doctor.mjs';", "const importTypeScriptModule = async () => { console.log('HELPER'); return { windowsBrowserLaunch: () => ({command:'x',args:[]}) }; };");
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', 'process.argv[2] = ' + JSON.stringify(url) + ';\n' + source], { encoding: 'utf8' });
    expect(result.status).toBe(1); expect(result.stdout).toBe('');
  });
  it.each(['http://127.0.0.1:4310', 'http://127.0.0.1:4319/'])('passes %s to the shared helper', url => {
    const source = read('install/wsl/open-browser.mjs').replace(/^#![^\n]*\n/, '')
      .replace("import { spawn } from 'node:child_process';", "const spawn = () => ({on: () => {}});")
      .replace("import { importTypeScriptModule } from '../../scripts/doctor.mjs';", "const importTypeScriptModule = async () => ({windowsBrowserLaunch: url => { console.log(url); return {command:'x',args:[]}; }});");
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', 'process.argv[2] = ' + JSON.stringify(url) + ';\n' + source], { encoding: 'utf8' });
    expect(result.status).toBe(0); expect(result.stdout.trim()).toBe(url);
  });
});
