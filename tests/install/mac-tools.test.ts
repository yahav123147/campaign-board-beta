import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Next.js types make NODE_ENV required on ProcessEnv; child environments here are deliberately minimal.
const asEnv = (value: Record<string, string | undefined>) => value as NodeJS.ProcessEnv;

// Native subprocesses and repeated venv rebuilds can exceed Vitest's five
// seconds while the full suite is also exercising process supervision.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const source = process.cwd();
const nodeVersion = "24.22.3";
const uvVersion = "0.13.10";
const unicode = "\u05d1\u05d3\u05d9\u05e7\u05d4";
interface ToolLock {
  node: { version: string; assets: Record<string, { url: string; sha256: string; maxBytes: number }> };
  uv: { version: string; assets: Record<string, { url: string; sha256: string; maxBytes: number }> };
}
let base: string, root: string, state: string, env: Record<string, string | undefined>, lock: ToolLock;
const read = (file: string) => fs.readFileSync(file, "utf8");
const hash = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
function write(file: string, content: string, executable = false) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: executable ? 0o755 : 0o600 });
}
function script(file: string, content: string) { write(file, `#!/bin/bash\nset -eu\n${content}\n`, true); }
function run(step: string, extra: Record<string, string | undefined> = {}) {
  return spawnSync("/bin/bash", [path.join(root, "install/steps", `${step}.sh`)], {
    env: asEnv({ ...env, ...extra }), encoding: "utf8", timeout: 15000,
  });
}
function lib(code: string, args: string[] = [], extra: Record<string, string | undefined> = {}) {
  return spawnSync("/bin/bash", ["--norc", "-uc", 'source "$1"; shift\n' + code, "test", path.join(root, "install/lib/tools.sh"), ...args], {
    env: asEnv({ ...env, ...extra }), encoding: "utf8", timeout: 15000,
  });
}
function result(step: string, status: string, code: string, extra: Record<string, string | undefined> = {}) {
  const actual = run(step, extra);
  expect(actual.error).toBeUndefined();
  expect(actual.stderr).toBe("");
  expect(actual.status, actual.stdout).toBe(status === "fail" ? 20 : 0);
  const lines = actual.stdout.trim().split("\n");
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatch(/[\u0590-\u05ff]/);
  expect(lines[1]).toBe(`@@board step=${step} status=${status} code=${code}`);
  return actual;
}
function saveLock() { write(env.CAMPAIGN_BOARD_TOOLS_LOCK!, JSON.stringify(lock)); }
function nodeDir(platform = "darwin-arm64") { return path.join(state, `tools/node-v${nodeVersion}-${platform}`); }
function archive(top: string, files: Record<string, string>) {
  const staging = fs.mkdtempSync(path.join(base, "archive-"));
  for (const [name, content] of Object.entries(files)) script(path.join(staging, top, name), content);
  const file = path.join(base, `${top}.tar.gz`);
  const tar = spawnSync("/usr/bin/tar", ["-czf", file, "-C", staging, top], { encoding: "utf8" });
  expect(tar.status, tar.stderr).toBe(0);
  return file;
}
function setNodeArchive(file: string, platform = "darwin-arm64") {
  fs.copyFileSync(file, path.join(base, `node-${platform}.tgz`));
  lock.node.assets[platform].sha256 = hash(file);
  saveLock();
}
function setupNode(platform = "darwin-arm64") {
  script(path.join(nodeDir(platform), "bin/node"), `echo v${nodeVersion}`);
  script(path.join(nodeDir(platform), "bin/npm"), `TEST_ROOT=${"\'" + base.replaceAll("\'", "\'\\\'\'") + "\'"}\n[ ! -e "$TEST_ROOT/npm-fail" ]\nprintf '%s\\n' "$@" > "$TEST_ROOT/npm.args"
printf '%s\\n' "$PATH" "$NPM_CONFIG_UPDATE_NOTIFIER" "\${npm_config_cafile-}" > "$TEST_ROOT/npm.env"
env > "$TEST_ROOT/npm.full-env"
echo private-npm-output
[ "\${NPM_FAIL-}" != 1 ]
mkdir -p node_modules/.bin
touch node_modules/.package-lock.json
printf '#!/bin/bash\\nexit 0\\n' > node_modules/.bin/next
cp node_modules/.bin/next node_modules/.bin/playwright
chmod 755 node_modules/.bin/next node_modules/.bin/playwright`);
}
const browserExecutables = [
  "chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  "ffmpeg-1011/ffmpeg-mac",
  "chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell",
];
function setupPlaywright(arch = "arm64") {
  script(path.join(root, "node_modules/.bin/playwright"), `printf '%s\\n' "$@" >> "$TEST_ROOT/playwright.args"
env > "$TEST_ROOT/playwright.env"
[ "\${BROWSER_FAIL-}" != 1 ]
if [ "$*" = 'install --dry-run chromium' ]; then
  for name in chromium-1234 ffmpeg-1011 chromium_headless_shell-1234; do
    printf '  Install location:    %s/cache/%s\\n' "$TEST_ROOT" "$name"
  done
else
  echo private-browser-output
  if [ -f "$TEST_ROOT/cache/.installed" ] && [ "$*" != 'install --force chromium' ]; then exit 0; fi
  [ "\${BROWSER_EMPTY-}" != 1 ] || exit 0
${browserExecutables.map(name => name.replaceAll("arm64", arch)).map(name => `  mkdir -p "$TEST_ROOT/cache/${path.dirname(name)}"\n  printf '#!/bin/bash\\nexit 0\\n' > "$TEST_ROOT/cache/${name}"\n  chmod 755 "$TEST_ROOT/cache/${name}"`).join("\n")}
  touch "$TEST_ROOT/cache/.installed"
fi`);
}

// These are native Mac scripts; the Windows lane supplies its own runner later.
describe.skipIf(process.platform !== "darwin")("Mac tool steps", () => {
  it('records browser provenance before installing and preserves it on retry',()=>{
    setupNode(); setupPlaywright();
    const cli=path.join(root,'node_modules/.bin/playwright');
    write(cli,read(cli).replaceAll('$TEST_ROOT/cache','$CAMPAIGN_BOARD_STATE_DIR/Library/Caches/ms-playwright').replace('%s/cache/%s','%s/Library/Caches/ms-playwright/%s').replace('"$TEST_ROOT" "$name"','"$CAMPAIGN_BOARD_STATE_DIR" "$name"'),true);
    const cache=path.join(state,'Library/Caches/ms-playwright');
    write(path.join(cache,browserExecutables[1]),'existing',true);
    result('browser','ok','BROWSER_OK');
    const records=JSON.parse(read(path.join(state,'browser-cache.json')));
    expect(records).toEqual([
      {name:'chromium-1234',preexisting:false},
      {name:'chromium_headless_shell-1234',preexisting:false},
      {name:'ffmpeg-1011',preexisting:true},
    ]);
    result('browser','skip','BROWSER_PRESENT');
    expect(JSON.parse(read(path.join(state,'browser-cache.json')))).toEqual(records);
  });
  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `mac-tools ${unicode} `)));
    root = path.join(base, `board ${unicode}`);
    state = path.join(base, `state ${unicode}`);
    fs.mkdirSync(root);
    fs.cpSync(path.join(source, "install"), path.join(root, "install"), { recursive: true });
    for (const name of ["requirements-image-core.lock.txt", "package-lock.json"]) fs.copyFileSync(path.join(source, name), path.join(root, name));
    lock = JSON.parse(read(path.join(root, "install/tools.lock.json")));
    env = { ...process.env, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", CAMPAIGN_BOARD_TEST: "1",
      CAMPAIGN_BOARD_STATE_DIR: state, CAMPAIGN_BOARD_VENV: path.join(base, "venv"),
      CAMPAIGN_BOARD_TOOLS_LOCK: path.join(base, "test-lock.json"), CAMPAIGN_BOARD_SYSCTL: path.join(base, "sysctl"),
      CAMPAIGN_BOARD_CURL: path.join(base, "curl"), TEST_ROOT: base,
      CURL_CA_BUNDLE: "", SSL_CERT_FILE: "", CURL_SSL_BACKEND: "", npm_config_cafile: "" };
    script(env.CAMPAIGN_BOARD_SYSCTL!, 'echo "${TEST_ARM64:-1}"');
    script(env.CAMPAIGN_BOARD_CURL!, `printf '%s\\n' "$@" >> "$TEST_ROOT/curl.args"
printf '%s\\n' "\${CURL_CA_BUNDLE-}" "\${CURL_SSL_BACKEND-}" >> "$TEST_ROOT/curl.env"
[ "\${CURL_FAIL-}" != 1 ] || exit 22
out=''; url=''
while [ "$#" -gt 0 ]; do
  case "$1" in -o|--output) out=$2; shift ;; https://*) url=$1 ;; esac
  shift
done
case "$url" in
  *node-v*-darwin-arm64.tar.gz) file="$TEST_ROOT/node-darwin-arm64.tgz" ;;
  *node-v*-darwin-x64.tar.gz) file="$TEST_ROOT/node-darwin-x64.tgz" ;;
  *uv-*.tar.gz) file="$TEST_ROOT/uv.tgz" ;;
  */install.sh) file="$TEST_ROOT/installer.sh" ;;
  *) exit 22 ;;
esac
cp "$file" "$out"`);
    for (const platform of ["darwin-arm64", "darwin-x64"]) setNodeArchive(archive(`node-v${nodeVersion}-${platform}`, { "bin/node": `echo v${nodeVersion}`, "bin/npm": "exit 0" }), platform);
    const uv = archive("uv-aarch64-apple-darwin", { uv: `if [ "$1" = --version ]; then echo 'uv ${uvVersion}'; exit; fi
printf '%s\\n' "$@" >> "$TEST_ROOT/uv.args"
printf '%s\\n' "$UV_NO_CONFIG" "$UV_PYTHON_INSTALL_DIR" "$UV_CACHE_DIR" "$UV_MANAGED_PYTHON" "$UV_NATIVE_TLS" "$UV_PYTHON_DOWNLOADS" "\${SSL_CERT_FILE-}" "\${UV_PYTHON_INSTALL_MIRROR-}" "\${UV_PYTHON_INSTALL_BIN-}" >> "$TEST_ROOT/uv.env"
env > "$TEST_ROOT/uv.full-env"
echo private-uv-output
[ "\${TEST_UV_FAIL-}" != 1 ]
if [ "$1" = venv ]; then
  for last; do :; done
  mkdir -p "$last/bin"
  printf '#!/bin/bash\\n[ "\$*" = "-c import PIL, numpy, scipy, bidi, certifi" ] || exit 1\\n[ "\$\{PROBE_FAIL-\}" != 1 ]\\n' > "$last/bin/python"
  chmod 755 "$last/bin/python"
  ln -sf python "$last/bin/python3"
fi` });
    fs.copyFileSync(uv, path.join(base, "uv.tgz"));
    lock.uv.assets["aarch64-apple-darwin"].sha256 = hash(uv);
    saveLock();
    script(path.join(base, "installer.sh"), `echo private-account-output
printf '%s\\n' "$BASH" "$0" > "$TEST_ROOT/installer.args"
[ "\${INSTALL_FAIL-}" != 1 ]
mkdir -p "$HOME/.local/bin"
printf '#!/bin/bash\\necho 2.99.0\\n' > "$HOME/.local/bin/claude"
chmod 755 "$HOME/.local/bin/claude"`);
  });
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  it("installs the real chip's node, then skips, with private logs", () => {
    result("node", "ok", "NODE_OK");
    expect(fs.existsSync(path.join(nodeDir(), "bin/node"))).toBe(true);
    result("node", "skip", "NODE_PRESENT");
    expect(read(path.join(base, "curl.args"))).toContain("--proto\n=https\n");
    expect(read(path.join(base, "curl.args"))).not.toMatch(/(?:^|\n)(-k|--insecure)(?:\n|$)/);
    expect(read(path.join(base, "curl.env"))).toContain("secure-transport");
    expect(fs.statSync(path.join(state, "logs/node.log")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(state, "tools/.downloads")).mode & 0o777).toBe(0o700);
  });
  it("selects x64 when sysctl says zero", () => {
    result("node", "ok", "NODE_OK", { TEST_ARM64: "0" });
    expect(fs.existsSync(path.join(nodeDir("darwin-x64"), "bin/node"))).toBe(true);
  });
  it("preserves the exported CA bundle", () => {
    result("node", "ok", "NODE_OK", { CURL_CA_BUNDLE: path.join(base, "ca.pem") });
    expect(read(path.join(base, "curl.env"))).toBe(`${base}/ca.pem\n\n`);
  });
  it.each(["allowed", "blocked", "http"])("checks %s redirect targets before following", kind => {
    const fake = env.CAMPAIGN_BOARD_CURL!;
    fs.renameSync(fake, fake + ".original");
    const destination = kind === "allowed" ? "https://nodejs.org/final/node-v24.22.3-darwin-arm64.tar.gz"
      : kind === "blocked" ? "https://evil.example/tool" : "http://nodejs.org/tool";
    script(fake, `if [ ! -f "$TEST_ROOT/redirected" ]; then
touch "$TEST_ROOT/redirected"
while [ "$#" -gt 0 ]; do
  if [ "$1" = --dump-header ]; then printf 'HTTP/2 302\\r\\nLocation: ${destination}\\r\\n\\r\\n' > "$2"; break; fi
  shift
done
exit 47
fi
exec "$TEST_ROOT/curl.original" "$@"`);
    result("node", kind === "allowed" ? "ok" : "fail", kind === "allowed" ? "NODE_OK" : "DOWNLOAD_FAILED");
    expect(fs.existsSync(path.join(base, "curl.args"))).toBe(kind === "allowed");
    expect(fs.readdirSync(path.join(state, "tools/.downloads"))).toEqual([]);
  });
  it.each(["hash", "network"])("cleans failed %s downloads", failure => {
    if (failure === "hash") { lock.node.assets["darwin-arm64"].sha256 = "0".repeat(64); saveLock(); }
    result("node", "fail", failure === "hash" ? "DOWNLOAD_HASH" : "DOWNLOAD_FAILED", { CURL_FAIL: failure === "network" ? "1" : "" });
    expect(fs.existsSync(nodeDir())).toBe(false);
    expect(fs.readdirSync(path.join(state, "tools/.downloads"))).toEqual([]);
  });
  it.each(["https://evil.example/a", "http://nodejs.org/a", "https://nodejs.org@evil.example/a", "https://nodejs.org:444/a"])("refuses URL %s before curl", url => {
    lock.node.assets["darwin-arm64"].url = url; saveLock();
    result("node", "fail", "DOWNLOAD_FAILED");
    expect(fs.existsSync(path.join(base, "curl.args"))).toBe(false);
  });
  it.each(["../escape", "/tmp/escape", "outside-link", "hard-link", "link-parent", "link-walk", "case-walk", "case-repeat", "case-collision", "case-ancestor", "case-prefix"])("refuses unsafe archive %s", kind => {
    // Construct ustar records directly so tar cannot sanitize the malicious names.
    const top = `node-v${nodeVersion}-darwin-arm64`;
    const entries = kind === "outside-link" ? [[`${top}/evil`, "2", "../../escape"]]
      : kind === "hard-link" ? [[`${top}/evil`, "1", "/tmp/escape"]]
      : kind === "link-parent" ? [[`${top}/dir`, "2", "lib"], [`${top}/dir/child`, "0", ""]]
      : kind === "link-walk" ? [[`${top}/bin/a`, "2", ".."], [`${top}/bin/evil`, "2", "a/../../escape"]]
      : kind === "case-walk" ? [[`${top}/bin/a`, "2", ".."], [`${top}/bin/evil`, "2", "A/../../escape"]]
      : kind === "case-repeat" ? [[`${top}/C`, "2", "."], [`${top}/evil`, "2", "c/c/c/c/../../../../etc"]]
      : kind === "case-collision" ? [[`${top}/A`, "0", ""], [`${top}/a`, "0", ""]]
      : kind === "case-ancestor" ? [[`${top}/A`, "2", "lib"], [`${top}/a/child`, "0", ""]]
      : kind === "case-prefix" ? [[`${top}/A/one`, "0", ""], [`${top}/a/two`, "0", ""]]
      : [[kind, "0", ""]];
    const blocks = entries.map(([name, type, link]) => {
      const b = Buffer.alloc(512); b.write(name); b.write("0000755\0", 100); b.write("0000000\0", 108); b.write("0000000\0", 116);
      b.write("00000000000\0", 124); b.write("00000000000\0", 136); b.fill(32, 148, 156); b.write(type, 156); b.write(link, 157); b.write("ustar\0", 257); b.write("00", 263);
      b.write([...b].reduce((a, v) => a + v, 0).toString(8).padStart(6, "0") + "\0 ", 148); return b;
    });
    const file = path.join(base, "unsafe.tar"); fs.writeFileSync(file, Buffer.concat([...blocks, Buffer.alloc(1024)]));
    const gz = spawnSync("/usr/bin/gzip", ["-c", file]); fs.writeFileSync(file + ".gz", gz.stdout);
    setNodeArchive(file + ".gz");
    result("node", "fail", "DOWNLOAD_FAILED");
    expect(fs.existsSync(nodeDir())).toBe(false);
    expect(fs.readdirSync(path.join(state, "tools")).filter(v => v !== ".downloads")).toEqual([]);
  });
  it("accepts a contained npm-style symlink", () => {
    const top = `node-v${nodeVersion}-darwin-arm64`;
    const staging = path.join(base, "linked", top);
    script(path.join(staging, "bin/node"), `echo v${nodeVersion}`);
    script(path.join(staging, "lib/npm/cli.js"), "exit 0");
    fs.symlinkSync("../lib/npm/cli.js", path.join(staging, "bin/npm"));
    const tar = path.join(base, "linked.tgz");
    expect(spawnSync("/usr/bin/tar", ["-czf", tar, "-C", path.dirname(staging), top]).status).toBe(0);
    setNodeArchive(tar); result("node", "ok", "NODE_OK");
  });
  it("validates lock types and ignores test overrides outside test mode", () => {
    lock.node.version = "24.0;bad"; saveLock();
    expect(lib('cb_tools_lock node.version').status).toBe(2);
    expect(lib('cb_tools_lock node.version', [], { CAMPAIGN_BOARD_TEST: "" }).stdout.trim()).toBe(nodeVersion);
    const platform = lib('cb_tools_platform', [], { CAMPAIGN_BOARD_TEST: "", CAMPAIGN_BOARD_SYSCTL: "/missing" });
    // Some sandboxes forbid the real hardware query. In either case the fake
    // path must be ignored and the result must match the system sysctl.
    expect(platform.status).toBe(0);
    expect(platform.stderr).not.toContain("/missing");
    expect(lib('cb_tools_curl; printf "%s" "$cb_curl"', [], { CAMPAIGN_BOARD_TEST: "" }).stdout).toBe("/usr/bin/curl");
  });
  it("rejects relative test hooks", () => {
    expect(lib('cb_tools_lock node.version', [], { CAMPAIGN_BOARD_TOOLS_LOCK: "relative" }).status).toBe(2);
    expect(lib('cb_tools_platform', [], { CAMPAIGN_BOARD_SYSCTL: "relative" }).status).toBe(2);
    expect(lib('cb_tools_curl', [], { CAMPAIGN_BOARD_CURL: "relative" }).status).toBe(2);
  });
  it("returns validation errors without unbound variables under set -u", () => {
    for (const fn of ["cb_tools_path", "cb_tools_lock", "cb_fetch_verified", "cb_install_tarball"]) {
      const actual = lib(fn);
      expect(actual.status).toBe(2);
      expect(actual.stderr).toBe("");
    }
  });
  it("reports an unsupported operating system", () => {
    const file = path.join(root, "install/lib/tools.sh");
    write(file, read(file).replace('/usr/bin/uname -s', '/usr/bin/printf Linux'));
    result("node", "fail", "PLATFORM_UNSUPPORTED");
    expect(fs.existsSync(path.join(base, "curl.args"))).toBe(false);
  });
  it("rejects malformed lock digests and unknown keys", () => {
    lock.node.assets["darwin-arm64"].sha256 = "a".repeat(63); saveLock();
    expect(lib('cb_tools_lock node.assets.darwin-arm64.sha256').status).toBe(2);
    expect(lib('cb_tools_lock schema').status).toBe(2);
    result("node", "fail", "DOWNLOAD_FAILED");
  });
  it("installs Python with exact managed environment and hashed wheels, then skips", () => {
    result("python", "ok", "PYTHON_OK", { SSL_CERT_FILE: "/test/ca.pem" });
    expect(read(path.join(base, "uv.args"))).toBe(`python\ninstall\n--no-bin\n3.12.16\nvenv\n--clear\n--python\n3.12.16\n${env.CAMPAIGN_BOARD_VENV}\npip\ninstall\n--python\n${env.CAMPAIGN_BOARD_VENV}/bin/python\n--require-hashes\n--only-binary\n:all:\n-r\n${root}/requirements-image-core.lock.txt\n`);
    expect(read(path.join(base, "curl.args"))).toContain("--max-filesize\n60000000\n");
    expect(read(path.join(base, "uv.env"))).toBe(`1\n${state}/tools/python\n${state}/cache/uv\n1\n1\nautomatic\n/test/ca.pem\nhttps://github.com/astral-sh/python-build-standalone/releases/download\n0\n`.repeat(3));
    const args = read(path.join(base, "uv.args"));
    result("python", "skip", "PYTHON_PRESENT");
    expect(read(path.join(base, "uv.args"))).toBe(args);
    expect(read(path.join(state, "logs/python.log"))).toContain("private-uv-output");
  });
  it("rebuilds Python on marker mismatch or failed import", () => {
    result("python", "ok", "PYTHON_OK");
    write(path.join(env.CAMPAIGN_BOARD_VENV!, ".campaign-board-lock.sha256"), "old");
    result("python", "ok", "PYTHON_OK");
    expect(read(path.join(base, "uv.args")).match(/--clear/g)).toHaveLength(2);
    result("python", "fail", "PYTHON_FAILED", { PROBE_FAIL: "1" });
    expect(fs.existsSync(path.join(env.CAMPAIGN_BOARD_VENV!, ".campaign-board-lock.sha256"))).toBe(false);
  });
  it("reports uv command failures", () => result("python", "fail", "PYTHON_FAILED", { TEST_UV_FAIL: "1" }));
  it("accepts uv build metadata and reuses the pinned uv installation", () => {
    result("python", "ok", "PYTHON_OK");
    const uv = path.join(state, `tools/uv-${uvVersion}/uv`);
    write(uv, read(uv).replace(`uv ${uvVersion}'`, `uv ${uvVersion} (build metadata)'`), true);
    fs.appendFileSync(path.join(root, "requirements-image-core.lock.txt"), "\n# changed\n");
    result("python", "ok", "PYTHON_OK", { CURL_FAIL: "1" });
    expect(read(path.join(base, "uv.args")).match(/--clear/g)).toHaveLength(2);
  });
  it("skips a current Claude without downloading", () => {
    script(path.join(base, "bin/claude"), "echo '2.10.0 (Claude Code)'");
    result("claude-install", "skip", "CLAUDE_PRESENT", { PATH: `${base}/bin:${env.PATH}` });
    expect(fs.existsSync(path.join(base, "curl.args"))).toBe(false);
  });
  it.each(["missing", "old"])("installs %s Claude through a saved bash file", kind => {
    if (kind === "old") script(path.join(base, "bin/claude"), "echo 2.0.9");
    result("claude-install", "ok", "CLAUDE_INSTALLED", { PATH: `${base}/bin:${env.PATH}` });
    const args = read(path.join(base, "installer.args")).trim().split("\n");
    expect(args[0]).toBe("/bin/bash");
    expect(args[1]).toMatch(/\.downloads\//);
    expect(read(path.join(state, "logs/claude-install.log"))).toContain("private-account-output");
    expect(fs.existsSync(path.join(state, ".local/bin/claude"))).toBe(true);
    expect(fs.existsSync(args[1])).toBe(false);
    result("claude-install", "skip", "CLAUDE_PRESENT");
  });
  it("reports Claude installer failure privately", () => result("claude-install", "fail", "CLAUDE_INSTALL_FAILED", { INSTALL_FAIL: "1" }));
  it("refuses root before downloading", () => {
    // EUID is readonly in Bash; replace only this check in the isolated test copy.
    const file = path.join(root, "install/steps/claude-install.sh");
    expect(read(file)).toContain('${EUID}');
    write(file, read(file).replace(/\$\{EUID\}/g, "0"));
    result("claude-install", "fail", "CLAUDE_INSTALL_FAILED");
    expect(fs.existsSync(path.join(base, "curl.args"))).toBe(false);
  });
  it("installs deps with the pinned node, flags and CA setting, then skips", () => {
    setupNode(); result("deps", "ok", "DEPS_OK", { npm_config_cafile: "/test/ca.pem" });
    expect(read(path.join(base, "npm.args"))).toBe("ci\n--ignore-scripts\n--no-audit\n--no-fund\n--userconfig=/dev/null\n--strict-ssl=true\n");
    expect(read(path.join(base, "npm.env"))).toBe(`${nodeDir()}/bin:${env.PATH}\nfalse\n/test/ca.pem\n`);
    result("deps", "skip", "DEPS_PRESENT");
    fs.appendFileSync(path.join(root, "package-lock.json"), "\n");
    result("deps", "ok", "DEPS_OK");
    expect(read(path.join(state, "logs/deps.log"))).toContain("private-npm-output");
  });
  it("does not forward caller proxy credentials through the npm environment allowlist", () => {
    setupNode();
    const proxies = Object.fromEntries(["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "all_proxy", "no_proxy"].map(key => [key, "proxy-credential"]));
    result("deps", "ok", "DEPS_OK", proxies);
    expect(read(path.join(base, "npm.full-env"))).not.toContain("proxy-credential");
  });
  it("does not retain a deps success marker after failure", () => {
    setupNode(); result("deps", "ok", "DEPS_OK");
    fs.appendFileSync(path.join(root, "package-lock.json"), "\n");
    write(path.join(base, "npm-fail"), ""); result("deps", "fail", "DEPS_FAILED");
    expect(fs.existsSync(path.join(root, "node_modules/.campaign-board-lock.sha256"))).toBe(false);
  });
  it("reports missing node and missing browser dependencies", () => {
    result("deps", "fail", "NODE_MISSING");
    result("browser", "fail", "NODE_MISSING");
    setupNode(); result("browser", "fail", "DEPS_MISSING");
  });
  it("uses the installed Playwright and a version marker", () => {
    setupNode(); setupPlaywright(); result("browser", "ok", "BROWSER_OK");
    expect(read(path.join(base, "playwright.args"))).toContain("install\nchromium\n");
    expect(read(path.join(base, "playwright.args"))).toContain("install\n--dry-run\nchromium\n");
    result("browser", "skip", "BROWSER_PRESENT");
    const pkg = JSON.parse(read(path.join(root, "package-lock.json")));
    pkg.packages["node_modules/playwright"].version = "99.0.0";
    write(path.join(root, "package-lock.json"), JSON.stringify(pkg));
    result("browser", "fail", "BROWSER_FAILED", { BROWSER_FAIL: "1" });
    result("browser", "ok", "BROWSER_OK");
  });
  it.each(["x86_64", "arm64"])("falls back to hw.machine after a failing optional sysctl: %s", chip => {
    script(env.CAMPAIGN_BOARD_SYSCTL!, `if [ "$2" = hw.optional.arm64 ]; then exit 1; fi\necho ${chip}`);
    const file = path.join(root, "install/lib/tools.sh");
    write(file, read(file).replace("/usr/bin/uname -m", `/usr/bin/printf ${chip}`));
    result("node", "ok", "NODE_OK");
    expect(fs.existsSync(nodeDir(chip === "arm64" ? "darwin-arm64" : "darwin-x64"))).toBe(true);
  });
  it("falls back to uname when both sysctl keys are unavailable", () => {
    script(env.CAMPAIGN_BOARD_SYSCTL!, "exit 1");
    const chip = spawnSync("/usr/bin/uname", ["-m"], { encoding: "utf8" }).stdout.trim();
    result("node", "ok", "NODE_OK");
    expect(fs.existsSync(nodeDir(chip === "arm64" ? "darwin-arm64" : "darwin-x64"))).toBe(true);
  });
  it("uses an arm64 uname result when the optional key is missing", () => {
    script(env.CAMPAIGN_BOARD_SYSCTL!, 'if [ "$2" = hw.optional.arm64 ]; then exit 1; fi\necho x86_64');
    const file = path.join(root, "install/lib/tools.sh");
    write(file, read(file).replace("/usr/bin/uname -m", "/usr/bin/printf arm64"));
    result("node", "ok", "NODE_OK");
    expect(fs.existsSync(nodeDir())).toBe(true);
  });
  it("checks Intel Playwright executable locations", () => {
    setupNode("darwin-x64"); setupPlaywright("x64");
    result("browser", "ok", "BROWSER_OK", { TEST_ARM64: "0" });
    result("browser", "skip", "BROWSER_PRESENT", { TEST_ARM64: "0" });
  });
  it("lets the Rosetta hardware flag win over hw.machine", () => {
    script(env.CAMPAIGN_BOARD_SYSCTL!, 'if [ "$2" = hw.optional.arm64 ]; then echo 1; else echo x86_64; fi');
    result("node", "ok", "NODE_OK");
    expect(fs.existsSync(nodeDir())).toBe(true);
  });
  it("repairs node when npm is missing and reports missing npm to deps", () => {
    setupNode(); fs.rmSync(path.join(nodeDir(), "bin/npm"));
    result("deps", "fail", "NODE_MISSING");
    result("node", "ok", "NODE_OK");
    expect(fs.existsSync(path.join(nodeDir(), "bin/npm"))).toBe(true);
  });
  it.each([".package-lock.json", ".bin/next", ".bin/playwright"])("repairs deps when %s disappears with the marker intact", file => {
    setupNode(); result("deps", "ok", "DEPS_OK");
    fs.rmSync(path.join(root, "node_modules", file));
    result("deps", "ok", "DEPS_OK");
    result("deps", "skip", "DEPS_PRESENT");
  });
  it.each(browserExecutables)("repairs missing browser executable %s", file => {
    setupNode(); setupPlaywright(); result("browser", "ok", "BROWSER_OK");
    fs.rmSync(path.join(base, "cache", file));
    write(path.join(base, "playwright.args"), "");
    result("browser", "ok", "BROWSER_OK");
    expect(read(path.join(base, "playwright.args"))).toBe("install\n--dry-run\nchromium\ninstall\nchromium\ninstall\n--dry-run\nchromium\ninstall\n--force\nchromium\ninstall\n--dry-run\nchromium\n");
    result("browser", "skip", "BROWSER_PRESENT");
  });
  it("repairs deletion of the entire browser cache with the marker intact", () => {
    setupNode(); setupPlaywright(); result("browser", "ok", "BROWSER_OK");
    fs.rmSync(path.join(base, "cache"), { recursive: true });
    result("browser", "ok", "BROWSER_OK");
  });
  it("does not mark an empty browser install successful", () => {
    setupNode(); setupPlaywright(); result("browser", "fail", "BROWSER_FAILED", { BROWSER_EMPTY: "1" });
    expect(fs.existsSync(path.join(root, "node_modules/.campaign-board-browser.sha256"))).toBe(false);
  });
  it("clears inherited Playwright hosts, cache and skip settings", () => {
    const overrides = { npm_package_config_playwright_future_setting: "untrusted", ...Object.fromEntries(["DOWNLOAD_HOST", "CHROMIUM_DOWNLOAD_HOST", "FIREFOX_DOWNLOAD_HOST", "WEBKIT_DOWNLOAD_HOST", "BROWSERS_PATH", "SKIP_BROWSER_DOWNLOAD", "HOST_PLATFORM_OVERRIDE"].map(key => [`PLAYWRIGHT_${key}`, "http://outside.example"])) };
    setupNode(); setupPlaywright(); result("browser", "ok", "BROWSER_OK", overrides);
    for (const key of Object.keys(overrides)) expect(read(path.join(base, "playwright.env"))).not.toContain(`${key}=`);
  });
  it("clears inherited Python source settings while preserving our CA", () => {
    const keys = ["UV_CONFIG_FILE", "UV_OFFLINE", "UV_UNEXPECTED_SETTING", "UV_INSECURE_HOST", "UV_INDEX_URL", "UV_DEFAULT_INDEX", "UV_EXTRA_INDEX_URL", "UV_INDEX", "UV_FIND_LINKS", "UV_PYTHON_DOWNLOADS_JSON_URL", "UV_ASTRAL_MIRROR_URL", "UV_PYTHON_INSTALL_DIR", "UV_CACHE_DIR", "PIP_INDEX_URL", "PIP_TRUSTED_HOST", "PIP_CONFIG_FILE", "npm_config_registry", "NPM_CONFIG_REGISTRY"];
    result("python", "ok", "PYTHON_OK", { ...Object.fromEntries(keys.map(key => [key, "untrusted-source"])), SSL_CERT_FILE: "/test/ca.pem" });
    expect(read(path.join(base, "uv.full-env"))).toContain("SSL_CERT_FILE=/test/ca.pem");
    expect(read(path.join(base, "uv.full-env"))).not.toContain("untrusted-source");
    expect(fs.existsSync(path.join(state, ".local/bin/python3.12"))).toBe(false);
  });
  it("clears npm registry overrides and retains the configured cafile", () => {
    setupNode(); result("deps", "ok", "DEPS_OK", { npm_config_registry: "untrusted-source", NPM_CONFIG_REGISTRY: "untrusted-source", "npm_config_strict-ssl": "false", NpM_CoNfIg_ReGiStRy: "untrusted-source", NPM_CONFIG_CAFILE: "/test/ca.pem", npm_config_cafile: "/test/ca.pem" });
    expect(read(path.join(base, "npm.full-env"))).not.toContain("untrusted-source");
    expect(read(path.join(base, "npm.full-env"))).toContain("npm_config_cafile=/test/ca.pem");
    expect(read(path.join(base, "npm.full-env"))).not.toContain("npm_config_strict-ssl=false");
  });
  it("passes stall and lock size limits to curl and rejects excess bytes", () => {
    result("node", "ok", "NODE_OK");
    const args = read(path.join(base, "curl.args"));
    expect(args).toContain("--speed-limit\n1024\n--speed-time\n60\n");
    expect(args).toContain("--max-filesize\n120000000\n");
    fs.rmSync(nodeDir(), { recursive: true });
    lock.node.assets["darwin-arm64"].maxBytes = 10; saveLock();
    result("node", "fail", "DOWNLOAD_FAILED");
    expect(fs.readdirSync(path.join(state, "tools/.downloads"))).toEqual([]);
  });
  it.each(["oversized", "no-shebang"])("refuses a Claude installer that is %s before execution", kind => {
    write(path.join(base, "installer.sh"), kind === "oversized" ? "#!/bin/bash\n" + "#".repeat(1_000_000) : "touch \"$TEST_ROOT/ran-invalid\"\n");
    result("claude-install", "fail", "CLAUDE_INSTALL_FAILED");
    expect(fs.existsSync(path.join(base, "installer.args"))).toBe(false);
    expect(fs.existsSync(path.join(base, "ran-invalid"))).toBe(false);
  });
  it("records the Claude installer digest privately and enforces its size limit", () => {
    const digest = hash(path.join(base, "installer.sh"));
    const actual = result("claude-install", "ok", "CLAUDE_INSTALLED");
    expect(read(path.join(state, "logs/claude-install.log"))).toContain(digest);
    expect(actual.stdout).not.toContain(digest);
    expect(read(path.join(base, "curl.args"))).toContain("--max-filesize\n1000000\n");
  });
  it("rejects a failed Claude codesign outside the fake-installer exception", () => {
    // Keep all paths isolated, but disable the signature bypass in this copy.
    const file = path.join(root, "install/steps/claude-install.sh");
    write(file, read(file).replace('[ "${CAMPAIGN_BOARD_TEST-}" = 1 ]', '[ "0" = 1 ]'));
    result("claude-install", "fail", "CLAUDE_INSTALL_FAILED");
    result("claude-install", "fail", "CLAUDE_INSTALL_FAILED");
  });
  it.each(["missing", "wrong"])("reuses a complete browser cache with a %s marker", kind => {
    setupNode(); setupPlaywright(); result("browser", "ok", "BROWSER_OK");
    const marker = path.join(root, "node_modules/.campaign-board-browser.sha256");
    if (kind === "missing") fs.rmSync(marker); else write(marker, "old");
    write(path.join(base, "playwright.args"), "");
    result("browser", "ok", "BROWSER_OK");
    expect(read(path.join(base, "playwright.args"))).toBe("install\n--dry-run\nchromium\n");
    result("browser", "skip", "BROWSER_PRESENT");
  });
  it("clears TLS bypass while retaining CA and proxy settings", () => {
    const preserved = { NODE_EXTRA_CA_CERTS: "/test/node.pem", SSL_CERT_FILE: "/test/ca.pem", HTTPS_PROXY: "http://proxy.example", HTTP_PROXY: "http://proxy.example", NO_PROXY: "localhost" };
    const actual = lib('cb_tools_clean_env; env', [], { ...preserved, NODE_TLS_REJECT_UNAUTHORIZED: "0" });
    expect(actual.status).toBe(0);
    expect(actual.stdout).not.toContain("NODE_TLS_REJECT_UNAUTHORIZED=");
    for (const [key, value] of Object.entries(preserved)) expect(actual.stdout).toContain(`${key}=${value}`);
  });
  it("clears package aliases before the pinned Playwright dry run", () => {
    setupNode();
    const file = path.join(root, "install/steps/browser.sh");
    write(file, read(file).replace('cb_tools_run browser cb_browser_main BROWSER_FAILED', 'cb_tools_node_ready() { return 1; }\ncb_browser_main\nexec "$REAL_NODE" "$REAL_PLAYWRIGHT" install --dry-run chromium'));
    const actual = run("browser", {
      REAL_NODE: process.execPath, REAL_PLAYWRIGHT: path.join(source, "node_modules/playwright/cli.js"),
      npm_package_config_playwright_download_host: "http://outside.example",
      npm_package_config_playwright_browsers_path: "/tmp/untrusted-cache",
      npm_package_config_playwright_future_override: "untrusted",
    });
    expect(actual.status, actual.stderr).toBe(0);
    expect(actual.stdout).toContain("Install location:");
    expect(actual.stdout).not.toMatch(/outside\.example|untrusted-cache/);
  });
  it.each(["/bin/bash-evil", "/bin/shadow", "/usr/bin/env bash-evil"])("rejects an installer interpreter suffix: %s", interpreter => {
    write(path.join(base, "installer.sh"), read(path.join(base, "installer.sh")).replace("#!/bin/bash", `#!${interpreter}`));
    result("claude-install", "fail", "CLAUDE_INSTALL_FAILED");
    expect(fs.existsSync(path.join(base, "installer.args"))).toBe(false);
  });
  it("uses the lock's installer size cap above the original default", () => {
    const file = env.CAMPAIGN_BOARD_TOOLS_LOCK!;
    const custom = JSON.parse(read(file)); custom.claude.maxBytes = 2_000_000;
    write(file, JSON.stringify(custom));
    fs.appendFileSync(path.join(base, "installer.sh"), "\n#" + "x".repeat(1_000_000) + "\n");
    result("claude-install", "ok", "CLAUDE_INSTALLED");
  });
  it("passes over an unsigned PATH candidate for a signed local candidate", () => {
    const file = path.join(root, "install/steps/claude-install.sh");
    const verifier = path.join(base, "codesign");
    script(verifier, '[[ "$3" == *Q6L2SF6YDW* ]] && [ "$4" = "$CAMPAIGN_BOARD_STATE_DIR/.local/bin/claude" ]');
    write(file, read(file).replace('[ "${CAMPAIGN_BOARD_TEST-}" = 1 ]', '[ "0" = 1 ]').replace('/usr/bin/codesign', '"' + verifier + '"'));
    script(path.join(base, "bin/claude"), "echo 2.99.0");
    script(path.join(state, ".local/bin/claude"), "echo 2.99.0");
    result("claude-install", "skip", "CLAUDE_PRESENT", { PATH: `${base}/bin:${env.PATH}` });
    expect(fs.existsSync(path.join(base, "curl.args"))).toBe(false);
  });
  it("ignores inherited CDPATH when resolving the board directory", () => {
    result("node", "ok", "NODE_OK", { CDPATH: base });
  });

});

it("keeps new installer scripts constrained and ASCII", () => {
  for (const name of ["lib/tools.sh", ...["node", "python", "claude-install", "deps", "browser"].map(v => `steps/${v}.sh`)]) {
    const code = read(path.join(source, "install", name));
    expect(code).toMatch(/^[\x00-\x7f]*$/);
    expect(code).not.toMatch(/\b(?:sudo|brew|npx|jq|setsid|nohup|disown)\b|npm install -g|--insecure|\bcurl[^\n]*\|[^\n]*bash/);
    expect(code).not.toMatch(/https:\/\/[a-zA-Z0-9]/);
    for (const line of code.split("\n").filter(line => /curl/.test(line))) expect(line).not.toMatch(/(?:^|\s)-[a-zA-Z]*k[a-zA-Z]*(?:\s|$)/);
    for (const line of code.split("\n").filter(line => /\bcd /.test(line))) expect(line).toContain("CDPATH= cd --");
    if (process.platform !== "win32") expect(spawnSync("/bin/bash", ["-n", path.join(source, "install", name)]).status).toBe(0);
  }
});

it.skipIf(process.env.CAMPAIGN_BOARD_REAL_DOWNLOADS !== "1" || process.platform !== "darwin")("verifies, extracts and runs real pinned Node and uv downloads", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "real-tools-"));
  try {
    const actual = spawnSync("/bin/bash", ["--norc", "-uc", `source "$1/install/lib/tools.sh"
cb_tools_platform || exit
for key in "node.assets.$cb_node_platform" "uv.assets.$cb_uv_target"; do
  cb_fetch_verified "$(cb_tools_lock "$key.url")" "$(cb_tools_lock "$key.sha256")" "$2/\${key%%.*}-archive" || exit
done
cb_install_tarball "$2/node-archive" "$2/node" "node-v$(cb_tools_lock node.version)-$cb_node_platform" || exit
cb_install_tarball "$2/uv-archive" "$2/uv" "uv-$cb_uv_target" || exit
[ "$("$2/node/bin/node" --version)" = v24.22.3 ] || exit 1
case "$("$2/uv/uv" --version)" in "uv 0.13.10"*) ;; *) exit 1 ;; esac`, "real", source, dir], { env: { ...process.env, CAMPAIGN_BOARD_TEST: "" }, encoding: "utf8", timeout: 240000 });
    expect(actual.status, actual.stderr).toBe(0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}, 250000);

it("terminates both download messages with a period", () => {
  const messages = JSON.parse(read(path.join(source, "install/messages-he.json")));
  for (const key of ["install.download.hash", "install.download.failed"]) expect(messages[key]).toMatch(/\.$/);
});
