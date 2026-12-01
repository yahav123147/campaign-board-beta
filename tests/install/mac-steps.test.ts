import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Next.js types make NODE_ENV required on ProcessEnv; child environments here are deliberately minimal.
const asEnv = (value: Record<string, string | undefined>) => value as NodeJS.ProcessEnv;

vi.setConfig({ testTimeout: 30_000 });
const repo = process.cwd();
const unicode = "\u05d1\u05d3\u05d9\u05e7\u05d4";
let base: string, root: string, state: string, env: Record<string, string | undefined>;
const read = (p: string) => fs.readFileSync(p, "utf8");
function write(p: string, value: string) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, value, { mode: 0o600 }); }
function fake(name: string, body: string) {
  const p = path.join(base, name);
  write(p, `#!/bin/bash\nset -eu\n${body}\n`); fs.chmodSync(p, 0o700);
  env[`CAMPAIGN_BOARD_${name.toUpperCase().replaceAll("-", "_")}`] = p;
  return p;
}
function run(name: string, extra: Record<string, string | undefined> = {}) {
  return spawnSync("/bin/bash", [path.join(root, "board.sh"), ...(name.startsWith("claude-") ? [name] : ["help"])], { env: asEnv({ ...env, ...extra }), encoding: "utf8", timeout: 28000 });
}
function step(name: string, extra: Record<string, string | undefined> = {}) {
  return spawnSync("/bin/bash", [path.join(root, "install/steps", `${name}.sh`)], { env: asEnv({ ...env, ...extra }), encoding: "utf8", timeout: 28000 });
}
function board(command: string, name: string, extra: Record<string, string | undefined> = {}) {
  return spawnSync("/bin/bash", [path.join(root, "board.sh"), command, name], { env: asEnv({ ...env, ...extra }), encoding: "utf8", timeout: 28000 });
}
function quote(value: string) {
  return spawnSync("/bin/bash", ["-c", 'LC_ALL=C; printf "%q" "$1"', "quote", value], { encoding: "utf8" }).stdout;
}
function shell(script: string, args: string[] = []) {
  return spawnSync("/bin/bash", ["--norc", "-uc", script, "test", ...args], { env: asEnv(env), cwd: base, encoding: "utf8", timeout: 28000 });
}
function expectCode(r: ReturnType<typeof run>, code: string, status = 0) {
  expect(r.error).toBeUndefined(); expect(r.status, r.stdout + r.stderr).toBe(status);
  expect(r.stderr).toBe(""); expect(r.stdout.match(/^@@board .+$/gm)).toHaveLength(1);
  expect(r.stdout).toContain(`code=${code}`); expect(r.stdout).toMatch(/[\u0590-\u05ff]/);
}

describe.skipIf(process.platform !== "darwin")("Mac platform and foreground steps", () => {
  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `mac-steps ${unicode} `)));
    root = path.join(base, `board ${unicode}`); state = path.join(base, `state ${unicode}`);
    fs.mkdirSync(root); fs.mkdirSync(state);
    fs.cpSync(path.join(repo, "install"), path.join(root, "install"), { recursive: true });
    fs.copyFileSync(path.join(repo, "board.sh"), path.join(root, "board.sh"));
    env = { ...process.env, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_STATE_DIR: state, CAMPAIGN_COUNCIL_CLAUDE_BIN: "", TEST_ROOT: base,
      CAMPAIGN_BOARD_CI_RUNNER: undefined, RUNNER_ENVIRONMENT: undefined };
    fake("sysctl", 'case "$2" in hw.optional.arm64) echo "${ARM:-1}" ;; hw.machine) echo "${MACHINE:-arm64}" ;; hw.memsize) echo "${MEMORY:-17179869184}" ;; esac');
    fake("sw-vers", 'echo "${VERSION:-14.0}"');
    fake("df", 'printf "Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/disk 90000000 10000 %s 1%% /home\\n" "${DISK:-80000000}"');
    fake("curl", 'for url; do :; done; [ "${BLOCKED:-}" != 1 ] && [ "$url" != "https://${BLOCKED_HOST:-}/" ]');
    fake("openssl", 'if [ "$1" = s_client ]; then if [ -n "${FILTER_HOST:-}" ] && [ "$3" != "$FILTER_HOST:443" ]; then cat "$TEST_ROOT/clean.pem"; else cat "$TEST_ROOT/chain.pem"; fi; else exec /usr/bin/openssl "$@"; fi');
    fake("security", 'if [ "$1" = find-certificate ]; then cat "$TEST_ROOT/roots.pem"; else [ "${UNTRUSTED:-}" != 1 ]; fi');
    fake("xcode-select", 'if [ "$1" = -p ]; then [ -d "$TEST_ROOT/clt" ] && echo "$TEST_ROOT/clt"; else echo install >> "$TEST_ROOT/dialogs"; fi');
    fake("git", 'echo git version 2.0');
    fake("pgrep", '[ "${INSTALLING:-}" = 1 ]');
    fake("open", 'printf "%s\\n" "$@" > "$TEST_ROOT/open.args"');
    fake("claude", 'if [ "$1" = --version ]; then echo "${CLI_VERSION:-2.1.328} (Claude Code)"; else printf "%s" "${AUTH_JSON:-}"; echo secret-stderr >&2; fi');
    env.CAMPAIGN_COUNCIL_CLAUDE_BIN = path.join(base, "claude");
    // A real public root supplied in the repository, also named in the Mozilla list.
    const cert = read(path.join(repo, "tests/install/fixtures/root-0.txt"));
    write(path.join(base, "chain.pem"), cert);
    write(path.join(base, "clean.pem"), cert);
    write(path.join(base, "roots.pem"), cert);
  });
  afterEach(async () => {
    const active = path.join(state, "fake-active");
    for (let i = 0; i < 100 && fs.existsSync(active) && fs.readdirSync(active).length; i++) await new Promise(resolve => setTimeout(resolve, 50));
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("lists every worker and foreground command", () => {
    const r = run("help"); expect(r.status).toBe(0);
    for (const name of ["selftest", "platform", "clt", "node", "python", "claude-install", "deps", "browser", "claude-find", "claude-status", "claude-login"]) expect(r.stdout).toContain(name);
  });
  it.each([["VERSION", "13.4", "PLATFORM_TOO_OLD"], ["ARM", "9", "PLATFORM_UNSUPPORTED"], ["MEMORY", "4294967296", "MEMORY_LOW"], ["DISK", "100", "DISK_LOW"]])("rejects %s", (key, value, code) => expectCode(step("platform", { [key]: value }), code, 20));
  it.each([
    ["1", "github-hosted", true], ["1", "self-hosted", false],
    [undefined, undefined, false], ["1", undefined, false],
    [undefined, "github-hosted", false], ["0", "github-hosted", false],
  ] as const)("gates resource warnings on CI flags %s / %s", (flag, runner, softened) => {
    const flags = { CAMPAIGN_BOARD_CI_RUNNER: flag, RUNNER_ENVIRONMENT: runner };
    const catalog = JSON.parse(read(path.join(root, "install/messages-he.json")));
    for (const [resource, value, code] of [["MEMORY", "7516192768", "MEMORY_LOW"], ["DISK", "100", "DISK_LOW"]]) {
      const result = step("platform", { ...flags, [resource]: value });
      expectCode(result, softened ? "PLATFORM_OK" : code, softened ? 0 : 20);
      expect(result.stdout).toContain(catalog[`install.mac.${code}`]);
    }
  });
  it("continues after both resource warnings but keeps other hosted-runner failures", () => {
    const flags = { CAMPAIGN_BOARD_CI_RUNNER: "1", RUNNER_ENVIRONMENT: "github-hosted", MEMORY: "7516192768", DISK: "100" };
    expectCode(step("platform", flags), "PLATFORM_OK");
    for (const [key, value, code] of [["VERSION", "13.4", "PLATFORM_TOO_OLD"], ["ARM", "9", "PLATFORM_UNSUPPORTED"], ["BLOCKED_HOST", "registry.npmjs.org", "FILTER_BLOCKED"]]) {
      expectCode(step("platform", { ...flags, [key]: value }), code, 20);
    }
  });
  it.each(["memory", "disk"])("does not soften %s when removed from ciRunner.softens", resource => {
    const file = path.join(root, "install/rules.json");
    const rules = JSON.parse(read(file));
    rules.ciRunner.softens = rules.ciRunner.softens.filter((item: string) => item !== resource);
    write(file, JSON.stringify(rules));
    expectCode(step("platform", { CAMPAIGN_BOARD_CI_RUNNER: "1", RUNNER_ENVIRONMENT: "github-hosted",
      ...(resource === "memory" ? { MEMORY: "7516192768" } : { DISK: "100" }) }), resource === "memory" ? "MEMORY_LOW" : "DISK_LOW", 20);
  });
  it("rejects non-Darwin even with both CI flags", () => {
    env.CAMPAIGN_BOARD_CI_RUNNER = "1"; env.RUNNER_ENVIRONMENT = "github-hosted";
    expectCode(shell('/usr/bin/uname() { echo Linux; }; source "$1/install/steps/platform.sh"', [root]), "PLATFORM_UNSUPPORTED", 20);
  });
  it("passes a clean network, warns on 8 GB, and preserves foreign env lines", () => {
    write(path.join(state, "env"), "export PATH=/usr/bin:/bin\nexport KEEP=value\n");
    const r = step("platform", { MEMORY: "8589934592" }); expectCode(r, "PLATFORM_OK");
    expect(r.stdout.trim().split("\n")).toHaveLength(3);
    expect(read(path.join(state, "env"))).toContain("export KEEP=value");
  });
  it("names the specific blocked site without curl output", () => {
    const r = step("platform", { BLOCKED_HOST: "registry.npmjs.org" });
    expectCode(r, "FILTER_BLOCKED", 20);
    expect(r.stdout).toContain(JSON.parse(read(path.join(root, "install/messages-he.json")))["install.mac.site.registry.npmjs.org"]);
  });
  it.each([
    [{ MEMORY: "8589934592" }, "PLATFORM_OK", 0, ["MEMORY_WARN", "PLATFORM_OK"]],
    [{ BLOCKED_HOST: "registry.npmjs.org" }, "FILTER_BLOCKED", 20, ["site.registry.npmjs.org", "FILTER_BLOCKED"]],
  ] as const)("delivers worker notes through wait and status: %s", (extra, code, exit, keys) => {
    env.CAMPAIGN_BOARD_LAUNCHCTL = path.join(repo, "tests/install/fixtures/fake-launchctl.sh");
    fs.chmodSync(env.CAMPAIGN_BOARD_LAUNCHCTL, 0o755);
    expect(board("start", "platform", extra).status).toBe(0);
    const waited = board("wait", "platform"); expectCode(waited, code, exit);
    const status = board("status", "platform"); expectCode(status, code, exit);
    const catalog = JSON.parse(read(path.join(root, "install/messages-he.json")));
    for (const result of [waited, status]) {
      expect(result.stdout.trim().split("\n").slice(0, -1)).toEqual(keys.map(key => catalog[`install.mac.${key}`]));
    }
    const notes = path.join(state, "phases/platform.notes");
    expect(fs.statSync(notes).mode & 0o777).toBe(0o600);
    expect(read(notes).split("\n")[0]).toBe(read(path.join(state, "phases/platform.current")).trim());
    write(notes, `${"a".repeat(32)}\ninstall.mac.MEMORY_WARN\n`);
    expect(board("status", "platform").stdout).not.toContain(catalog["install.mac.MEMORY_WARN"]);
    expect(board("wait", "platform").stdout).not.toContain(catalog["install.mac.MEMORY_WARN"]);
  });
  it("validates note keys and values, fills placeholders, and refuses stale writers", () => {
    const attempt = "b".repeat(32);
    const messages = path.join(root, "install/messages-he.json");
    const catalog = JSON.parse(read(messages)); catalog["test.note"] = "{site}: " + catalog["install.mac.MEMORY_WARN"];
    write(messages, JSON.stringify(catalog));
    write(path.join(state, "phases/platform.current"), attempt + "\n");
    const pre = 'source "$1/install/lib/protocol.sh"; export CB_NOTE_STEP=platform CB_NOTE_ATTEMPT="$2"; ';
    expect(shell(pre + 'cb_note test.note site=example.com', [root, attempt]).status).toBe(0);
    const file = path.join(state, "phases/platform.notes"); const saved = read(file);
    for (const args of ['absent.key', 'test.note "site=$(echo bad) extra"', 'test.note site=bad=bad', 'test.note site=ok unknown=value']) {
      expect(shell(pre + 'cb_note ' + args, [root, attempt]).status).toBe(2);
      expect(read(file)).toBe(saved);
    }
    expect(shell(pre + 'cb_note test.note site=example.com', [root, "c".repeat(32)]).status).toBe(2);
    expect(read(file)).toBe(saved);
    expect(shell('source "$1/install/lib/protocol.sh"; cb_print_notes platform "$2"', [root, attempt]).stdout).toBe(`example.com: ${catalog["install.mac.MEMORY_WARN"]}\n`);
    write(path.join(state, "phases/platform.json"), JSON.stringify({ attempt, status: "running", exitCode: null, startedAt: null, endedAt: null, last: "" }, null, 2) + "\n");
    const expected = `example.com: ${catalog["install.mac.MEMORY_WARN"]}\n`;
    expect(board("status", "platform").stdout).toBe(expected + `@@board step=platform status=running code=WORKER_RUNNING attempt=${attempt}\n`);
    const running = shell('source "$1/install/lib/protocol.sh"; cb_lock_acquire platform "$2" "$$"; cb_wait platform 0', [root, attempt]);
    expect(running.status).toBe(30);
    expect(running.stdout).toBe(expected + "@@board step=platform status=running code=WORKER_RUNNING\n");
    const next = "c".repeat(32); write(path.join(state, "phases/platform.current"), next + "\n");
    expect(shell(pre + 'cb_note install.mac.PLATFORM_OK', [root, next]).status).toBe(0);
    expect(read(file)).toBe(`${next}\ninstall.mac.PLATFORM_OK\n`);
  });
  it.each(["", "not a certificate\n"])("retries an unusable chain and continues after system trust passed: %s", chain => {
    write(path.join(base, "chain.pem"), chain);
    fake("openssl", 'if [ "$1" = s_client ]; then echo "$3" >> "$TEST_ROOT/probes"; cat "$TEST_ROOT/chain.pem"; else exec /usr/bin/openssl "$@"; fi');
    const result = step("platform");
    expect(result.stderr).toContain("system trust passed, treating as not filtered");
    expectCode({ ...result, stderr: "" }, "PLATFORM_OK");
    const hosts = read(path.join(root, "install/endpoints.txt")).split("\n").filter(line => /\s(mac|both)$/.test(line)).length;
    expect(read(path.join(base, "probes")).trim().split("\n")).toHaveLength(hosts * 2);
    expect(fs.existsSync(path.join(state, "ca/inspection.pem"))).toBe(false);
  });
  it("uses a usable chain returned on the second attempt", () => {
    fake("openssl", 'if [ "$1" = s_client ]; then if [ ! -f "$TEST_ROOT/retried" ]; then touch "$TEST_ROOT/retried"; exit 1; fi; echo "$3" >> "$TEST_ROOT/successful-probes"; cat "$TEST_ROOT/chain.pem"; else exec /usr/bin/openssl "$@"; fi');
    expectCode(step("platform"), "PLATFORM_OK");
    expect(fs.existsSync(path.join(base, "retried"))).toBe(true);
    expect(read(path.join(base, "successful-probes"))).toContain("github.com:443");
  });
  it.each(["claude-find", "claude-status", "claude-login"])("refuses non-Darwin before side effects: %s", command => {
    const file = path.join(root, "install/mac/claude.sh");
    write(file, read(file).replace('$(/usr/bin/uname -s)', 'Linux'));
    expectCode(run(command), "PLATFORM_UNSUPPORTED", 20);
    expect(fs.readdirSync(state)).toEqual([]);
  });
  it("reports certificate inspection I/O errors as PROTOCOL_ERROR through the worker", () => {
    write(path.join(root, "install/mozilla-roots.txt"), "");
    fake("security", "exit 2");
    env.CAMPAIGN_BOARD_LAUNCHCTL = path.join(repo, "tests/install/fixtures/fake-launchctl.sh");
    expect(board("start", "platform").status).toBe(0);
    expectCode(board("wait", "platform"), "PROTOCOL_ERROR", 20);
  });
  it("leaves proxy settings in the probe environment without command arguments", () => {
    fake("curl", '[ "$HTTPS_PROXY" = http://proxy.example:8080 ] && [ "$https_proxy" = http://proxy.example:8081 ]');
    fake("openssl", 'printf "%s\\n" "$HTTPS_PROXY" >> "$TEST_ROOT/proxy-probes"; [ "$HTTPS_PROXY" = http://proxy.example:8080 ]; if [ "$1" = s_client ]; then cat "$TEST_ROOT/chain.pem"; else exec /usr/bin/openssl "$@"; fi');
    expectCode(step("platform", { HTTPS_PROXY: "http://proxy.example:8080", https_proxy: "http://proxy.example:8081", ALL_PROXY: "http://proxy.example:8082", NO_PROXY: "localhost" }), "PLATFORM_OK");
    expect(read(path.join(base, "proxy-probes")).trim().split("\n").every(value => value === "http://proxy.example:8080")).toBe(true);
  });
  it.each([[0, 4], [1, 3], [2, 2], [7, 2]])("maps root inspection return %s to %s", (input, output) => {
    // Force a usable non-Mozilla chain without replacing network classification.
    write(path.join(root, "install/mozilla-roots.txt"), "");
    const r = shell('source "$1/install/lib/mac-steps.sh"; source "$1/install/lib/inspection.sh"; cb_mac_init; result=$2; cb_inspection_root() { return "$result"; }; cb_inspection_network', [root, String(input)]);
    expect(r.status, r.stderr).toBe(output);
  });
  it("asks for the Xcode license without opening the install dialog", () => {
    write(path.join(base, "Xcode.app/Contents/Developer/usr/bin/git"), "git");
    fake("xcode-select", 'if [ "$1" = -p ]; then echo "$TEST_ROOT/Xcode.app/Contents/Developer"; else echo install >> "$TEST_ROOT/dialogs"; fi');
    fake("git", "exit 69");
    expectCode(step("clt"), "CLT_LICENSE", 10);
    expect(fs.existsSync(path.join(base, "dialogs"))).toBe(false);
  });
  it.each(["clt", "Xcode.app/Contents/Developer"])("checks a running installer before probing git in %s", folder => {
    write(path.join(base, folder, "usr/bin/git"), "git");
    fake("xcode-select", `if [ "$1" = -p ]; then echo "$TEST_ROOT/${folder}"; else echo install >> "$TEST_ROOT/dialogs"; fi`);
    fake("git", 'echo called > "$TEST_ROOT/git.called"; exit 69');
    expectCode(step("clt", { INSTALLING: "1" }), "CLT_INSTALLING", 10);
    expect(fs.existsSync(path.join(base, "dialogs"))).toBe(false);
    expect(fs.existsSync(path.join(base, "git.called"))).toBe(false);
  });
  it("requests installation again for a broken CLT-only directory", () => {
    write(path.join(base, "clt/usr/bin/git"), "git"); fake("git", "exit 69");
    expectCode(step("clt"), "CLT_DIALOG", 10);
    expect(read(path.join(base, "dialogs"))).toBe("install\n");
  });
  it("renders messages without looking up the state home", () => {
    const r = shell('source "$1/install/lib/mac-steps.sh"; cb_home() { echo called >&2; return 2; }; cb_mac_result platform ok PLATFORM_OK', [root]);
    expectCode(r, "PLATFORM_OK");
  });
  it.each([false, true])("prints the machine result when a notice fails, worker=%s", worker => {
    const r = shell('source "$1/install/lib/mac-steps.sh"; cb_mac_result platform ok PLATFORM_OK', [root]);
    expectCode(r, "PLATFORM_OK");
    if (worker) { env.CB_NOTE_STEP = "platform"; env.CB_NOTE_ATTEMPT = "a".repeat(32); }
    else write(path.join(root, "install/messages-he.json"), "invalid");
    const failed = shell('source "$1/install/lib/mac-steps.sh"; cb_mac_result platform ok PLATFORM_OK', [root]);
    expect(failed.status).toBe(2);
    expect(failed.stdout).toBe("@@board step=platform status=ok code=PLATFORM_OK\n");
    const fallback = step("platform", { VERSION: "13.4" });
    expect(fallback.status).toBe(20);
    expect(fallback.stdout).toContain("@@board step=platform status=fail code=PROTOCOL_ERROR\n");
  });
  it("caps catalogs at 1 MiB independently of the 64 KiB note limit", () => {
    const file = path.join(root, "install/messages-he.json");
    const catalog = JSON.parse(read(file)); catalog["test.padding"] = "x".repeat(70000);
    write(file, JSON.stringify(catalog));
    expectCode(shell('source "$1/install/lib/mac-steps.sh"; cb_mac_result platform ok PLATFORM_OK', [root]), "PLATFORM_OK");
    const attempt = "a".repeat(32);
    write(path.join(state, "phases/platform.current"), attempt + "\n");
    const pre = 'source "$1/install/lib/protocol.sh"; export CB_NOTE_STEP=platform CB_NOTE_ATTEMPT="$2"; ';
    expect(shell(pre + 'cb_note install.mac.PLATFORM_OK', [root, attempt]).status).toBe(0);
    write(path.join(state, "phases/platform.notes"), attempt + "\n" + "x".repeat(65536));
    expect(shell(pre + 'cb_print_notes platform "$2"', [root, attempt]).status).toBe(2);
    catalog["test.padding"] = "x".repeat(1048576); write(file, JSON.stringify(catalog));
    expect(shell(pre + 'cb__notes render "" "" install.mac.PLATFORM_OK', [root, attempt]).status).toBe(2);
  });
  it("opens the CLT dialog once per retry, detects active installer, and rechecks real git", () => {
    expectCode(step("clt"), "CLT_DIALOG", 10);
    expectCode(step("clt", { INSTALLING: "1" }), "CLT_INSTALLING", 10);
    expect(read(path.join(base, "dialogs"))).toBe("install\n");
    write(path.join(base, "clt/usr/bin/git"), "git");
    expectCode(step("clt"), "CLT_OK"); expectCode(step("clt"), "CLT_PRESENT");
  });
  it("persists a quoted Claude path idempotently without damaging other env blocks", () => {
    write(path.join(state, "env"), "export PATH=/usr/bin:/bin\nexport KEEP=value\n");
    expectCode(run("claude-find"), "CLAUDE_FOUND"); const first = read(path.join(state, "env"));
    expectCode(run("claude-find"), "CLAUDE_FOUND"); expect(read(path.join(state, "env"))).toBe(first);
    expect(first).toContain("export KEEP=value"); expect(fs.statSync(path.join(state, "env")).mode & 0o777).toBe(0o600);
  });
  it("searches the foreground PATH even after a worker saved its bare PATH", () => {
    write(path.join(state, "env"), "export PATH=/usr/bin:/bin\n");
    expectCode(run("claude-find", { PATH: `${base}:/usr/bin:/bin`, CAMPAIGN_COUNCIL_CLAUDE_BIN: "relative-invalid" }), "CLAUDE_FOUND");
    expect(read(path.join(state, "env"))).toContain("CAMPAIGN_COUNCIL_CLAUDE_BIN=");
  });
  it("prefers caller, saved, PATH, local bin, then npm", () => {
    const caller = path.join(base, "caller"); const saved = path.join(base, "saved");
    const local = path.join(state, ".local/bin/claude");
    fs.copyFileSync(path.join(base, "claude"), caller); fs.copyFileSync(caller, saved);
    fs.mkdirSync(path.dirname(local), { recursive: true }); fs.copyFileSync(caller, local);
    for (const [configured, selected] of [[caller, caller], ["/missing", saved], ["/missing", path.join(base, "claude")], ["/missing", local]]) {
      write(path.join(state, "env"), `export PATH=/usr/bin:/bin\nexport CAMPAIGN_COUNCIL_CLAUDE_BIN=${quote(saved)}\n`);
      expectCode(run("claude-find", { PATH: `${base}:/usr/bin:/bin`, CAMPAIGN_COUNCIL_CLAUDE_BIN: configured }), "CLAUDE_FOUND");
      expect(read(path.join(state, "env"))).toContain(`export CAMPAIGN_COUNCIL_CLAUDE_BIN=${quote(selected)}\n# END`);
      if (selected === saved) fs.rmSync(saved);
      if (selected === path.join(base, "claude")) fs.rmSync(selected);
    }
  });
  it("falls back to the npm global prefix of a Node on PATH", () => {
    const prefix = path.join(base, "global-prefix");
    fs.mkdirSync(path.join(prefix, "bin"), { recursive: true });
    fs.renameSync(path.join(base, "claude"), path.join(prefix, "bin/claude"));
    fake("node", "exit 0"); fake("npm", `printf '%s\\n' '${prefix}'`);
    expectCode(run("claude-find", { PATH: `${base}:/usr/bin:/bin`, CAMPAIGN_COUNCIL_CLAUDE_BIN: "" }), "CLAUDE_FOUND");
  });
  it("reports old and missing CLI", () => {
    expectCode(run("claude-find", { CLI_VERSION: "2.0.99" }), "CLAUDE_CLI_OLD", 10);
    fs.rmSync(path.join(base, "claude")); expectCode(run("claude-find"), "CLAUDE_CLI_MISSING", 10);
  });
  it.each([[true, "max", "CLAUDE_READY", 0], [false, "max", "CLAUDE_LOGIN", 10], [true, "pro", "CLAUDE_TIER", 20], [true, null, "CLAUDE_TIER_UNKNOWN", 0], [true, "future", "CLAUDE_TIER", 20]])("handles auth %s %s privately", (loggedIn, subscriptionType, code, status) => {
    const r = run("claude-status", { AUTH_JSON: JSON.stringify({ loggedIn, subscriptionType, email: "PRIVATE_EMAIL", org: "PRIVATE_ORG" }) });
    expectCode(r, code as string, status as number);
    expect(r.stdout + r.stderr).not.toMatch(/PRIVATE_|secret-stderr/);
    for (const f of fs.readdirSync(path.join(state, "logs"))) expect(read(path.join(state, "logs", f))).not.toMatch(/PRIVATE_|secret-stderr/);
  });
  it.each([false, true])("matches doctor tier policy with pinned Node=%s", pinned => {
    if (pinned) {
      const lock = JSON.parse(read(path.join(root, "install/tools.lock.json")));
      const node = path.join(state, `tools/node-v${lock.node.version}-darwin-arm64/bin/node`);
      fs.mkdirSync(path.dirname(node), { recursive: true }); fs.symlinkSync(process.execPath, node);
    }
    for (const [fields, code, exit] of [
      [{ planTier: " Max 20x " }, "CLAUDE_READY", 0],
      [{ subscriptionType: " ", planTier: "MAX_5X" }, "CLAUDE_READY", 0],
      [{ subscriptionType: "future", planTier: "max" }, "CLAUDE_TIER", 20],
      [{ subscriptionType: "max_5x" }, "CLAUDE_TIER", 20],
      [{ planTier: "future" }, "CLAUDE_TIER", 20],
      [{ subscriptionType: "unknown" }, "CLAUDE_TIER", 20],
      [{}, "CLAUDE_TIER_UNKNOWN", 0],
    ] as const) expectCode(run("claude-status", { AUTH_JSON: JSON.stringify({ loggedIn: true, ...fields }) }), code, exit);
    for (const [fields, normalized] of [[{ subscriptionType: " Pro " }, "pro"], [{ planTier: " MAX_20X " }, "max"], [{}, "missing"]] as const) {
      env.AUTH_JSON = JSON.stringify({ loggedIn: true, ...fields });
      const parsed = shell('source "$1/install/lib/mac-steps.sh"; source "$1/install/mac/claude.sh"; cb_mac_init; printf %s "$AUTH_JSON" | cb_claude_auth_fields', [root]);
      expect(parsed.stdout).toBe(`true\n${normalized}\n`);
    }
    const rulesFile = path.join(root, "install/rules.json");
    const rules = JSON.parse(read(rulesFile)); rules.claude.requiredSubscriptionType = "pro";
    write(rulesFile, JSON.stringify(rules));
    expectCode(run("claude-status", { AUTH_JSON: JSON.stringify({ loggedIn: true, subscriptionType: " Pro " }) }), "CLAUDE_READY");
    expectCode(run("claude-status", { AUTH_JSON: JSON.stringify({ loggedIn: true, subscriptionType: "max" }) }), "CLAUDE_TIER", 20);
  });
  it("exports only the inspecting root, rewrites idempotently, and clears only its block on a clean network", () => {
    const cert = path.join(base, "filter.pem");
    const generated = spawnSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=Test filter", "-keyout", path.join(base, "private-test-key"), "-out", cert], { encoding: "utf8" });
    expect(generated.status, generated.stderr).toBe(0);
    const filter = read(cert); const mozilla = read(path.join(base, "roots.pem"));
    const openssl = (...args: string[]) => {
      const r = spawnSync("/usr/bin/openssl", args, { encoding: "utf8" }); expect(r.status, r.stderr).toBe(0);
    };
    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=Unrelated", "-keyout", path.join(base, "unrelated.key"), "-out", path.join(base, "unrelated.pem"));
    openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=registry.npmjs.org", "-keyout", path.join(base, "leaf.key"), "-out", path.join(base, "leaf.csr"));
    openssl("x509", "-req", "-in", path.join(base, "leaf.csr"), "-CA", cert, "-CAkey", path.join(base, "private-test-key"), "-CAcreateserial", "-days", "2", "-out", path.join(base, "leaf.pem"));
    write(path.join(base, "roots.pem"), mozilla + read(path.join(base, "unrelated.pem")) + filter);
    write(path.join(base, "chain.pem"), read(path.join(base, "leaf.pem")));
    write(path.join(state, "env"), "export PATH=/usr/bin:/bin\nexport KEEP=value\n");
    expectCode(step("platform", { FILTER_HOST: "registry.npmjs.org" }), "FILTER_CA_SAVED");
    expect(read(path.join(state, "ca/inspection.pem"))).toBe(filter);
    expect(read(path.join(state, "ca/ca.pem"))).toBe(read("/etc/ssl/cert.pem") + filter);
    const saved = read(path.join(state, "env"));
    expect(saved).toContain("NODE_EXTRA_CA_CERTS="); expect(saved).toContain("inspection.pem");
    expect(fs.statSync(path.join(state, "ca")).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(state, "ca/inspection.pem")).mode & 0o777).toBe(0o600);
    expectCode(step("platform"), "FILTER_CA_SAVED"); expect(read(path.join(state, "env"))).toBe(saved);
    expectCode(step("platform", { UNTRUSTED: "1" }), "FILTER_BLOCKED", 20);
    write(path.join(base, "chain.pem"), mozilla);
    expectCode(step("platform"), "PLATFORM_OK");
    expect(read(path.join(state, "env"))).toBe("export PATH=/usr/bin:/bin\nexport KEEP=value\n");
  });
  it("bounds a stalled auth command and keeps its output private", () => {
    fake("claude", 'if [ "$1" = --version ]; then echo 2.1.328; else echo PRIVATE_EMAIL; sleep 60; fi');
    const start = Date.now(); expectCode(run("claude-status"), "CLAUDE_LOGIN", 10);
    expect(Date.now() - start).toBeLessThan(26000);
  });
  it("parses with pinned Node when installed, ignoring identity fields and misleading nested keys", () => {
    const lock = JSON.parse(read(path.join(root, "install/tools.lock.json")));
    const node = path.join(state, `tools/node-v${lock.node.version}-darwin-arm64/bin/node`);
    fs.mkdirSync(path.dirname(node), { recursive: true }); fs.symlinkSync(process.execPath, node);
    expectCode(run("claude-status", { AUTH_JSON: JSON.stringify({ loggedIn: true, subscriptionType: " MAX ", nested: { loggedIn: false, subscriptionType: "pro" }, email: "PRIVATE_EMAIL", org: "PRIVATE_ORG" }) }), "CLAUDE_READY");
    expectCode(run("claude-status", { AUTH_JSON: '{"loggedIn":true' }), "CLAUDE_LOGIN", 10);
  });
  it("opens a safely quoted fixed login script", () => {
    fake("claude", 'if [ "$1" = --version ]; then echo 2.1.328; else printf "%s\\n" "$@" > "$TEST_ROOT/login.args"; for name in CURL_CA_BUNDLE SSL_CERT_FILE NODE_EXTRA_CA_CERTS npm_config_cafile REQUESTS_CA_BUNDLE PATH; do printf "%s=%s\\n" "$name" "${!name}"; done > "$TEST_ROOT/login.env"; fi');
    const bin = path.join(base, "quote' $(touch injected) claude"); fs.renameSync(path.join(base, "claude"), bin);
    const caNames = ["CURL_CA_BUNDLE", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "npm_config_cafile", "REQUESTS_CA_BUNDLE"];
    const ca = path.join(state, "ca quote' $(touch injected).pem");
    write(path.join(state, "env"), `export PATH=/usr/bin:/bin\n# BEGIN campaign-board ca\n${caNames.map(name => `export ${name}=${quote(ca)}`).join("\n")}\n# END campaign-board ca\n`);
    for (const name of caNames) delete env[name];
    const callerPath = `${base}:/usr/bin:/bin:/usr/sbin:/sbin`;
    expectCode(run("claude-login", { CAMPAIGN_COUNCIL_CLAUDE_BIN: bin, PATH: callerPath }), "CLAUDE_LOGIN_WINDOW", 10);
    const file = path.join(state, "login.command"); expect(fs.statSync(file).mode & 0o777).toBe(0o700);
    expect(read(file)).toBe(`#!/bin/bash\nexport PATH=${quote(callerPath)}\n${caNames.map(name => `export ${name}=${quote(ca)}`).join("\n")}\nexec ${quote(bin)} auth login\n`);
    expect(read(path.join(base, "open.args"))).toBe(`-a\nTerminal\n${file}\n`);
    const r = spawnSync("/bin/bash", [file], { env: asEnv(env), cwd: base, encoding: "utf8" }); expect(r.status, r.stderr).toBe(0);
    expect(read(path.join(base, "login.args"))).toBe("auth\nlogin\n");
    expect(read(path.join(base, "login.env"))).toBe(caNames.map(name => `${name}=${ca}\n`).join("") + `PATH=${callerPath}\n`);
    expect(fs.existsSync(path.join(base, "injected"))).toBe(false);
  });
});

it("has a Hebrew message for every new code and every Mac endpoint", () => {
  const messages = JSON.parse(read(path.join(repo, "install/messages-he.json")));
  const codes = ["PLATFORM_OK", "FILTER_CA_SAVED", "FILTER_BLOCKED", "PLATFORM_TOO_OLD", "PLATFORM_UNSUPPORTED", "MEMORY_LOW", "MEMORY_WARN", "DISK_LOW", "RUN_AS_ROOT", "CLT_PRESENT", "CLT_OK", "CLT_DIALOG", "CLT_INSTALLING", "CLT_LICENSE", "CLAUDE_FOUND", "CLAUDE_CLI_MISSING", "CLAUDE_CLI_OLD", "CLAUDE_READY", "CLAUDE_LOGIN", "CLAUDE_TIER", "CLAUDE_TIER_UNKNOWN", "CLAUDE_LOGIN_WINDOW", "PROTOCOL_ERROR"];
  for (const line of read(path.join(repo, "install/endpoints.txt")).split("\n")) {
    const [host, platform] = line.split(/\s+/); if (["both", "mac"].includes(platform)) codes.push(`site.${host}`);
  }
  for (const code of codes) expect(messages[`install.mac.${code}`]).toMatch(/[\u0590-\u05ff]/);
});

it("keeps Mac step sources ASCII and forbids secret-store access", () => {
  for (const file of ["install/lib/mac-steps.sh", "install/lib/inspection.sh", "install/steps/platform.sh", "install/steps/clt.sh", "install/mac/claude.sh"]) {
    const source = read(path.join(repo, file));
    expect(source).not.toMatch(/[\u0590-\u05ff\u2013\u2014]/);
    expect(source).not.toMatch(/\bsudo\b|find-generic-password|~\/\.claude/);
    // No /bin/bash on a Windows host; the text checks above still run there.
    if (process.platform !== "win32") expect(spawnSync("/bin/bash", ["-n", path.join(repo, file)]).status).toBe(0);
  }
});

it("checks Darwin before foreground initialization and guards the tools source", () => {
  const source = read(path.join(repo, "install/mac/claude.sh"));
  const foreground = source.slice(source.indexOf("cb_claude_foreground()"));
  expect(foreground.indexOf('uname -s')).toBeGreaterThan(0);
  expect(foreground.indexOf('uname -s')).toBeLessThan(foreground.indexOf('cb_mac_init'));
  expect(read(path.join(repo, "install/lib/mac-steps.sh")).split("\n")[1]).toMatch(/source .*tools.sh" \|\| return 2$/);
});

it("never expands proxy variables into external command arguments", () => {
  for (const file of ["install/lib/inspection.sh", "install/mac/launch.sh", "install/mac/worker.sh", "install/steps/deps.sh"]) {
    const source = read(path.join(repo, file));
    expect(source).not.toMatch(/\$(?:\{)?[A-Za-z_]*proxy[A-Za-z_]*/i);
    // Indirect expansion must not add proxy names to an env argument allowlist.
    expect(source).not.toMatch(/for\s+\w+\s+in[^;\n]*\b[A-Za-z_]*proxy\b/i);
    expect(source).not.toMatch(/s_client[^\n]*-proxy/);
    expect(source).not.toMatch(/EnvironmentVariables\.[A-Za-z_]*proxy/i);
  }
});
