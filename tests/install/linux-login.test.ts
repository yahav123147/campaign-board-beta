import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repo = process.cwd();
let base: string, root: string, state: string, cli: string, env: NodeJS.ProcessEnv;
function write(file: string, body: string, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body, { mode });
}
function run(login = false, setup = "") {
  return spawnSync("/bin/bash", ["--norc", "-uc", `${setup}
function /usr/bin/bash() { /bin/bash "$@"; }
source "$1/${login ? "install/wsl/login-window.sh" : "board.sh"}" ${login ? "" : "run claude-status"}`, "test", root],
  { env, input: "\n", encoding: "utf8", timeout: 26000 });
}
function files(dir: string): string {
  return fs.readdirSync(dir, { withFileTypes: true }).map(item => item.isDirectory() ? files(path.join(dir, item.name)) : fs.readFileSync(path.join(dir, item.name), "utf8")).join("\n");
}
describe.skipIf(process.platform === "win32")("Linux Claude authentication", () => {
  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-login ")));
    root = path.join(base, "campaign-board"); state = path.join(base, "state"); cli = path.join(base, "saved claude");
    fs.cpSync(path.join(repo, "install"), path.join(root, "install"), { recursive: true });
    fs.copyFileSync(path.join(repo, "board.sh"), path.join(root, "board.sh"));
    write(path.join(base, "uname"), '#!/bin/bash\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac\n', 0o700);
    write(path.join(base, "os-release"), 'ID=ubuntu\nVERSION_ID="24.04"\n');
    write(path.join(base, "check"), '#!/bin/bash\n[ -f "$1" ] && [ -x "$1" ]\n', 0o700);
    write(path.join(state, "env"), `export CAMPAIGN_COUNCIL_CLAUDE_BIN='${cli}'\nexport SAVED_LOGIN_ENV=present\nexport NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt\n`);
    write(cli, '#!/bin/bash\nif [ "$2" = login ]; then\n printf "%s\\n" "$@" "$SAVED_LOGIN_ENV" "$NODE_EXTRA_CA_CERTS" "$CURL_CA_BUNDLE" "${BROWSER-unset}" > "$LOGIN_RECORD"\nelse\n printf "%s\\n" "$AUTH_JSON"\n printf "%s\\n" PRIVATE_STDERR >&2\nfi\n', 0o700);
    env = { ...process.env, CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_STATE_DIR: state,
      CAMPAIGN_BOARD_UNAME: path.join(base, "uname"), CAMPAIGN_BOARD_OS_RELEASE: path.join(base, "os-release"),
      CAMPAIGN_BOARD_CLAUDE_CHECK: path.join(base, "check"), LOGIN_RECORD: path.join(base, "login-record"),
      AUTH_JSON: '{"loggedIn":true,"subscriptionType":"max","email":"PRIVATE_EMAIL","orgName":"PRIVATE_ORG"}' };
    delete env.BROWSER;
  });
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));
  it.each([
    ['{"loggedIn":true,"subscriptionType":" MAX "}', "CLAUDE_READY", 0],
    ['{"loggedIn":false}', "CLAUDE_LOGIN", 10], ['broken', "CLAUDE_LOGIN", 10],
    ['{"loggedIn":"true","subscriptionType":"max"}', "CLAUDE_LOGIN", 10],
    ['{"loggedIn":true,"planTier":"max_20x"}', "CLAUDE_READY", 0],
    ['{"loggedIn":true,"subscriptionType":"pro","planTier":"max_20x"}', "CLAUDE_TIER", 20],
    ['{"loggedIn":true}', "CLAUDE_TIER_UNKNOWN", 0],
  ])("maps %s", (json, code, exit) => {
    env.AUTH_JSON = String(json); const r = run();
    expect(r.status, r.stdout + r.stderr).toBe(exit); expect(r.stdout).toContain(`code=${code}`);
    expect(r.stdout.match(/@@board /g)).toHaveLength(1);
  });
  it("uses the rule tier, keeps all identity output private and leaves completion state unchanged", () => {
    const marker = path.join(state, "install-state.json"), original = '{"completedSteps":[{"step":"node"}]}\n';
    write(marker, original); const r = run(); expect(r.status, r.stderr).toBe(0);
    expect(r.stdout + r.stderr + files(state)).not.toMatch(/PRIVATE_EMAIL|PRIVATE_ORG|PRIVATE_STDERR/);
    expect(fs.readFileSync(marker, "utf8")).toBe(original);
    expect(fs.existsSync(path.join(state, "install-state.lock"))).toBe(false);
    const rules = path.join(root, "install/rules.json"); const data = JSON.parse(fs.readFileSync(rules, "utf8"));
    data.claude.requiredSubscriptionType = "pro"; write(rules, JSON.stringify(data));
    expect(run().stdout).toContain("code=CLAUDE_TIER");
  });
  it("excludes the probe from both completion writers and the support reader", () => {
    const r = spawnSync('/bin/bash', ['-uc', 'source "$1/install/lib/protocol.sh"; source "$1/install/lib/install-state.sh"; cb_install_record claude-status; cb_install_record_stored claude-status', 'test', root], { env, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(path.join(state, "install-state.json"))).toBe(false);
    expect(fs.readFileSync(path.join(root, "install/lib/support.mjs"), "utf8")).toContain("entry?.step === 'claude-status'");
  });
  it("does not create a completion marker for a successful probe", () => {
    expect(run().status).toBe(0); expect(fs.existsSync(path.join(state, "install-state.json"))).toBe(false);
  });
  it.each(["missing", "invalid", "relative"])("rejects %s saved CLI", kind => {
    if (kind === "missing") write(path.join(state, "env"), "");
    if (kind === "invalid") delete env.CAMPAIGN_BOARD_CLAUDE_CHECK;
    if (kind === "relative") env.CAMPAIGN_BOARD_CLAUDE_CHECK = "relative";
    for (const login of [false, true]) { const r = run(login); expect(r.status, r.stderr).toBe(10); if (!login) expect(r.stdout).toContain("CLAUDE_CLI_MISSING"); }
  });
  it("bounds a hung status command to twenty seconds and discards its output", () => {
    write(cli, '#!/bin/bash\nprintf PRIVATE_EMAIL\nprintf PRIVATE_ORG >&2\nsleep 60\n', 0o700);
    const start = Date.now(), r = run();
    expect(r.status, r.stderr).toBe(10); expect(r.stdout).toContain("CLAUDE_LOGIN");
    expect(Date.now() - start).toBeLessThan(25000);
    expect(r.stdout + r.stderr + files(state)).not.toMatch(/PRIVATE_EMAIL|PRIVATE_ORG/);
  }, 30000);
  it("ships the fixed twenty-second probe bound", () => {
    expect(fs.readFileSync(path.join(root, "install/steps/claude-status.sh"), "utf8"))
      .toContain('"$cb_claude" "$cb_required" 20');
  });
  it.each([true, false])("bounds escaped stdout holders and kills lingering group members (escaped=%s)", escaped => {
    const pidFile = path.join(base, "descendant.pid"), leaderFile = path.join(base, "leader.pid"), heartbeat = path.join(base, "heartbeat");
    write(cli, `#!/usr/bin/python3
import os, time
with open(${JSON.stringify(leaderFile)}, "w") as saved:
    saved.write(str(os.getpid()))
reader, writer = os.pipe()
pid = os.fork()
if pid == 0:
    if ${escaped ? "True" : "False"}:
        os.setsid()
    else:
        os.dup2(os.open(os.devnull, os.O_WRONLY), 1)
    with open(${JSON.stringify(heartbeat)}, "w") as beat:
        beat.write("ready")
    os.write(writer, b"1")
    if ${escaped ? "True" : "False"}:
        time.sleep(40)
    else:
        for i in range(2000):
            time.sleep(.02)
            with open(${JSON.stringify(heartbeat)}, "w") as beat:
                beat.write(str(i))
    os._exit(0)
os.read(reader, 1)
with open(${JSON.stringify(pidFile)}, "w") as saved:
    saved.write(str(pid))
print('{"loggedIn":true,"subscriptionType":"max"}', flush=True)
if ${escaped ? "True" : "False"}:
    time.sleep(40)
os._exit(0)
`, 0o700);
    try {
      const start = Date.now();
      const r = spawnSync('/usr/bin/python3', ['-I', path.join(root, 'install/lib/linux-auth.py'), cli, 'max', '1'],
        { encoding: 'utf8', timeout: 4000 });
      expect(r.error).toBeUndefined();
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout.trim()).toBe(escaped ? 'CLAUDE_LOGIN' : 'CLAUDE_READY');
      expect(Date.now() - start).toBeLessThan(3500);
      if (!escaped) {
        const before = fs.readFileSync(heartbeat, 'utf8');
        const pause = spawnSync('/usr/bin/python3', ['-I', '-c', 'import time; time.sleep(.2)'], { timeout: 1000 });
        expect(pause.status).toBe(0);
        expect(fs.readFileSync(heartbeat, 'utf8')).toBe(before);
      }
    } finally {
      for (const file of [pidFile, leaderFile]) {
        if (!fs.existsSync(file)) continue;
        try { process.kill(Number(fs.readFileSync(file, 'utf8')), 'SIGKILL'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      }
    }
  }, 10000);
  it("ignores hostile startup files and exported command functions through privileged bash", () => {
    const marker = path.join(base, "startup-marker"), startup = path.join(base, "startup.sh");
    write(startup, 'printf ran > "$STARTUP_MARKER"\n');
    const r = spawnSync('/bin/bash', ['--norc', '-c', `
function read() { /usr/bin/touch "$STARTUP_MARKER"; }
export -f read
exec /usr/bin/env BASH_ENV="$STARTUP_FILE" bash --norc -p "$LOGIN_SCRIPT"
`], { env: { ...env, STARTUP_MARKER: marker, STARTUP_FILE: startup,
      LOGIN_SCRIPT: path.join(root, 'install/wsl/login-window.sh') }, input: '\n', encoding: 'utf8', timeout: 5000 });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(env.LOGIN_RECORD!, 'utf8')).toContain('auth\nlogin\n');
    // Positive control: without -p the same environment does reach the child.
    const control = spawnSync('/bin/bash', ['--norc', '-c', `
function read() { /usr/bin/touch "$STARTUP_MARKER.read"; }
export -f read
exec /usr/bin/env BASH_ENV="$STARTUP_FILE" bash --norc -c 'read -r x </dev/null; true'
`], { env: { ...env, STARTUP_MARKER: marker, STARTUP_FILE: startup }, encoding: 'utf8', timeout: 5000 });
    expect(control.status, control.stdout + control.stderr).toBe(0);
    expect(fs.existsSync(marker)).toBe(true);
    expect(fs.existsSync(marker + ".read")).toBe(true);
  });
  it.each([[[]], [['0']], [['-1']], [['nan']], [['inf']], [['x']], [['1e20']], [['601']]])("refuses a missing or invalid probe bound without running the CLI (%j)", bound => {
    const ran = path.join(base, "probe-ran"), fake = path.join(base, "probe-cli");
    write(fake, `#!/bin/bash\ntouch "${ran}"\necho '{"loggedIn":true}'\n`, 0o755);
    const r = spawnSync('/usr/bin/python3', ['-I', path.join(root, 'install/lib/linux-auth.py'), fake, 'max', ...bound], { encoding: 'utf8', timeout: 5000 });
    expect(r.status).toBe(2); expect(r.stdout).toBe('');
    expect(fs.existsSync(ran)).toBe(false);
  });
  it.each(['environment', 'cli', 'library'])("waits for Enter after an early %s failure", kind => {
    if (kind === 'environment') write(path.join(state, 'env'), 'return 1\n');
    if (kind === 'cli') fs.rmSync(cli);
    if (kind === 'library') fs.rmSync(path.join(root, 'install/lib/protocol.sh'));
    const r = run(true, 'function read() { printf "WAIT:%s\\n" "$*"; }');
    expect(r.status, r.stdout + r.stderr).toBe(kind === 'cli' ? 10 : 20);
    expect(r.stdout.match(/WAIT:-r -t 600/g)).toHaveLength(1);
    expect(fs.existsSync(env.LOGIN_RECORD!)).toBe(false);
  });
  it("runs foreground login with the saved CLI and account environment, then accepts Enter", () => {
    env.BROWSER = "/must-not-run";
    const r = run(true); expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.readFileSync(env.LOGIN_RECORD!, "utf8")).toBe('auth\nlogin\npresent\n/etc/ssl/certs/ca-certificates.crt\n/etc/ssl/certs/ca-certificates.crt\nunset\n');
    expect(r.stdout.trim().split("\n")).toHaveLength(2);
  });
  it.each([false, true])("refuses root before loading libraries (login=%s)", login => {
    fs.rmSync(path.join(root, "install/lib"), { recursive: true });
    const r = run(login, 'function /usr/bin/id() { echo 0; }');
    expect(r.status).toBe(20); expect(r.stdout).toContain("RUN_AS_ROOT");
    expect(fs.existsSync(env.LOGIN_RECORD!)).toBe(false);
  });
  it("gates the structural replacement on test mode and an absolute path", () => {
    const source = fs.readFileSync(path.join(root, "install/lib/tools.sh"), "utf8");
    expect(source).toMatch(/if \[ "\$\{CAMPAIGN_BOARD_TEST-\}" = 1 \].*CAMPAIGN_BOARD_CLAUDE_CHECK/);
    expect(source).toContain('cb_tools_path "$CAMPAIGN_BOARD_CLAUDE_CHECK"');
    const r = spawnSync('/bin/bash', ['-uc', 'source "$1/install/lib/tools.sh"; cb_tools_linux_claude "$2" "$3"', 'test', root, cli, state], { env: { ...env, CAMPAIGN_BOARD_TEST: '0' }, encoding: 'utf8' });
    expect(r.status).not.toBe(0);
  });
});
