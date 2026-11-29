import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clientContentViolation } from "../../scripts/package-client.mjs";
import { buildMacEntry, verifyMacEntry } from "../../scripts/build-mac-entry.mjs";

// Next.js types make NODE_ENV required on ProcessEnv; child environments here are deliberately minimal.
const asEnv = (value: Record<string, string | undefined>) => value as NodeJS.ProcessEnv;

const root = process.cwd();
const script = path.join(root, "install/mac/bootstrap.sh");
const catalog = () => JSON.parse(fs.readFileSync(path.join(root, "install/messages-he.json"), "utf8"));
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
let base: string, home: string, env: NodeJS.ProcessEnv;
const write = (p: string, s: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s, { mode: 0o700 }); };
function fake(key: string, body: string) {
  const p = path.join(base, key);
  write(p, `#!/bin/bash\n${body}\n`);
  env[`CAMPAIGN_BOARD_${key}`] = p;
}
function run(command = "clt", args = ["example/board", "a".repeat(40), command], timeout = 15000) {
  return spawnSync("/bin/bash", [script, ...args], { env, encoding: "utf8", timeout });
}
function result(r: ReturnType<typeof run>, code: string, status = 0) {
  expect(r.error).toBeUndefined(); expect(r.status, r.stdout + r.stderr).toBe(status); expect(r.stderr).toBe("");
  expect(r.stdout.trim().split("\n")).toHaveLength(2);
  expect(r.stdout).toContain(`code=${code}\n`);
  const key = code === "CLONE_FOLDER_EXISTS" ? "entry.move_folder" : code === "WORKER_RUNNING" ? "install.bootstrap.WORKER_RUNNING" : `install.mac.${code}`;
  expect(r.stdout.split("\n")[0]).toBe(catalog()[key]);
}
function ready(app = false) {
  const selected = path.join(base, app ? "Xcode.app/Contents/Developer" : "clt");
  write(path.join(selected, "usr/bin/git"), "");
  fake("XCODE_SELECT", `if [ "$1" = -p ]; then printf '%s\\n' ${quote(selected)}; else touch ${quote(path.join(base, "dialog"))}; fi`);
}
function repository(count = 0) {
  const source = path.join(base, "source"); fs.mkdirSync(source);
  const git = (...args: string[]) => {
    const r = spawnSync("/usr/bin/git", args, { cwd: source, encoding: "utf8", env: asEnv({ PATH: "/usr/bin:/bin", HOME: base, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }) });
    expect(r.status, r.stderr).toBe(0); return r.stdout.trim();
  };
  git("init"); write(path.join(source, "hello"), "hello\n");
  for (let i = 0; i < count; i++) write(path.join(source, `files/file ${i}`), `contents ${i}\n`);
  if (count) write(path.join(source, 'files/quoted "name\nline'), "quoted path\n");
  write(path.join(source, ".gitignore"), fs.readFileSync(path.join(root, ".gitignore"), "utf8"));
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture");
  const sha = git("rev-parse", "HEAD");
  const bare = path.join(base, "source.git"); git("clone", "--bare", source, bare);
  env.CAMPAIGN_BOARD_CLONE_URL = pathToFileURL(bare).href;
  ready(); fake("GIT", 'exec /usr/bin/git "$@"');
  return sha;
}

describe.skipIf(process.platform !== "darwin")("verified Mac bootstrap", () => {
  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "board-entry-"));
    home = path.join(base, `home ${String.fromCodePoint(0x5d0, 0x5d1)}`); fs.mkdirSync(home);
    env = { ...process.env, HOME: "/wrong-home", CAMPAIGN_BOARD_TEST: "1" };
    fake("DSCL", `printf 'NFSHomeDirectory:\\n %s\\n' ${quote(home)}`);
    fake("ID", 'if [ "$1" = -u ]; then echo 501; else echo fixture; fi');
    fake("PGREP", "exit 1");
    fake("XCODE_SELECT", `if [ "$1" = -p ]; then exit 1; else touch ${quote(path.join(base, "dialog"))}; fi`);
    fake("GIT", `touch ${quote(path.join(base, "git-called"))}; echo 'git version fixture'`);
  });
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));
  it('keeps the existing-target clone branch limited to reuse verification and results', () => {
    const source = fs.readFileSync(script, 'utf8');
    const branch = source.slice(source.indexOf('        if [ -e "$cb_target" ]'), source.indexOf('        cb_temp=$(/usr/bin/mktemp'));
    expect(branch.trim()).toBe(`if [ -e "$cb_target" ] || [ -L "$cb_target" ]; then
            [ ! -L "$cb_target" ] || cb_result need-user CLONE_FOLDER_EXISTS
            cb_bound "$cb_verify_seconds" cb_clean_head "$cb_target" >/dev/null; cb_rc=$?
            case "$cb_rc" in
                0) cb_result skip CLONE_PRESENT ;;
                1) cb_result need-user CLONE_FOLDER_EXISTS ;;
                *) cb_result fail CLONE_FAILED ;;
            esac
        fi`);
  });
  it("prepares only a private owned directory and emits only its machine line", () => {
    const r = run("prepare");
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("@@board step=bootstrap-prepare status=ok code=PREPARE_OK\n");
    expect(fs.statSync(path.join(home, ".campaign-board")).mode & 0o777).toBe(0o700);
    fs.rmdirSync(path.join(home, ".campaign-board"));
    write(path.join(home, ".campaign-board"), "unrelated");
    result(run("prepare"), "PROTOCOL_ERROR", 20);
    expect(fs.readFileSync(path.join(home, ".campaign-board"), "utf8")).toBe("unrelated");
  });
  it("refuses a FIFO state path promptly without opening it", () => {
    expect(spawnSync("/usr/bin/mkfifo", [path.join(home, ".campaign-board")]).status).toBe(0);
    result(run("prepare"), "PROTOCOL_ERROR", 20);
  });
  it.each(["check-mac.sh", "INSTALL-WITH-CLAUDE.md", "clt-requested"])("refuses linked state file %s without changing its target", file => {
    write(path.join(base, "keep"), "keep");
    fs.mkdirSync(path.join(home, ".campaign-board"));
    fs.symlinkSync(path.join(base, "keep"), path.join(home, ".campaign-board", file));
    const command = file === "check-mac.sh" ? "check" : file === "clt-requested" ? "clt" : "save-instructions";
    expect(run(command).status).toBe(20);
    expect(fs.readFileSync(path.join(base, "keep"), "utf8")).toBe("keep");
  });
  it("downloads privately with system trust, verifies before running and preserves old files on failure", () => {
    const payload = path.join(base, "payload");
    write(payload, "#!/bin/bash\nprintf 'check output\\n@@board step=check status=ok code=CHECK_OK\\n'\n");
    fake("CURL", `printf '%s\\n' "$CURL_SSL_BACKEND" "$@" > ${quote(path.join(base, "curl-args"))}; /bin/cat ${quote(payload)}`);
    const fixture = path.join(base, "bootstrap.sh");
    const hash = createHash("sha256").update(fs.readFileSync(payload)).digest("hex");
    write(fixture, fs.readFileSync(script, "utf8").replace(/^CB_CHECK_SHA256=.*$/m, `CB_CHECK_SHA256='${hash}'`));
    const check = () => spawnSync("/bin/bash", [fixture, "example/board", "a".repeat(40), "check"], { env, encoding: "utf8" });
    expect(check()).toMatchObject({status: 0, stdout: "check output\n@@board step=check status=ok code=CHECK_OK\n@@board step=bootstrap-check status=ok code=CHECK_OK\n"});
    expect(fs.readFileSync(path.join(base, "curl-args"), "utf8")).toContain("secure-transport\n-q\n-fsS\n--proto\n=https");
    expect(fs.statSync(path.join(home, ".campaign-board/check-mac.sh")).mode & 0o777).toBe(0o600);
    write(payload, `touch ${quote(path.join(base, "executed"))}\n`);
    expect(check().status).toBe(20);
    expect(fs.existsSync(path.join(base, "executed"))).toBe(false);
    write(payload, fs.readFileSync(path.join(root, "INSTALL-WITH-CLAUDE.md"), "utf8"));
    const r = run("save-instructions"); expect(r.status).toBe(0);
    const saved = path.join(home, ".campaign-board/INSTALL-WITH-CLAUDE.md");
    const before = fs.readFileSync(saved);
    const savedBlock = before.toString().split("<!-- BEGIN MAC ENTRY SHA256 -->")[1].split("<!-- END MAC ENTRY SHA256 -->")[0];
    expect(savedBlock).toContain("repository: example/board\n");
    expect(savedBlock).toContain(`sha: ${"a".repeat(40)}\n`);
    expect(fs.readFileSync(path.join(base, "curl-args"), "utf8")).toContain("--max-filesize\n1048576");
    const originalGuide = fs.readFileSync(path.join(root, "INSTALL-WITH-CLAUDE.md"), "utf8");
    const normalized = (text: string) => text.replace(/<!-- BEGIN MAC ENTRY SHA256 -->[\s\S]*?<!-- END MAC ENTRY SHA256 -->/, "<!-- MAC ENTRY SHA256 PLACEHOLDER -->");
    expect(normalized(before.toString())).toBe(normalized(originalGuide));
    for (const tampered of [originalGuide.replace("## Rules", "## Altered rules"), originalGuide.replace(/^[a-f0-9]{64}  install\/mac\/bootstrap.sh/m, `${"0".repeat(64)}  install/mac/bootstrap.sh`), originalGuide.replace("<!-- END MAC ENTRY SHA256 -->", "repository: untrusted/repo\nsha: " + "b".repeat(40) + "\n<!-- END MAC ENTRY SHA256 -->"), "x".repeat(1048577)]) {
      write(payload, tampered);
      expect(run("save-instructions")).toMatchObject({status: 20, stdout: expect.stringContaining("code=DOWNLOAD_FAILED")});
      expect(fs.readFileSync(saved)).toEqual(before);
    }
    fake("CURL", "printf partial; exit 22");
    expect(run("save-instructions").status).toBe(20);
    expect(fs.readFileSync(saved)).toEqual(before);
    expect(fs.readdirSync(path.dirname(saved)).filter(f => f.startsWith(".download"))).toEqual([]);
  });
  it.each(['valid', 'guide-hash', 'bootstrap-hash', 'guide-link', 'bootstrap-link', 'hardlink', 'public-dir', 'wrong-dir', 'short-dir', 'wrong-guide-name', 'wrong-bootstrap-name'])('verifies local save-instructions inputs: %s', kind => {
    const dir = path.join(base, kind === 'wrong-dir' ? 'local' : kind === 'short-dir' ? '.update-pin.1234567' : '.update-pin.Ab123456'); fs.mkdirSync(dir, { mode: 0o700 });
    const guide = path.join(dir, kind === 'wrong-guide-name' ? 'other.md' : 'guide.md'), boot = path.join(dir, kind === 'wrong-bootstrap-name' ? 'other.sh' : 'bootstrap.sh');
    fs.copyFileSync(path.join(root, 'INSTALL-WITH-CLAUDE.md'), guide); fs.copyFileSync(script, boot);
    if (kind === 'guide-hash') fs.appendFileSync(guide, 'tampered');
    if (kind === 'bootstrap-hash') fs.appendFileSync(boot, '# tampered');
    if (kind === 'guide-link' || kind === 'bootstrap-link') {
      const target = kind === 'guide-link' ? guide : boot;
      fs.renameSync(target, target + '.real'); fs.symlinkSync(target + '.real', target);
    }
    if (kind === 'hardlink') fs.linkSync(guide, path.join(dir, 'alias'));
    if (kind === 'public-dir') fs.chmodSync(dir, 0o755);
    fake('CURL', 'exit 99');
    const r = spawnSync('/bin/bash', [boot, 'example/board', 'a'.repeat(40), 'save-instructions-local', guide, boot], { env, encoding: 'utf8' });
    expect(r.status, r.stdout).toBe(kind === 'valid' ? 0 : 20);
    expect(fs.existsSync(path.join(home, '.campaign-board/INSTALL-WITH-CLAUDE.md'))).toBe(false);
    if (kind === 'valid') expect(fs.readFileSync(path.join(dir, 'saved.md'), 'utf8')).toContain(`sha: ${'a'.repeat(40)}\n`);
    else expect(fs.existsSync(path.join(dir, 'saved.md'))).toBe(false);
  });
  it("reports missing tools on a direct clone without executing git", () => {
    result(run("clone"), "CLT_MISSING", 10);
    expect(fs.existsSync(path.join(base, "git-called"))).toBe(false);
  });
  it.each(["a/.", "a/..", "./a", "../a"])("rejects dot repository components %s", repo => {
    result(run("clt", [repo, "a".repeat(40), "clt"]), "BOOTSTRAP_ARGUMENTS", 20);
  });
  it.each(["worktree", "bare", "fsmonitor", "hooksPath", "include", "extension", "skip-worktree", "assume-unchanged", "symlink", "mode", "gitfile", "indexed-extra", "local-ignore", "nested-ignore", "parent-link"])("refuses a checkout concealed by %s", kind => {
    const sha = repository(); result(run("clone", ["example/board", sha, "clone"]), "CLONE_OK");
    const target = path.join(home, "campaign-board");
    const git = (...args: string[]) => expect(spawnSync("/usr/bin/git", ["-C", target, ...args]).status).toBe(0);
    if (["worktree", "bare", "fsmonitor", "hooksPath"].includes(kind)) {
      git("config", `core.${kind}`, kind === "bare" ? "false" : path.join(base, "source"));
    } else if (kind === "include") git("config", "include.path", "/dev/null");
    else if (kind === "extension") git("config", "extensions.worktreeConfig", "true");
    else if (kind === "gitfile") { fs.renameSync(path.join(target, ".git"), path.join(base, "metadata")); write(path.join(target, ".git"), `gitdir: ${path.join(base, "metadata")}\n`); }
    else if (kind === "mode") fs.chmodSync(path.join(target, "hello"), 0o600);
    else if (kind === "local-ignore") { write(path.join(target, ".git/info/exclude"), "extra\n"); write(path.join(target, "extra"), "extra"); }
    else if (kind === "nested-ignore") { write(path.join(target, "rogue/.gitignore"), "*\n"); write(path.join(target, "rogue/extra"), "extra"); }
    else if (kind === "parent-link") { fs.renameSync(path.join(target, ".git"), path.join(base, "metadata")); fs.symlinkSync(path.join(base, "metadata"), path.join(target, ".git")); }
    else if (kind === "indexed-extra") { write(path.join(target, "extra"), "extra"); git("add", "extra"); }
    else {
      if (kind === "symlink") { fs.unlinkSync(path.join(target, "hello")); fs.symlinkSync(path.join(base, "source/hello"), path.join(target, "hello")); }
      else { git("update-index", `--${kind}`, "hello"); write(path.join(target, "hello"), "changed"); }
    }
    result(run("clone", ["example/board", sha, "clone"]), "CLONE_FOLDER_EXISTS", 10);
  });
  it("accepts ignored local Claude files on resume", () => {
    const sha = repository(); result(run("clone", ["example/board", sha, "clone"]), "CLONE_OK");
    for (const f of [".claude/settings.local.json", "AGENTS.md", "CLAUDE.md"]) write(path.join(home, "campaign-board", f), "local");
    write(path.join(home, "campaign-board/node_modules/ignored"), "cached");
    result(run("clone", ["example/board", sha, "clone"]), "CLONE_PRESENT");
  });
  it("batches verification of hundreds of files and accepts supported extensions", () => {
    delete env.CAMPAIGN_BOARD_CLONE_SECONDS;
    const sha = repository(400);
    result(run("clone", ["example/board", sha, "clone"], 135000), "CLONE_OK");
    const target = path.join(home, "campaign-board"), calls = path.join(base, "git-calls");
    expect(spawnSync("/usr/bin/git", ["-C", target, "config", "core.repositoryformatversion", "1"]).status).toBe(0);
    // Apple git before 2.45 does not know refstorage and refuses a repository that names it.
    const [major, minor] = (spawnSync("/usr/bin/git", ["--version"], { encoding: "utf8" }).stdout.match(/(\d+)\.(\d+)/) ?? []).slice(1).map(Number);
    if (major > 2 || (major === 2 && minor >= 45)) {
      expect(spawnSync("/usr/bin/git", ["-C", target, "config", "extensions.refstorage", "files"]).status).toBe(0);
    }
    expect(spawnSync("/usr/bin/git", ["-C", target, "config", "extensions.objectformat", "sha1"]).status).toBe(0);
    for (let i = 0; i < 50; i++) write(path.join(target, `node_modules/cache/${i}`), "cached");
    fake("GIT", `printf '%s\\n' "$*" >> ${quote(calls)}; exec /usr/bin/git "$@"`);
    result(run("clone", ["example/board", sha, "clone"], 135000), "CLONE_PRESENT");
    const commands = fs.readFileSync(calls, "utf8");
    expect(commands.match(/hash-object --no-filters --stdin-paths/g)).toHaveLength(1);
    expect(commands.match(/check-ignore/g)).toHaveLength(1);
  }, 300000);
  it.each(["crash", "timeout"])("reports a reuse verifier %s as retryable", kind => {
    const sha = repository(); result(run("clone", ["example/board", sha, "clone"]), "CLONE_OK");
    env.CAMPAIGN_BOARD_VERIFY_SECONDS = "1";
    fake("GIT", `case "$*" in *hash-object*) ${kind === "crash" ? "exit 1" : "/bin/sleep 5"} ;; esac\nexec /usr/bin/git "$@"`);
    result(run("clone", ["example/board", sha, "clone"]), "CLONE_FAILED", 20);
    expect(fs.readdirSync(path.join(home, ".campaign-board")).filter(f => f.startsWith("verify-paths."))).toEqual([]);
  });
  it("never executes a rejected foreign checkout through any bootstrap command", () => {
    const sha = repository(), marker = path.join(base, "foreign-executed");
    const target = path.join(home, "campaign-board");
    write(path.join(target, "board.sh"), `#!/bin/bash\ntouch ${quote(marker)}\n`);
    write(path.join(target, "install/lib/protocol.sh"), `touch ${quote(marker)}\n`);
    const payload = path.join(base, "check.sh");
    write(payload, "#!/bin/bash\nprintf '@@board step=check status=ok code=CHECK_OK\\n'\n");
    const fixture = path.join(base, "bootstrap.sh"), guide = path.join(base, "INSTALL-WITH-CLAUDE.md");
    write(fixture, fs.readFileSync(script, "utf8").replace(/^CB_CHECK_SHA256=.*$/m,
      `CB_CHECK_SHA256='${createHash("sha256").update(fs.readFileSync(payload)).digest("hex")}'`));
    write(guide, fs.readFileSync(path.join(root, "INSTALL-WITH-CLAUDE.md"), "utf8")
      .replace(/^[a-f0-9]{64}  install\/mac\/bootstrap.sh/m,
        `${createHash("sha256").update(fs.readFileSync(fixture)).digest("hex")}  install/mac/bootstrap.sh`));
    fake("CURL", `case "\${!#}" in *INSTALL-WITH-CLAUDE.md) /bin/cat ${quote(guide)} ;; *) /bin/cat ${quote(payload)} ;; esac`);
    const invoke = (command: string) => spawnSync("/bin/bash", [fixture, "example/board", sha, command], {env, encoding:"utf8", timeout:15000});
    result(invoke("clone"), "CLONE_FOLDER_EXISTS", 10);
    for (const command of ["prepare", "save-instructions", "check", "clt", "wait-clt", "clone"]) {
      const r = invoke(command);
      expect(r.error).toBeUndefined();
      expect(r.status, r.stdout + r.stderr).toBe(command === "clone" ? 10 : 0);
      expect(fs.existsSync(marker), command).toBe(false);
    }
  }, 30000);
  it("requests Apple tools without ever executing the git shim", () => {
    result(run(), "CLT_DIALOG", 10);
    expect(fs.existsSync(path.join(base, "git-called"))).toBe(false);
    expect(fs.existsSync(path.join(base, "dialog"))).toBe(true);
    expect(fs.statSync(path.join(home, ".campaign-board")).mode & 0o777).toBe(0o700);
  });
  it("waits for an existing installer before probing git", () => {
    ready(); fake("PGREP", "exit 0"); result(run(), "CLT_INSTALLING", 10);
    expect(fs.existsSync(path.join(base, "git-called"))).toBe(false);
  });
  it("skips usable tools and finishes a previously requested installation", () => {
    ready(); result(run(), "CLT_PRESENT");
    write(path.join(home, ".campaign-board/clt-requested"), "requested\n");
    result(run(), "CLT_OK");
  });
  it("asks for the Xcode license and retries broken standalone tools", () => {
    ready(true); fake("GIT", "exit 1"); result(run(), "CLT_LICENSE", 10);
    ready(); result(run(), "CLT_DIALOG", 10);
  });
  it("returns running on timeout, never probing missing git", () => {
    env.CAMPAIGN_BOARD_WAIT_SECONDS = "1";
    result(run("wait-clt"), "WORKER_RUNNING", 30);
    expect(fs.existsSync(path.join(base, "git-called"))).toBe(false);
    delete env.CAMPAIGN_BOARD_WAIT_SECONDS;
    ready(); result(run("wait-clt"), "CLT_OK");
  });
  it.each([
    [], ["example/board", "a".repeat(40)], ["../board", "a".repeat(40), "clt"],
    ["a/b/c", "a".repeat(40), "clt"], ["a/b", "A".repeat(40), "clt"],
    ["a/b", "a".repeat(39), "clt"], ["a/b", "a".repeat(40), "oops"],
    ["a/b", "a".repeat(40), "clt", "extra"], ["a".repeat(40) + "/b", "a".repeat(40), "clt"],
    ["a/" + "b".repeat(101), "a".repeat(40), "clt"], ["a/b\n", "a".repeat(40), "clt"],
  ])("rejects invalid arguments %j", (...args) => result(run("clt", args), "BOOTSTRAP_ARGUMENTS", 20));
  it("refuses root and unsafe overrides", () => {
    fake("ID", "echo 0"); result(run(), "RUN_AS_ROOT", 20);
    env.CAMPAIGN_BOARD_ID = "relative"; result(run(), "PROTOCOL_ERROR", 20);
  });
  it("rejects invalid account homes and symlink state folders", () => {
    fake("DSCL", "echo 'NFSHomeDirectory: relative'"); result(run(), "PROTOCOL_ERROR", 20);
    fake("DSCL", `printf 'NFSHomeDirectory: %s\\n' ${quote(home)}`);
    fs.symlinkSync(base, path.join(home, ".campaign-board")); result(run(), "PROTOCOL_ERROR", 20);
  });
  it("clones the exact detached commit with a clean environment and skips a repeat", () => {
    const sha = repository();
    write(path.join(home, ".gitconfig"), '[url "https://invalid.example/"]\n\tinsteadOf = file:///\n');
    env.GIT_CONFIG_COUNT = "1"; env.GIT_CONFIG_KEY_0 = "core.hooksPath"; env.GIT_CONFIG_VALUE_0 = "/bad";
    result(run("clone", ["example/board", sha, "clone"]), "CLONE_OK");
    result(run("clone", ["example/board", sha, "clone"]), "CLONE_PRESENT");
    expect(fs.readFileSync(path.join(home, "campaign-board/hello"), "utf8")).toBe("hello\n");
    const index = path.join(home, "campaign-board/.git/index");
    const before = fs.statSync(index).mtimeMs;
    write(path.join(home, "campaign-board/dirty"), "preserve");
    result(run("clone", ["example/board", sha, "clone"]), "CLONE_FOLDER_EXISTS", 10);
    expect(fs.readFileSync(path.join(home, "campaign-board/dirty"), "utf8")).toBe("preserve");
    expect(fs.statSync(index).mtimeMs).toBe(before);
  });
  it("keeps an existing non-checkout or wrong commit untouched", () => {
    const sha = repository(); fs.mkdirSync(path.join(home, "campaign-board"));
    result(run("clone", ["example/board", sha, "clone"]), "CLONE_FOLDER_EXISTS", 10);
    fs.rmdirSync(path.join(home, "campaign-board"));
    result(run("clone", ["example/board", sha, "clone"]), "CLONE_OK");
    result(run("clone"), "CLONE_FOLDER_EXISTS", 10);
  });
  it("cleans its temp folder after an unavailable SHA or timeout", () => {
    repository(); result(run("clone"), "CLONE_FAILED", 20);
    env.CAMPAIGN_BOARD_CLONE_SECONDS = "2";
    fake("GIT", 'case "$*" in *clone*) /bin/sleep 20 ;; *) exec /usr/bin/git "$@" ;; esac');
    result(run("clone"), "CLONE_FAILED", 20);
    expect(fs.readdirSync(home).filter(p => p.startsWith(".campaign-board-clone-"))).toEqual([]);
  });
  it.each(["head", "dirty"])("rejects a post-checkout %s mismatch", mode => {
    const sha = repository();
    fake("GIT", `case "$*" in *'rev-parse HEAD'*) ${mode === "head" ? "echo " + "b".repeat(40) + "; exit 0" : ":"} ;; *'checkout --detach'*) ${mode === "dirty" ? '/usr/bin/git "$@" || exit $?; while [ "$1" != -C ]; do shift; done; printf changed > "$2/hello"; exit 0' : ":"} ;; esac\nexec /usr/bin/git "$@"`);
    result(run("clone", ["example/board", sha, "clone"]), "CLONE_MISMATCH", 20);
    expect(fs.readdirSync(home)).toEqual([".campaign-board"]);
  });
  it("never replaces or nests into a target that appears during clone", () => {
    const sha = repository();
    fake("GIT", `case "$*" in *checkout*) /bin/mkdir ${quote(path.join(home, "campaign-board"))}; echo keep > ${quote(path.join(home, "campaign-board/keep"))} ;; esac\nexec /usr/bin/git "$@"`);
    result(run("clone", ["example/board", sha, "clone"]), "CLONE_FAILED", 20);
    expect(fs.readdirSync(path.join(home, "campaign-board"))).toEqual(["keep"]);
  });
  it("refuses a non-file test URL and a direct clone without Apple tools", () => {
    env.CAMPAIGN_BOARD_CLONE_URL = "https://invalid.example/repo";
    result(run("clone"), "BOOTSTRAP_ARGUMENTS", 20);
    delete env.CAMPAIGN_BOARD_CLONE_URL;
    result(run("clone"), "CLT_MISSING", 10);
    expect(fs.existsSync(path.join(base, "git-called"))).toBe(false);
  });
  it("keeps a symlink destination and its contents untouched", () => {
    const sha = repository();
    const other = path.join(base, "other"); fs.mkdirSync(other); write(path.join(other, "keep"), "keep");
    fs.symlinkSync(other, path.join(home, "campaign-board"));
    result(run("clone", ["example/board", sha, "clone"]), "CLONE_FOLDER_EXISTS", 10);
    expect(fs.readFileSync(path.join(other, "keep"), "utf8")).toBe("keep");
  });
});

describe("Mac entry contract", () => {
  // These two run the Mac starter through /bin/bash, which a Windows host does not have.
  it.skipIf(process.platform === "win32")("ignores absolute tool overrides outside the test gate", () => {
    // Evaluate only the unchanged helper definitions, before argument handling
    // or any account-home access. This must never touch a real account's state.
    const definitions = fs.readFileSync(script, "utf8").split('case "${3-}"')[0];
    const r = spawnSync("/bin/bash", ["-c", definitions + '\ncb_tool GIT /usr/bin/git'], {
      encoding: "utf8", env: { ...process.env, CAMPAIGN_BOARD_TEST: "0", CAMPAIGN_BOARD_GIT: "/untrusted/git" },
    });
    expect(r.status).toBe(0); expect(r.stdout).toBe("/usr/bin/git\n");
  });
  it.skipIf(process.platform === "win32")("keeps URL and timing overrides inert without the test flag", () => {
    const definitions = fs.readFileSync(script, "utf8").split('case "${3-}"')[0];
    for (const flag of [undefined, "0"]) {
      const r = spawnSync("/bin/bash", ["-c", definitions + '\ncb_repo=example/board; cb_limits; printf "%s\\n" "$cb_url" "$cb_wait_seconds" "$cb_clone_seconds" "$cb_verify_seconds" "${cb_test_git[*]-}"'], {
        encoding: "utf8", env: asEnv({PATH: "/usr/bin:/bin", CAMPAIGN_BOARD_TEST: flag, CAMPAIGN_BOARD_CLONE_URL: "file:///untrusted", CAMPAIGN_BOARD_WAIT_SECONDS: "1", CAMPAIGN_BOARD_CLONE_SECONDS: "2", CAMPAIGN_BOARD_VERIFY_SECONDS: "1"}),
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("https://github.com/example/board.git\n110\n540\n120\n\n");
    }
  });
  it("uses deterministic verification and safe resume and maintenance instructions", () => {
    const doc = fs.readFileSync("INSTALL-WITH-CLAUDE.md", "utf8");
    expect(doc).toContain('/usr/bin/shasum -a 256 -c "<tempdir>/bootstrap.sha256"');
    expect(doc).toContain('/usr/bin/mktemp -d');
    expect(doc).toContain('/usr/bin/env CURL_SSL_BACKEND=secure-transport /usr/bin/curl');
    expect(doc).not.toMatch(/660000|five-minute tool|\/bin\/(?:mkdir|chmod)/);
    expect(doc).toContain('600000 ms for every call');
    expect(doc).not.toContain('board.sh status configure');
    expect(doc).toContain('First run `board.sh answers-ready`');
    expect(doc).toContain('ANSWERS_RETAINED');
    expect(doc).toContain('CONFIGURE_READY');
    expect(doc).toContain('board.sh answers-ready --replace');
    expect(doc).toContain('A resumed conversation always runs steps 0-2 again first');
    expect(doc).toContain('original installation sentence or the resume sentence');
    expect(doc).toContain("repository and sha in that saved file's own hash block");
    expect(doc).toContain('Only after clone returns CLONE_OK or CLONE_PRESENT in THIS conversation');
    expect(doc).toContain('including support-bundle');
    expect(doc).toContain('Before that, on a repeated failure, stop and ask the buyer to send the shown code to support');
    expect(doc).toContain('at most 16 wait-clt calls');
    expect(doc).toContain('CLAUDE_FOUND advances to claude-status');
    expect(doc).toContain('board.sh answers-ready');
    expect(doc).toContain('<home>/campaign-board/.claude/skills/campaign-board/fixes.md');
    expect(doc).toContain('Installation ends here');
    expect(doc).toContain('Only when the buyer requests');
    expect(doc).toContain('without the original URL');
    expect(doc).not.toContain('launcher.keep_open');
  });
  it("names no checkout command in any installation step before clone", () => {
    const doc = fs.readFileSync("INSTALL-WITH-CLAUDE.md", "utf8");
    const steps = doc.slice(doc.indexOf("## 0."), doc.indexOf("## 3."));
    expect(steps).toContain('"<sha>" clone');
    expect(steps.split('"<sha>" clone')[0]).not.toContain("board.sh");
  });
  it("limits persistent approvals to explicitly named safe subcommands", () => {
    const doc = fs.readFileSync("INSTALL-WITH-CLAUDE.md", "utf8");
    expect(doc).toContain('`start`, `wait`, `status` and `answers-ready` with no arguments');
    expect(doc).toContain('offered rule names exactly that subcommand with no argument wildcard');
    expect(doc).toContain('For any prompt containing `--replace`, always use `entry.permission_once`');
    expect(doc).toContain('For `stop`, `uninstall`, `support-bundle` and any rule for the bare `board.sh` path, always use `entry.permission_once`');
  });
  it("covers every current need-user code in the buyer flow", () => {
    const doc = fs.readFileSync("INSTALL-WITH-CLAUDE.md", "utf8");
    const source = ["install/steps/clt.sh", "install/mac/bootstrap.sh", "install/mac/claude.sh", "install/mac/finish.sh", "install/mac/ops.sh"]
      .map(file => fs.readFileSync(file, "utf8")).join("\n");
    const codes = new Set<string>();
    for (const [, code] of source.matchAll(/need-user ([A-Z][A-Z_]+)/g)) codes.add(code);
    for (const [, code] of source.matchAll(/cb_status=need-user; cb_code=([A-Z_]+)/g)) codes.add(code);
    for (const [, code] of source.matchAll(/cb_claude_code=([A-Z_]+)/g)) codes.add(code);
    expect(codes.size).toBeGreaterThan(8);
    for (const code of codes) expect(doc, code).toContain(code);
  });
  it("detects stale hashes without writing, rebuilds deterministically and rejects broken markers", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "entry-hash-"));
    try {
      for (const file of ["INSTALL-WITH-CLAUDE.md", "install/mac/bootstrap.sh", "install/check/check-mac.sh", "install/messages-he.json"]) {
        write(path.join(dir, file), fs.readFileSync(path.join(root, file), "utf8"));
      }
      await expect(verifyMacEntry(dir)).resolves.toBeUndefined();
      const doc = path.join(dir, "INSTALL-WITH-CLAUDE.md");
      for (const file of ["install/mac/bootstrap.sh", "install/check/check-mac.sh", "INSTALL-WITH-CLAUDE.md"]) {
        fs.appendFileSync(path.join(dir, file), "# changed\n");
        const before = fs.readFileSync(doc, "utf8");
        await expect(verifyMacEntry(dir)).rejects.toThrow("Stale Mac entry hashes");
        expect(fs.readFileSync(doc, "utf8")).toBe(before);
        await buildMacEntry(dir); await expect(verifyMacEntry(dir)).resolves.toBeUndefined();
      }
      const once = fs.readFileSync(doc, "utf8"); await buildMacEntry(dir);
      expect(fs.readFileSync(doc, "utf8")).toBe(once);
      fs.appendFileSync(doc, "<!-- BEGIN MAC ENTRY SHA256 -->");
      await expect(buildMacEntry(dir)).rejects.toThrow("one ordered");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it("pins both script bytes and embeds only exact catalog messages", () => {
    const doc = fs.readFileSync("INSTALL-WITH-CLAUDE.md", "utf8");
    for (const file of ["install/check/check-mac.sh", "install/mac/bootstrap.sh"]) {
      const hash = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      if (file.endsWith("bootstrap.sh")) expect(doc).toContain(`${hash}  ${file}`);
      else {
        expect(doc).not.toContain(`${hash}  ${file}`);
        expect(fs.readFileSync(script, "utf8")).toContain(`CB_CHECK_SHA256='${hash}'`);
      }
    }
    const source = fs.readFileSync(script, "utf8");
    expect(source).not.toMatch(/[\u2013\u2014]|^source /m);
    const embedded = [...source.matchAll(/^M_([A-Z_]+)='([^']*)' # (\S+)$/gm)];
    expect(embedded.length).toBeGreaterThan(10);
    for (const [, , line, key] of embedded) expect(line).toBe(catalog()[key]);
    for (const [, key, line] of doc.matchAll(/^<!-- message: (\S+) -->\n> (.+)$/gm)) expect(line).toBe(catalog()[key]);
  });
  it("keeps the guide short, scanner-safe and limited to known commands and URLs", () => {
    const doc = fs.readFileSync("INSTALL-WITH-CLAUDE.md", "utf8");
    expect(doc.split("\n").length).toBeLessThan(250);
    expect(doc).not.toMatch(/\b(?:sudo|npx|brew)\b|npm install -g|[\u2013\u2014]/);
    const board = fs.readFileSync("board.sh", "utf8").split("cb_usage() {")[1].split("\n}")[0];
    const ops = ["stop", "support-bundle", "uninstall"];
    for (const [, command] of doc.matchAll(/board\.sh"? ([a-z][a-z-]*)/g)) {
      expect(new RegExp(`\\b${command}\\b`).test(board) || ops.includes(command), command).toBe(true);
    }
    for (const [, step] of doc.matchAll(/board\.sh (?:start|wait) ([a-z][a-z-]*)/g)) expect(board).toContain(step);
    const lock = fs.readFileSync("install/tools.lock.json", "utf8");
    for (const [url] of doc.matchAll(/https:\/\/[^\s`"')]+/g)) {
      expect(url.startsWith("https://raw.githubusercontent.com/<owner>/<repo>/<sha>/") || lock.includes(url), url).toBe(true);
    }
    for (const file of ["INSTALL-WITH-CLAUDE.md", "install/mac/bootstrap.sh"]) {
      expect(clientContentViolation(fs.readFileSync(file, "utf8")), file).toBeUndefined();
      expect(fs.readFileSync("scripts/package-client.mjs", "utf8")).toContain(`"${file}"`);
    }
  });
});
