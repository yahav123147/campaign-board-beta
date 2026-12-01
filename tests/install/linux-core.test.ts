import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const repo = process.cwd();
let base: string, root: string, env: NodeJS.ProcessEnv;
function write(file: string, body: string, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode });
}
function shell(code: string, args: string[] = []) {
  return spawnSync("/bin/bash", ["--norc", "-uc", 'source "$1/install/lib/tools.sh"; shift\n' + code, "test", root, ...args], { env, encoding: "utf8", timeout: 15000 });
}
function system(name: string, machine = "x86_64") {
  write(path.join(base, "uname"), `#!/bin/bash\ncase "$1" in -s) echo '${name}' ;; -m) echo '${machine}' ;; esac\n`, 0o700);
}
function saveClaude(home: string, native: string, setup = "", install = false) {
  const step = path.join(root, "install/steps/claude-install.sh");
  write(step, fs.readFileSync(step, "utf8").replace(/cb_tools_run claude-install cb_claude_main CLAUDE_INSTALL_FAILED\nexit \$\?\s*$/, ""));
  return shell(`${setup}
source "$cb_board_root/install/steps/claude-install.sh"
cb_account_home=$1
CAMPAIGN_COUNCIL_CLAUDE_BIN=$2
cb_tools_linux_claude_version() { cb_tools_linux_claude "$1" "$2" || return 2; printf '9.9.9 (Claude Code)\\n'; }
cb_mac_env_block() { printf '%s\\n' "$2"; printf '%s\\n' "$2" > "$CAMPAIGN_BOARD_STATE_DIR/saved-claude"; }
mkdir -p "$CAMPAIGN_BOARD_STATE_DIR"
TEST_ACCOUNT_HOME=$1
cb_tools_account_home() { printf '%s\\n' "$TEST_ACCOUNT_HOME"; }
cb_tools_fetch() { return 2; }
${install ? "cb_tools_run claude-install cb_claude_main CLAUDE_INSTALL_FAILED" : "cb_claude_current"}`, [home, native]);
}

function nativeFixture() {
  const home = path.join(base, "account");
  const native = path.join(home, ".local/share/claude/versions/9.9.9");
  const cli = path.join(home, ".local/bin/claude");
  write(native, "\x7fELFfixture", 0o700);
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.symlinkSync(native, cli);
  return { home, native, cli };
}

function foreignOwnerSetup(directory: string) {
  const probe = path.join(base, "directory-owner.py");
  write(probe, `import os, runpy, sys
helper, *args = sys.argv[1:]
real_lstat = os.lstat
def foreign_owner(file, *args, **kwargs):
    info = real_lstat(file, *args, **kwargs)
    if file == os.environ['TEST_FOREIGN_DIRECTORY']:
        fields = list(info)
        fields[4] = os.getuid() + 1
        return os.stat_result(fields)
    return info
os.lstat = foreign_owner
sys.argv = [helper, *args]
runpy.run_path(helper, run_name='__main__')
`);
  env.TEST_FOREIGN_DIRECTORY = directory;
  env.TEST_OWNER_PROBE = probe;
  return `function /usr/bin/python3() {
  if [ "$2" = "$cb_board_root/install/lib/linux-claude.py" ]; then
    command /usr/bin/python3 -I "$TEST_OWNER_PROBE" "\${@:2}"
  else
    command /usr/bin/python3 "$@"
  fi
}`;
}

function checkAndRun(candidate: string, home: string, setup = "") {
  const manifest = path.join(base, "manifest.json");
  const bytes = fs.readFileSync(candidate);
  write(manifest, JSON.stringify({ platforms: { "linux-x64": { checksum: createHash("sha256").update(bytes).digest("hex"), size: bytes.length } } }));
  const probe = path.join(base, "exec-probe.py");
  write(probe, `import os, runpy, sys
helper, *args = sys.argv[1:]
def execute(*args):
    print('EXECUTED')
    raise SystemExit(0)
os.execve = execute
sys.argv = [helper, *args]
runpy.run_path(helper, run_name='__main__')
`);
  const check = shell(setup + '\ncb_tools_linux_claude "$1" "$2"', [candidate, home]);
  // Nest the owner shim inside the execution probe when ownership is simulated.
  const run = spawnSync("/usr/bin/python3", ["-I", probe,
    ...(setup ? [env.TEST_OWNER_PROBE!] : []),
    path.join(root, "install/lib/linux-claude.py"), "run", candidate, home, manifest], { env, encoding: "utf8" });
  return { check, run };
}

describe.skipIf(process.platform === "win32")("Linux core host contracts", () => {
  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "linux-core ")));
    root = path.join(base, "board \u05d1");
    fs.cpSync(path.join(repo, "install"), path.join(root, "install"), { recursive: true });
    fs.copyFileSync(path.join(repo, "board.sh"), path.join(root, "board.sh"));
    env = { ...process.env, CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_UNAME: path.join(base, "uname"), CAMPAIGN_BOARD_OS_RELEASE: path.join(base, "os-release"), CAMPAIGN_BOARD_STATE_DIR: path.join(base, "state") };
    system("Linux");
    write(env.CAMPAIGN_BOARD_OS_RELEASE!, 'ID=ubuntu\nVERSION_ID="24.04"\n');
  });
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  it("selects Ubuntu x64 and rejects other releases, distros and architectures", () => {
    const code = 'cb_tools_platform || exit 2; printf "%s %s" "$cb_node_platform" "$cb_uv_target"';
    expect(shell(code).stdout).toBe("linux-x64 x86_64-unknown-linux-gnu");
    for (const release of ['ID=ubuntu\nVERSION_ID=22.04\n', 'ID=debian\nVERSION_ID=24.04\n', 'ID=ubuntu\nVERSION_ID=24.04\nID=debian\n']) {
      write(env.CAMPAIGN_BOARD_OS_RELEASE!, release);
      expect(shell(code).status).toBe(2);
    }
    write(env.CAMPAIGN_BOARD_OS_RELEASE!, 'ID=ubuntu\nVERSION_ID=24.04\n');
    system("Linux", "aarch64");
    expect(shell(code).status).toBe(2);
  });
  it("filters endpoints by both/windows on Linux and both/mac on Darwin", () => {
    write(path.join(root, "install/endpoints.txt"), "shared.example both\nmac.example mac\nwin.example windows\n");
    for (const [osName, accepted, refused] of [["Linux", "win", "mac"], ["Darwin", "mac", "win"]]) {
      system(osName);
      expect(shell('cb_tools_url "$1"', ["https://shared.example/file"]).status).toBe(0);
      expect(shell('cb_tools_url "$1"', [`https://${accepted}.example/file`]).status).toBe(0);
      expect(shell('cb_tools_url "$1"', [`https://${refused}.example/file`]).status).toBe(2);
      expect(shell('cb_tools_url "$1"', [`https://${accepted}.example.evil/file`]).status).toBe(2);
    }
  });
  it("reads lock JSON using isolated Python on Linux and plutil on Darwin", () => {
    const trace = path.join(base, "reader");
    // Override shell functions, never PATH or production executable resolution.
    const code = `function /usr/bin/plutil() { printf '%s\\n' plutil "$@" > '${trace}'; printf '24.22.3\\n'; }
function /usr/bin/python3() { printf '%s\\n' python "$@" > '${trace}'; printf '24.22.3\\n'; }
cb_tools_json node.version "$cb_board_root/install/tools.lock.json"`;
    for (const [name, reader] of [["Linux", "python"], ["Darwin", "plutil"]]) {
      system(name);
      expect(shell(code).status).toBe(0);
      const invocation = fs.readFileSync(trace, "utf8");
      expect(invocation.startsWith(reader + "\n")).toBe(true);
      if (reader === "python") expect(invocation).toContain("\n-I\n");
    }
    system("Linux");
    expect(shell("cb_tools_lock node.version").stdout.trim()).toBe(JSON.parse(fs.readFileSync(path.join(repo, "install/tools.lock.json"), "utf8")).node.version);
    expect(shell("cb_tools_lock claude.manifestBaseUrl").stdout.trim()).toBe("https://downloads.claude.ai/claude-code-releases");
  });
  it("does not enable test platform overrides in production", () => {
    system("Imaginary");
    env.CAMPAIGN_BOARD_TEST = "0";
    expect(shell("cb_tools_uname -s").stdout.trim()).toBe(os.type());
    write(env.CAMPAIGN_BOARD_OS_RELEASE!, 'ID=ubuntu\nVERSION_ID=22.04\n');
    env.CAMPAIGN_BOARD_CURL = path.join(base, "missing-curl");
    env.CAMPAIGN_BOARD_TOOLS_LOCK = path.join(base, "missing-lock");
    expect(shell('cb_tools_curl; printf "%s" "$cb_curl"').stdout).toBe("/usr/bin/curl");
    expect(shell("cb_tools_lock node.version").status).toBe(0);
    const overridden = shell("cb_tools_platform");
    delete env.CAMPAIGN_BOARD_OS_RELEASE;
    expect(overridden.status).toBe(shell("cb_tools_platform").status);
  });
  it.skipIf(process.platform !== "darwin")("reports missing apt Python before attempting a download", () => {
    const r = spawnSync("/bin/bash", [path.join(root, "install/steps/python.sh")], { env, encoding: "utf8", timeout: 15000 });
    expect(r.status, r.stdout + r.stderr).toBe(20);
    expect(r.stdout).toContain("@@board step=python status=fail code=PYTHON_MISSING_APT");
  });
  it("requires a private single-link ELF directly inside the versions directory", () => {
    const home = path.join(base, "account");
    const cli = path.join(home, ".local/bin/claude");
    const check = () => shell('cb_tools_linux_claude "$1" "$2"', [cli, home]);
    write(cli, "#!/bin/bash\nexit 0\n", 0o700);
    expect(check().status).toBe(2);
    write(cli, "\x7fELFfixture", 0o700);
    expect(check().status).toBe(2);
    fs.unlinkSync(cli);
    const native = path.join(home, ".local/share/claude/versions/2.1.1");
    write(native, "\x7fELFfixture", 0o700);
    fs.symlinkSync(native, cli);
    expect(check().status).toBe(0);
    fs.chmodSync(native, 0o720);
    expect(check().status).toBe(2);
    fs.chmodSync(native, 0o700);
    fs.linkSync(native, native + ".link");
    expect(check().status).toBe(2);
    fs.unlinkSync(native + ".link");
    fs.renameSync(native, native + "-beta");
    fs.unlinkSync(cli);
    fs.symlinkSync(native + "-beta", cli);
    expect(check().status).toBe(2);
    fs.unlinkSync(cli);
    const outside = path.join(home, "outside");
    write(outside, "\x7fELFfixture", 0o700);
    fs.symlinkSync(outside, cli);
    expect(check().status).toBe(2);
    fs.unlinkSync(cli);
    expect(spawnSync("/usr/bin/mkfifo", [cli]).status).toBe(0);
    fs.chmodSync(cli, 0o700);
    expect(check().status).toBe(2);
  });
  it("hashes Linux paths containing backslashes through stdin", () => {
    const file = path.join(base, "hash\\name");
    write(file, "fixture");
    const shim = process.platform === "darwin" ? 'function /usr/bin/sha256sum() { [ "$#" -eq 0 ] || return 2; /usr/bin/shasum -a 256; }; ' : "";
    expect(shell(shim + 'cb_tools_sha "$1"', [file]).stdout.trim()).toBe(createHash("sha256").update("fixture").digest("hex"));
  });
  it("saves the matching native Claude link and falls back to the verified version path", () => {
    const home = path.join(base, "account");
    const native = path.join(home, ".local/share/claude/versions/9.9.9");
    const cli = path.join(home, ".local/bin/claude");
    write(native, "\x7fELFfixture", 0o700);
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    for (const target of [native, null, native + ".missing"]) {
      if (target) fs.symlinkSync(target, cli);
      const r = saveClaude(home, native);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain(`Board Claude executable: ${target === native ? cli : native}\n`);
      if (target) fs.unlinkSync(cli);
    }
  });
  it.each(["symlinked bin", "two hops", "foreign link owner"])("saves the version path and rejects a saved link with %s", (layout) => {
    const home = path.join(base, "account");
    const native = path.join(home, ".local/share/claude/versions/9.9.9");
    const cli = path.join(home, ".local/bin/claude");
    write(native, "\x7fELFfixture", 0o700);
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.symlinkSync(native, cli);
    const check = (setup = "") => shell(setup + '\ncb_tools_linux_claude "$1" "$2"', [cli, home]);
    expect(check().status).toBe(0);
    let setup = "";
    if (layout === "symlinked bin") {
      const outside = path.join(base, "other");
      fs.renameSync(path.dirname(cli), outside);
      fs.symlinkSync(outside, path.dirname(cli));
    } else if (layout === "two hops") {
      const hop = path.join(base, "other/hop");
      fs.mkdirSync(path.dirname(hop));
      fs.symlinkSync(native, hop);
      fs.unlinkSync(cli);
      fs.symlinkSync(hop, cli);
    } else if (layout === "foreign link owner") {
      // Simulate only lstat's owner field, without requiring chown privileges
      // or adding an ownership override to the production helper.
      const probe = path.join(base, "link-owner.py");
      write(probe, `import os, runpy, stat, sys
helper, mode, *args = sys.argv[1:]
candidate = args[0]
real_lstat = os.lstat
def foreign_owner(file, *args, **kwargs):
    info = real_lstat(file, *args, **kwargs)
    if os.environ.get('CAMPAIGN_BOARD_TEST') == '1' and file == candidate and stat.S_ISLNK(info.st_mode):
        fields = list(info)
        fields[4] = os.getuid() + 1
        return os.stat_result(fields)
    return info
os.lstat = foreign_owner
sys.argv = [helper, mode, *args]
runpy.run_path(helper, run_name='__main__')
`);
      env.CAMPAIGN_BOARD_OWNER_PROBE = probe;
      setup = `function /usr/bin/python3() {
  if [ "$2" = "$cb_board_root/install/lib/linux-claude.py" ]; then
    command /usr/bin/python3 -I "$CAMPAIGN_BOARD_OWNER_PROBE" "\${@:2}"
  else
    command /usr/bin/python3 "$@"
  fi
}`;
      env.CAMPAIGN_BOARD_TEST = "0";
      expect(check(setup).status).toBe(0);
      env.CAMPAIGN_BOARD_TEST = "1";
    }
    const saved = saveClaude(home, native, setup);
    expect(saved.status, saved.stdout + saved.stderr).toBe(0);
    expect(saved.stdout).toContain(`Board Claude executable: ${native}\n`);
    expect(check(setup).status).toBe(2);
  });
  it.each(["absolute", "relative"])("rejects %s outside traversal and keeps execution on the saved version after the hop changes", (kind) => {
    const { home, native, cli } = nativeFixture();
    const hop = path.join(base, "other/a");
    fs.mkdirSync(hop, { recursive: true });
    const suffix = "other/a/../../account/.local/share/claude/versions/9.9.9";
    fs.unlinkSync(cli);
    fs.symlinkSync(kind === "absolute" ? `${base}/${suffix}` : `../../../${suffix}`, cli);
    expect(fs.realpathSync.native(cli)).toBe(native);
    const saved = saveClaude(home, cli);
    expect(saved.status, saved.stdout + saved.stderr).toBe(0);
    expect(saved.stdout).toContain(`Board Claude executable: ${native}\n`);
    expect(shell('cb_tools_linux_claude "$1" "$2"', [cli, home]).status).toBe(2);
    const savedPath = saved.stdout.match(/Board Claude executable: (.+)\n/)![1];
    const attacker = path.join(base, "attacker");
    const outside = path.join(attacker, "account/.local/share/claude/versions/9.9.9");
    write(outside, "#!/bin/sh\nprintf outside\n", 0o700);
    fs.mkdirSync(path.join(attacker, "x/y"), { recursive: true });
    fs.rmdirSync(hop);
    fs.symlinkSync(path.join(attacker, "x/y"), hop);
    expect(fs.realpathSync.native(cli)).toBe(outside);
    expect(shell('cb_tools_linux_claude "$1" "$2"', [cli, home]).status).toBe(2);
    // Shell fixtures let the host execute the chosen path on both Mac and Linux.
    fs.writeFileSync(native, "#!/bin/sh\nprintf verified\n");
    expect(spawnSync(cli, [], { encoding: "utf8" }).stdout).toBe("outside");
    expect(spawnSync(savedPath, [], { encoding: "utf8" }).stdout).toBe("verified");
  });
  it.each(["home", ".local", ".local/share", ".local/share/claude", ".local/share/claude/versions"])("checks %s for both direct versions paths and links offline", (suffix) => {
    const { home, native, cli } = nativeFixture();
    const directory = suffix === "home" ? home : path.join(home, suffix);
    for (const mode of [0o775, 0o777]) {
      fs.chmodSync(directory, mode);
      for (const candidate of [native, cli]) {
        const { check, run } = checkAndRun(candidate, home);
        expect(check.status, `${suffix}: ${candidate}`).toBe(2);
        expect(run.status, run.stderr).toBe(2);
        expect(run.stdout).not.toContain("EXECUTED");
      }
      expect(fs.statSync(directory).mode & 0o777).toBe(mode);
    }
  });
  it.each(["home", ".local", ".local/share", ".local/share/claude", ".local/share/claude/versions", "ancestor"])("fails closed for a foreign-owned %s without chmod or saving a path", (suffix) => {
    const { home, native, cli } = nativeFixture();
    const directory = suffix === "ancestor" ? base : suffix === "home" ? home : path.join(home, suffix);
    fs.chmodSync(directory, 0o755);
    const setup = foreignOwnerSetup(directory);
    for (const candidate of [native, cli]) {
      const { check, run } = checkAndRun(candidate, home, setup);
      expect(check.status).toBe(2);
      expect(run.status, run.stderr).toBe(2);
      expect(run.stdout).not.toContain("EXECUTED");
    }
    fs.chmodSync(directory, 0o775);
    const result = saveClaude(home, native, setup, true);
    expect(result.status, result.stdout + result.stderr).toBe(20);
    expect(result.stdout).toContain("status=fail code=CLAUDE_INSTALL_FAILED");
    expect(fs.existsSync(path.join(env.CAMPAIGN_BOARD_STATE_DIR!, "saved-claude"))).toBe(false);
    expect(fs.statSync(directory).mode & 0o777).toBe(0o775);
  });
  it.each(["home", "ancestor"])("never repairs a writable %s and fails installation", (location) => {
    const { home, native, cli } = nativeFixture();
    const directory = location === "home" ? home : base;
    for (const mode of [0o775, 0o777, ...(location === "home" ? [0o1777] : [])]) {
      fs.chmodSync(directory, mode);
      for (const candidate of [native, cli]) {
        const { check, run } = checkAndRun(candidate, home);
        expect(check.status).toBe(2);
        expect(run.status).toBe(2);
        expect(run.stdout).not.toContain("EXECUTED");
      }
      const result = saveClaude(home, native, "", true);
      expect(result.status, result.stdout + result.stderr).toBe(20);
      expect(result.stdout).toContain("status=fail code=CLAUDE_INSTALL_FAILED");
      expect(fs.existsSync(path.join(env.CAMPAIGN_BOARD_STATE_DIR!, "saved-claude"))).toBe(false);
      expect(fs.statSync(directory).mode & 0o7777).toBe(mode);
    }
  });
  it("permits a sticky writable ancestor but keeps home-to-versions checks strict", () => {
    const { home, native, cli } = nativeFixture();
    fs.chmodSync(base, 0o1777);
    expect(checkAndRun(native, home).run.stdout).toBe("EXECUTED\n");
    expect(shell('cb_tools_linux_claude "$1" "$2"', [cli, home]).status).toBe(0);
  });
  it("requires a safe bin directory only for links and never chmods a symlink target", () => {
    const { home, native, cli } = nativeFixture();
    const bin = path.dirname(cli);
    fs.chmodSync(bin, 0o775);
    expect(shell('cb_tools_linux_claude "$1" "$2"', [cli, home]).status).toBe(2);
    expect(checkAndRun(native, home).run.stdout).toBe("EXECUTED\n");
    const outside = path.join(base, "outside-bin");
    fs.renameSync(bin, outside);
    fs.symlinkSync(outside, bin);
    const saved = saveClaude(home, native);
    expect(saved.status, saved.stdout + saved.stderr).toBe(0);
    expect(saved.stdout).toContain(`Board Claude executable: ${native}\n`);
    expect(fs.statSync(outside).mode & 0o777).toBe(0o775);
    expect(shell('cb_tools_linux_claude "$1" "$2"', [cli, home]).status).toBe(2);
  });
  it.each([0o775, 0o777, 0o700])("repairs only the five owned native directories from mode %s before saving the link", (mode) => {
    const { home, native, cli } = nativeFixture();
    const directories = [".local", ".local/bin", ".local/share", ".local/share/claude", ".local/share/claude/versions"].map(suffix => path.join(home, suffix));
    fs.chmodSync(home, 0o750);
    const unrelated = path.join(home, "unrelated");
    fs.mkdirSync(unrelated);
    fs.chmodSync(unrelated, 0o775);
    for (const directory of directories) fs.chmodSync(directory, mode);
    expect(shell('cb_tools_linux_claude "$1" "$2"', [cli, home]).status).toBe(mode === 0o700 ? 0 : 2);
    const result = saveClaude(home, native, "", true);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("status=skip code=CLAUDE_PRESENT");
    expect(fs.readFileSync(path.join(env.CAMPAIGN_BOARD_STATE_DIR!, "saved-claude"), "utf8")).toContain(".local/bin/claude");
    expect(shell('cb_tools_linux_claude "$1" "$2"', [cli, home]).status).toBe(0);
    for (const directory of directories) expect(fs.statSync(directory).mode & 0o777).toBe(mode & ~0o022);
    expect(fs.statSync(home).mode & 0o777).toBe(0o750);
    expect(fs.statSync(unrelated).mode & 0o777).toBe(0o775);
  });
  it.each(["absolute", "relative"])("keeps an owned direct %s link through a native self-update", (kind) => {
    const home = path.join(base, "account");
    const native = path.join(home, ".local/share/claude/versions/9.9.9");
    const updated = path.join(path.dirname(native), "9.9.10");
    const cli = path.join(home, ".local/bin/claude");
    write(native, "\x7fELFfixture", 0o700);
    fs.chmodSync(home, 0o750);
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    const link = (target: string) => fs.symlinkSync(kind === "absolute" ? target : path.relative(path.dirname(cli), target), cli);
    link(native);
    const saved = saveClaude(home, native);
    expect(saved.status, saved.stdout + saved.stderr).toBe(0);
    expect(saved.stdout).toContain(`Board Claude executable: ${cli}\n`);
    expect(shell('cb_tools_linux_claude "$1" "$2"', [cli, home]).status).toBe(0);
    write(updated, "\x7fELFupdated", 0o700);
    fs.unlinkSync(cli);
    link(updated);
    fs.unlinkSync(native);
    expect(shell('cb_tools_linux_claude "$1" "$2"', [cli, home]).status).toBe(0);
  });
  it("rejects an unsafe saved Linux Claude path before running doctor", () => {
    const marker = path.join(base, "doctor-ran");
    fs.mkdirSync(env.CAMPAIGN_BOARD_STATE_DIR!, { recursive: true });
    const r = shell(`source "$cb_board_root/install/mac/finish.sh"
cb_finish_init() {
  cb_state=$CAMPAIGN_BOARD_STATE_DIR
  cb_account_home=$HOME
  CAMPAIGN_COUNCIL_CLAUDE_BIN=/usr/bin/true
}
cb_mac_foreground_bound() { touch '${marker}'; }
cb_doctor`);
    expect(r.status, r.stdout + r.stderr).toBe(20);
    expect(r.stdout).toContain("code=DOCTOR_FAIL");
    expect(fs.existsSync(marker)).toBe(false);
  });
  it("routes the Linux doctor Python sandbox failure to its Hebrew catalog key", () => {
    const report = JSON.stringify({ schema: 1, ok: false,
      checks: [{ id: "python-sandbox", status: "fail", summary: "private-canary" }] });
    write(path.join(base, "node/bin/node"), `#!/bin/bash\nprintf '%s\\n' '${report}'\nexit 1\n`, 0o700);
    fs.mkdirSync(path.join(env.CAMPAIGN_BOARD_STATE_DIR!, "logs"), { recursive: true });
    const r = shell(`source "$cb_board_root/install/mac/finish.sh"
CB_TEST_NODE=$1
cb_state=$CAMPAIGN_BOARD_STATE_DIR
cb_node_dir=$2/node
cb_node_platform=linux-x64
cb_helper=$cb_board_root/install/lib/finish.mjs
cb_doctor_file=$2/doctor.json
cb_env=()
cb_finish_node() {
  case "$2" in
    port) printf '4310\\n' ;;
    preview) printf '4326\\n' ;;
    doctor-result) "$CB_TEST_NODE" "$@" ;;
  esac
}
cb_message() { printf 'catalog=%s\\n' "$1"; }
cb_doctor_body`, [process.execPath, base]);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("catalog=doctor.fail.python-sandbox\n");
    const logged = JSON.parse(fs.readFileSync(path.join(env.CAMPAIGN_BOARD_STATE_DIR!, "logs/doctor.log"), "utf8"));
    expect(logged.checks.map((check: { id: string }) => check.id)).toEqual(["python-sandbox"]);
  });
  it("ignores the production Linux state override before acquiring the lock", () => {
    const r = shell(`source "$cb_board_root/install/linux/run.sh"
CAMPAIGN_BOARD_TEST=0
cb_new_attempt() { printf aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; }
cb_lock_acquire() { printf 'state=%s\\n' "\${CAMPAIGN_BOARD_STATE_DIR-unset}"; return 30; }
cb_linux_run node`);
    expect(r.status, r.stdout + r.stderr).toBe(30);
    expect(r.stdout).toContain("state=unset\n");
  });
  it("authenticates the bytes and executes the same descriptor despite a pathname swap", () => {
    const home = path.join(base, "account");
    const cli = path.join(home, ".local/share/claude/versions/9.9.9");
    const bytes = "\x7fELFfixture";
    write(cli, bytes, 0o700);
    const manifest = path.join(base, "manifest.json");
    const entry = { checksum: createHash("sha256").update(bytes).digest("hex"), size: Buffer.byteLength(bytes) };
    const probe = `import os, runpy, sys
helper, candidate, home, manifest = sys.argv[1:]
real_open = os.open
opened = []
def tracked_open(file, *args, **kwargs):
    if file == candidate:
        opened.append(file)
    return real_open(file, *args, **kwargs)
os.open = tracked_open
def execute(file, argv, env):
    assert file.startswith('/proc/self/fd/')
    fd = int(file.rsplit('/', 1)[1])
    assert opened == [candidate], opened
    assert argv[1:] == ['--version']
    os.rename(candidate, candidate + '.verified')
    with open(candidate, 'wb') as replacement:
        replacement.write(b'UNVERIFIED')
    os.lseek(fd, 0, os.SEEK_SET)
    assert os.read(fd, 100) == b'\\x7fELFfixture'
    print('verified descriptor')
    raise SystemExit(0)
os.execve = execute
sys.argv = [helper, 'run', candidate, home, manifest]
runpy.run_path(helper, run_name='__main__')`;
    const run = () => spawnSync("/usr/bin/python3", ["-I", "-c", probe, path.join(root, "install/lib/linux-claude.py"), cli, home, manifest], { encoding: "utf8" });
    const validManifest = JSON.stringify({ platforms: { "linux-x64": entry } });
    const invalidManifests = [{ ...entry, size: entry.size + 1 }, { ...entry, checksum: "0".repeat(64) }, { ...entry, checksum: entry.checksum.toUpperCase() }, { ...entry, size: true }, { ...entry, size: 0 }, { ...entry, size: String(entry.size) }]
      .map(invalid => JSON.stringify({ platforms: { "linux-x64": invalid } }));
    invalidManifests.push(validManifest.padEnd(65537, " "));
    for (const invalid of invalidManifests) {
      write(manifest, invalid);
      const r = run();
      expect(r.status, r.stderr).toBe(2);
      expect(r.stdout).toBe("");
      expect(fs.readFileSync(cli, "utf8")).toBe(bytes);
    }
    write(manifest, JSON.stringify({ platforms: { "linux-x64": entry } }));
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe("verified descriptor\n");
    expect(fs.readFileSync(cli, "utf8")).toBe("UNVERIFIED");
  });
  it("parses os-release without an interpreter or evaluating shell content", () => {
    expect(shell('function /usr/bin/python3() { return 99; }; cb_tools_platform').status).toBe(0);
    const marker = path.join(base, "evaluated");
    write(env.CAMPAIGN_BOARD_OS_RELEASE!, `ID=ubuntu\nVERSION_ID="$(touch '${marker}')"\n`);
    expect(shell("cb_tools_platform").status).toBe(2);
    expect(fs.existsSync(marker)).toBe(false);
  });
  it("returns running/30 under the real protocol flock without running a body", () => {
    const r = shell(`cb_lock_acquire node aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa "$$" || exit 2
/bin/bash "$cb_board_root/board.sh" run node`);
    expect(r.status, r.stdout + r.stderr).toBe(30);
    expect(r.stdout).toBe("@@board step=node status=running code=STEP_BUSY\n");
    expect(r.stderr).toBe("");
  });
  it("loads saved Linux environment, prints notices once and validates body results", () => {
    const state = env.CAMPAIGN_BOARD_STATE_DIR!;
    write(path.join(state, "env"), "export SAVED_VALUE=present\n");
    const code = `source "$cb_board_root/install/lib/install-state.sh"
source "$cb_board_root/install/linux/run.sh"
cb_linux_body() {
  [ "$SAVED_VALUE" = present ] && [ "$NODE_EXTRA_CA_CERTS" = /etc/ssl/certs/ca-certificates.crt ] || return 2
  [ -z "\${CURL_SSL_BACKEND-}" ] || return 2
  for name in BASH_ENV ENV XDG_CACHE_HOME XDG_DATA_HOME XDG_CONFIG_HOME XDG_STATE_HOME SSL_CERT_DIR; do
    [ -z "\${!name-}" ] || return 2
  done
  cb_message install.node.ok
  cb_line node ok NODE_OK
}
cb_linux_run node`;
    env.CURL_SSL_BACKEND = "secure-transport";
    for (const name of ["BASH_ENV", "ENV", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "SSL_CERT_DIR"]) env[name] = "/nonexistent";
    const r = shell(code);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout.match(/^@@board /gm)).toHaveLength(1);
    expect(r.stdout.trim().split("\n")).toHaveLength(2);
    expect(fs.statSync(path.join(state, "phases/node.lock")).mode & 0o777).toBe(0o600);
    expect(shell(code.replace("cb_line node ok NODE_OK", "cb_line node ok NODE_OK; return 20")).stdout).toBe("@@board step=node status=fail code=STEP_RESULT_MISMATCH\n");
    expect(shell(code.replace("cb_line node ok NODE_OK", "cb_line node ok NODE_OK; echo late")).stdout).toBe("@@board step=node status=fail code=STEP_RESULT_MISMATCH\n");
    expect(shell(code.replace("cb_line node ok NODE_OK", "cb_line node ok NODE_OK; echo")).status).toBe(0);
  });
  it("reads the root refusal through isolated Python when plutil is absent", () => {
    const source = fs.readFileSync(path.join(root, "board.sh"), "utf8");
    expect(source).toContain('[ -x /usr/bin/plutil ]');
    const fallback = source.match(/else\n(\s+\/usr\/bin\/python3 -I -c[\s\S]*?)\n    fi/);
    expect(fallback).not.toBeNull();
    env.LC_ALL = 'C';
    const runFallback = () => shell(fallback![1].replace('python3 -I', 'python3 -I -X utf8=0'));
    const message = JSON.parse(fs.readFileSync(path.join(root, "install/messages-he.json"), "utf8"))["install.mac.RUN_AS_ROOT"];
    expect(runFallback().stdout).toBe(message + "\n");
    fs.writeFileSync(path.join(root, "install/messages-he.json"), "invalid");
    expect(runFallback().stdout + runFallback().stderr).toBe("");
  });
  it.each(["protocol.sh", "install-state.sh", "tools.sh"])("reports early load failure for %s", file => {
    fs.writeFileSync(path.join(root, "install/lib", file), "return 2\n");
    for (const [args, step] of [[["run", "node"], "node"], [["status", "python"], "python"], [["stop"], "stop"], [["run", "BAD"], "board"]] as const) {
      const r = spawnSync("/bin/bash", ["--norc", "-uc", 'function /usr/bin/id() { echo 501; }; source "$1/board.sh" "${@:2}"', "test", root, ...args], { env, encoding: "utf8" });
      expect(r.status).toBe(20);
      expect(r.stdout).toBe(`@@board step=${step} status=fail code=PROTOCOL_ERROR\n`);
    }
  });
  it("refuses Linux run as root before loading any library and names the step", () => {
    fs.rmSync(path.join(root, "install/lib"), { recursive: true });
    const r = spawnSync("/bin/bash", ["--norc", "-uc", `function /usr/bin/id() { echo 0; }
function /usr/bin/plutil() { return 1; }
source "$1/board.sh" run node`, "test", root], { env, encoding: "utf8" });
    expect(r.status).toBe(20);
    const message = fs.existsSync("/usr/bin/plutil") ? "" : JSON.parse(fs.readFileSync(path.join(root, "install/messages-he.json"), "utf8"))["install.mac.RUN_AS_ROOT"] + "\n";
    expect(r.stdout).toBe(message + "@@board step=node status=fail code=RUN_AS_ROOT\n");
    expect(r.stderr).toBe("");
  });
  it("preserves the Mac root guard before grammar and ignores inherited note context", () => {
    system("Darwin");
    env.CB_NOTE_STEP = "node";
    env.CB_NOTE_ATTEMPT = "a".repeat(32);
    for (const args of [["run", "node"], ["unknown"], ["answers-ready"], ["stop"], ["support-bundle"], ["uninstall"]]) {
      // The Hebrew line comes from Apple plutil; off macOS a stand-in prints it so the root-before-grammar order is still proven.
      const plutil = process.platform === "darwin" ? "" : "function /usr/bin/plutil() { printf 'message\\n'; }; ";
      const r = shell(plutil + 'function /usr/bin/id() { echo 0; }; source "$cb_board_root/board.sh" "$@"', args);
      expect(r.status).toBe(20);
      expect(r.stdout.trim().split("\n")).toHaveLength(2);
      expect(r.stdout).toContain("code=RUN_AS_ROOT");
    }
    expect(fs.existsSync(path.join(env.CAMPAIGN_BOARD_STATE_DIR!, "phases"))).toBe(false);
  });
  it("refuses run on Darwin and excludes later Windows packages", () => {
    system("Darwin");
    let r = spawnSync("/bin/bash", [path.join(root, "board.sh"), "run", "node"], { env, encoding: "utf8" });
    expect(r.status).toBe(2); expect(r.stderr).toContain("Usage:");
    system("Linux");
    for (const args of [["answers-ready"], ["stop"], ["support-bundle"], ["uninstall"], ["run"], ["run", "node", "extra"], ["start", "node"], ["wait", "node"], ["status", "node"], ...["launcher", "first-start", "claude-find", "claude-login", "claude-status", "doctor"].map(step => [step]), ...["launcher", "first-start", "claude-login", "stop", "update", "uninstall", "platform", "clt", "selftest"].map(step => ["run", step])]) {
      r = spawnSync("/bin/bash", [path.join(root, "board.sh"), ...args], { env, encoding: "utf8" });
      expect(r.status, args.join(" ")).toBe(2);
      expect(r.stderr).toContain("Usage:");
    }
  });
});

const docker = process.env.CAMPAIGN_BOARD_DOCKER === "1" && spawnSync("docker", ["info"], { timeout: 15000, stdio: "ignore" }).status === 0;
describe.skipIf(!docker)("Ubuntu 24.04 amd64 core integration", () => {
  function container(real: boolean) {
    const r = spawnSync("docker", ["run", "--rm", "--platform", "linux/amd64", "-v", `${repo}:/source:ro`, "ubuntu:24.04", "/usr/bin/bash", "/source/tests/install/fixtures/linux-core-container.sh", real ? "real" : "fake"], { encoding: "utf8", timeout: 900000, maxBuffer: 8 * 1024 * 1024 });
    expect(r.error, r.stderr).toBeUndefined();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("Linux core integration passed");
  }
  it("runs fake tools, inbox configuration, locking and refusal cases as a non-root user", () => container(false), 950000);
  it.skipIf(process.env.CAMPAIGN_BOARD_REAL_DOWNLOADS !== "1")("installs real Node, uv, apt Python and manifest-verified Claude", () => container(true), 950000);
});
