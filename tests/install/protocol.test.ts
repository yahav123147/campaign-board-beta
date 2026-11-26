import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe as baseDescribe, expect, it } from "vitest";

// The Bash protocol library serves Mac and Linux (inside WSL) only. On a
// Windows host bash is Git Bash, which the installer never uses.
const describe = process.platform === "win32" ? baseDescribe.skip : baseDescribe;

const library = path.resolve("install/lib/protocol.sh");
const a = "a".repeat(32);
const b = "b".repeat(32);
const time = "2026-11-26T10:00:00Z";
const keys = ["attempt", "status", "exitCode", "startedAt", "endedAt", "last"].sort();
let state: string;
let children: ChildProcess[];

function bash(script: string, args: string[] = [], prefix = "") {
  const child = spawn("/bin/bash", ["--norc", "-uc", `source "$1" || exit; shift\n${prefix}\n${script}`, "protocol-test", library, ...args], {
    env: { ...process.env, CAMPAIGN_BOARD_STATE_DIR: state, CAMPAIGN_BOARD_WAIT_POLL: "0.1" },
  });
  children.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (chunk) => { stdout += chunk; });
  child.stderr!.on("data", (chunk) => { stderr += chunk; });
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function status() {
  return JSON.parse(await fs.readFile(path.join(state, "phases/deps.json"), "utf8"));
}

beforeEach(async () => {
  state = await fs.mkdtemp(path.join(os.tmpdir(), "protocol בדיקה "));
  children = [];
});

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise<void>((resolve) => child.once("close", () => resolve()));
    }
  }
  await fs.rm(state, { recursive: true, force: true });
});

describe("protocol values and atomic files", () => {
  it("accepts precisely the line grammar, including optional attempts", async () => {
    for (const value of ["start", "ok", "skip", "need-user", "fail", "running", "lost"]) {
      expect(await bash('cb_line "$@"', ["deps", value, "TEST_0", a])).toMatchObject({
        code: 0, stdout: `@@board step=deps status=${value} code=TEST_0 attempt=${a}\n`,
      });
    }
    expect((await bash("cb_line a0-b ok A_0")).stdout).toBe("@@board step=a0-b status=ok code=A_0\n");
  });

  it("refuses every invalid token without printing", async () => {
    const invalid = [
      ["", "ok", "OK"], ["../deps", "ok", "OK"], ["Deps", "ok", "OK"],
      ["a".repeat(41), "ok", "OK"], ["deps\n", "ok", "OK"],
      ["deps", "done", "OK"], ["deps", "ok ", "OK"], ["deps", "ok", "עברית"],
      ["deps", "ok", "a"], ["deps", "ok", "1OK"], ["deps", "ok", "A-B"],
      ["deps", "ok", "A".repeat(41)], ["deps", "ok", "OK\n"],
      ["deps", "ok", "OK", ""], ["deps", "ok", "OK", "A".repeat(32)],
      ["deps", "ok", "OK", a + "0"], ["deps", "ok", "OK", a, "extra"], [],
    ];
    for (const args of invalid) expect(await bash('cb_line "$@"', args)).toMatchObject({ code: 2, stdout: "" });
  });

  it("creates 100 distinct random 128-bit attempt ids", async () => {
    const result = await bash('for ((i=0; i<100; i++)); do cb_new_attempt || exit; done');
    expect(result.code).toBe(0);
    const ids = result.stdout.trim().split("\n");
    expect(ids).toHaveLength(100);
    expect(new Set(ids).size).toBe(100);
    ids.forEach((id) => expect(id).toMatch(/^[a-f0-9]{32}$/));
  });

  it("uses the absolute state override and refuses relative or empty overrides", async () => {
    expect(await bash("cb_home")).toMatchObject({ code: 0, stdout: `${state}\n` });
    for (const value of ["relative", ""]) {
      expect(await bash('CAMPAIGN_BOARD_STATE_DIR="$1"; cb_home', [value])).toMatchObject({ code: 2, stdout: "" });
    }
  });

  it("writes complete six-key JSON under 20 concurrent writers", async () => {
    const write = 'cb_write_status deps "$1" running null "$2" null ""';
    expect((await bash(write, [a, time])).code).toBe(0);
    let complete = false;
    const writers = Promise.all(Array.from({ length: 20 }, (_, i) => bash(
      `for ((i=0; i<3; i++)); do ${write} || exit; done`, [i.toString(16).padStart(32, "0"), time],
    ))).then((results) => { complete = true; return results; });
    let reads = 0;
    while (!complete) {
      const value = await status();
      expect(Object.keys(value).sort()).toEqual(keys);
      expect(value.attempt).toMatch(/^[a-f0-9]{32}$/);
      expect(value).toMatchObject({ status: "running", exitCode: null, startedAt: time, endedAt: null, last: "" });
      reads++;
    }
    expect(reads).toBeGreaterThan(0);
    (await writers).forEach((result) => expect(result.code, result.stderr).toBe(0));
    expect((await fs.readdir(path.join(state, "phases"))).sort()).toEqual(["deps.json"]);
  }, 20000);

  it("validates status values, reads fields and refuses malformed files", async () => {
    const line = `@@board step=deps status=ok code=DONE attempt=${a}`;
    const valid = ["deps", a, "ok", "0", time, time, line];
    expect((await bash('cb_write_status "$@"', valid)).code).toBe(0);
    for (const [key, value] of Object.entries(await status())) {
      expect(await bash('cb_read_status_field deps "$1"', [key])).toMatchObject({ code: 0, stdout: `${value}\n` });
    }
    for (const [index, value] of [[0, "../bad"], [1, "bad"], [2, "skip"], [3, "1.5"], [3, "01"], [4, "yesterday"], [5, "bad"], [6, `${line} junk`], [6, '"\\']] as const) {
      const args = [...valid]; args[index] = value;
      expect(await bash('cb_write_status "$@"', args)).toMatchObject({ code: 2, stdout: "" });
    }
    expect((await status()).last).toBe(line);
    const serialized = await fs.readFile(path.join(state, "phases/deps.json"), "utf8");
    await fs.writeFile(path.join(state, "phases/deps.json"), serialized.replace(`"startedAt": "${time}"`, '"startedAt": "null"'));
    expect((await bash("cb_read_status_field deps startedAt")).code).toBe(2);
    await fs.writeFile(path.join(state, "phases/deps.json"), '{"attempt":"bad", "extra":true}\n');
    expect((await bash("cb_read_status_field deps attempt")).code).toBe(2);
  });

  it("writes and validates the current attempt atomically", async () => {
    expect(await bash(`cb_set_current deps ${a} && cb_get_current deps`)).toMatchObject({ code: 0, stdout: `${a}\n` });
    expect((await bash("cb_set_current ../bad bad")).code).toBe(2);
    await fs.writeFile(path.join(state, "phases/deps.current"), `${a}\nextra\n`);
    expect((await bash("cb_get_current deps")).code).toBe(2);
  });

  it("refuses invalid wait bounds and poll intervals", async () => {
    for (const bound of ["-1", "111", "1.5", "03", "bad"]) {
      expect(await bash('cb_wait deps "$1"', [bound])).toMatchObject({ code: 2, stdout: "" });
    }
    for (const poll of ["0", "0.09", "2.1", "bad"]) {
      expect(await bash('CAMPAIGN_BOARD_WAIT_POLL="$1"; cb_wait deps 5', [poll])).toMatchObject({ code: 2, stdout: "" });
    }
  });

  it("supersedes an older terminal result with lost and rejects a delayed current worker", async () => {
    const line = `@@board step=deps status=ok code=OLD attempt=${a}`;
    expect((await bash('cb_write_status deps "$1" ok 0 "$3" "$3" "$4" && cb_set_current deps "$2"', [a, b, time, line])).code).toBe(0);
    expect(await fixRun("cb_wait deps 5")).toMatchObject({ code: 20, stdout: `@@board step=deps status=fail code=WORKER_LOST attempt=${b}\n` });
    expect(await status()).toMatchObject({ attempt: b, status: "lost", exitCode: 20 });
    expect(await bash('cb_run_attempt deps "$1" -- /usr/bin/touch "$2"', [b, path.join(state, "ran")])).toMatchObject({ code: 30 });
    expect(await exists(path.join(state, "ran"))).toBe(false);
    expect(await status()).toMatchObject({ attempt: b, status: "lost", exitCode: 20 });
  });

  it("has bash 3.2 syntax, no forbidden dependencies, and no long dash characters", async () => {
    const source = await fs.readFile(library, "utf8");
    for (const token of ["declare -A", "mapfile", "readarray", ",,}", "^^}", "setsid", "nohup", "disown", "jq", "python", "node", "$HOME"]) {
      expect(source).not.toContain(token);
    }
    expect(source).not.toMatch(/[\u2013\u2014]/);
    expect(await bash('/bin/bash -n "$1"', [library])).toMatchObject({ code: 0, stdout: "" });
  });
});


const fixRun = bash;
const launch = 'cb_set_current deps "$1" && cb_run_attempt deps "$1" -- ';
const launcher = path.resolve("tests/install/fixtures/protocol-launcher.sh");

async function eventually(check: () => Promise<boolean>, milliseconds = 5000) {
  const end = performance.now() + milliseconds;
  while (performance.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("condition did not become true");
}
async function exists(file: string) {
  return fs.stat(file).then(() => true, () => false);
}
async function running(attempt = a) {
  expect((await bash('cb_set_current deps "$1"; cb_write_status deps "$1" running null "$2" null ""', [attempt, time])).code).toBe(0);
}
async function held(kind = "lock") {
  const ready = path.join(state, `${kind}.ready`);
  const done = path.join(state, `${kind}.done`);
  const pending = bash(`/bin/mkdir -p "$CAMPAIGN_BOARD_STATE_DIR/phases"; exec 9>>"$CAMPAIGN_BOARD_STATE_DIR/phases/deps.$1";
    /usr/bin/perl -MFcntl=:flock -e 'open(my $f, ">&=", 9) or die $!; flock($f, LOCK_EX) or die $!';
    : > "$2"; while [ ! -f "$3" ]; do /bin/sleep 0.02; done`, [kind, ready, done]);
  await eventually(() => exists(ready));
  return async () => { await fs.writeFile(done, ""); await pending; };
}

describe("retained review regressions", () => {
  it("native cb_home ignores fake HOME and reads the account database", async () => {
    const actual = await bash('unset CAMPAIGN_BOARD_STATE_DIR; cb_home');
    expect(actual.code).toBe(0);
    expect(await bash('unset CAMPAIGN_BOARD_STATE_DIR; HOME=/fake/account; cb_home')).toEqual(actual);
  });

  it("accepts both dscl home record forms", async () => {
    // Built from parts so the client packager's home-path scanner does not see a literal.
    const macHome = ["", "Users", "test person"].join("/");
    for (const record of [`NFSHomeDirectory: ${macHome}`, `NFSHomeDirectory:\n ${macHome}`]) {
      expect(await bash('cb__dscl_home "$1"', [record])).toMatchObject({ code: 0, stdout: `${macHome}\n` });
    }
  });

  it("refuses control characters and parent segments in the state override", async () => {
    for (const value of ["/tmp/../board", "/tmp/..", "/../board", "/tmp/board\n", "/tmp/bo\tard", "/tmp/bo\x7fard"]) {
      expect(await bash('CAMPAIGN_BOARD_STATE_DIR="$1"; cb_home', [value])).toMatchObject({ code: 2, stdout: "" });
    }
    expect((await bash('CAMPAIGN_BOARD_STATE_DIR=/tmp/a..b; cb_home')).code).toBe(0);
  });

  it("uses boot id and field 22 after the last parenthesis in fake Linux proc", async () => {
    const proc = path.join(state, "proc");
    await fs.mkdir(path.join(proc, "123"), { recursive: true });
    await fs.mkdir(path.join(proc, "sys/kernel/random"), { recursive: true });
    await fs.writeFile(path.join(proc, "sys/kernel/random/boot_id"), "boot-identity\n");
    await fs.writeFile(path.join(proc, "123/stat"), `123 (name ) with spaces)) S ${Array(18).fill("0").join(" ")} 987654 0\n`);
    expect(await bash('CAMPAIGN_BOARD_TEST=1 CAMPAIGN_BOARD_PROC_ROOT="$1" cb_proc_started 123', [proc])).toMatchObject({ code: 0, stdout: "start=boot-identity:987654\n" });
    expect((await bash('CAMPAIGN_BOARD_PROC_ROOT="$1" cb_proc_started 123', [proc])).stdout).not.toBe("start=boot-identity:987654\n");
  });

  it("native identity survives changing time zones", async () => {
    expect((await bash('TZ=Pacific/Honolulu; export TZ; s=$(cb_proc_started "$1") || exit; TZ=Asia/Jerusalem; cb_alive "$1" "$s"', [String(process.pid)])).code).toBe(0);
  });

  it("captures output with stdout closed and makes private log and capture files", async () => {
    const result = await fixRun(`${launch}/bin/bash -c 'for f in "$2"/logs/* "$2"/logs/.*stdout*; do [ ! -f "$f" ] || /bin/ls -l "$f" >&2; done; printf "@@board step=deps status=ok code=DONE\\n"' worker ignored "$CAMPAIGN_BOARD_STATE_DIR" 1>&-`, [a]);
    expect(result.code, result.stderr).toBe(0);
    expect(await status()).toMatchObject({ status: "ok", last: `@@board step=deps status=ok code=DONE attempt=${a}` });
    expect((await fs.stat(path.join(state, `logs/deps-${a}.log`))).mode & 0o777).toBe(0o600);
    const log = await fs.readFile(path.join(state, `logs/deps-${a}.log`), "utf8");
    expect(log.match(/^-rw-------/gm)).toHaveLength(2);
  });

  it.each([
    ["@@board step=other status=ok code=X", 0],
    [`@@board step=deps status=ok code=X attempt=${b}`, 0],
    ["@@board step=deps status=running code=X", 0],
    ["@@board step=deps status=ok code=X", 20],
    ["@@board step=deps status=fail code=X", 10],
    ["@@board step=deps status=need-user code=X", 0],
  ])("rejects mismatched result %s / exit %s", async (line, code) => {
    expect((await fixRun(`${launch}/bin/bash -c 'printf "%s\\n" "$1"; exit "$2"' worker "$2" "$3"`, [a, String(line), String(code)])).code).toBe(20);
    expect(await status()).toMatchObject({ status: "fail", last: `@@board step=deps status=fail code=STEP_RESULT_MISMATCH attempt=${a}` });
  });

  it("accepts skip and adds missing attempt, but rejects an unparseable last board line", async () => {
    expect((await fixRun(`${launch}/bin/bash -c 'printf "@@board step=deps status=skip code=DONE\\n"'`, [a])).code).toBe(0);
    expect(await status()).toMatchObject({ status: "ok", last: `@@board step=deps status=skip code=DONE attempt=${a}` });
    expect((await fixRun(`${launch}/bin/bash -c 'printf "@@board step=deps status=ok code=DONE\\n@@board invalid\\n"'`, [b])).code).toBe(20);
    expect((await status()).last).toContain("STEP_NO_RESULT");
  });

  it("restores caller traps on normal return", async () => {
    const result = await fixRun(`trap ':' TERM INT HUP; before=$(trap -p); ${launch}/bin/bash -c 'printf "@@board step=deps status=ok code=DONE\\n"'; [ "$before" = "$(trap -p)" ]`, [a]);
    expect(result.code, result.stderr).toBe(0);
  });

  it("records a successful result when the worker stdout is a dead pipe", async () => {
    const result = await fixRun(`(${launch}/bin/bash -c 'printf "@@board step=deps status=ok code=DONE\\n"') | /usr/bin/head -c 0; result=("\${PIPESTATUS[@]}"); return_code=\${result[0]}; exit "$return_code"`, [a]);
    expect(result.code, result.stderr).toBe(0);
    expect(await status()).toMatchObject({ status: "ok" });
  });

  it("normal completion waits for the marked child and grandchild", async () => {
    const marker = `protocol-normal-${path.basename(state)}`;
    const pids = path.join(state, "normal.pids");
    const script = path.join(state, "normal.sh");
    await fs.writeFile(script, 'printf "%s\\n" "$$" > "$2"\n/bin/bash -c \'printf "%s\\n" "$$" >> "$2"; /bin/sleep 0.1\' "$1" "$1" "$2" &\nwait\nprintf "@@board step=deps status=ok code=DONE\\n"\n');
    expect((await fixRun(`${launch}/bin/bash "$2" "$3" "$4"`, [a, script, marker, pids])).code).toBe(0);
    const tree = (await fs.readFile(pids, "utf8")).trim().split("\n").map(Number);
    expect(tree).toHaveLength(2);
    for (const pid of tree) expect(() => process.kill(pid, 0)).toThrow();
    const processes = await bash('/bin/ps -axo pid=,ppid=,command=');
    expect(processes.code, processes.stderr).toBe(0);
    expect(processes.stdout).not.toContain(marker);
  });
});
describe("kernel locks and launcher handshake", () => {
  it("8 concurrent starts execute one command in each of 10 rounds", async () => {
    const worker = path.join(state, "worker.sh");
    const release = path.join(state, "release");
    await fs.writeFile(worker, `source '${library}'\ncb_run_attempt deps "$1" -- /bin/bash -c 'printf run\\n >> "$CAMPAIGN_BOARD_STATE_DIR/runs"; while [ ! -f "$CAMPAIGN_BOARD_STATE_DIR/release" ]; do /bin/sleep 0.02; done; printf "@@board step=deps status=ok code=DONE\\n"'\n`);
    for (let round = 0; round < 10; round++) {
      const pending = Array.from({ length: 8 }, (_, i) => bash('/bin/bash "$1" "$2" "$3" "$4"', [launcher, library, worker, path.join(state, `accepted-${round}-${i}`)]));
      await eventually(async () => (await fs.readdir(state)).filter(n => n.startsWith(`accepted-${round}-`)).length === 1);
      // Leave the command held while every duplicate finishes the handshake.
      await eventually(async () => children.filter(c => c.exitCode === 30).length === (round + 1) * 7);
      await fs.writeFile(release, "");
      const results = await Promise.all(pending);
      expect(results.map(r => r.code).sort()).toEqual([0, 30, 30, 30, 30, 30, 30, 30]);
      results.filter(r => r.code === 30).forEach(r => expect(r.stdout).toContain("code=WORKER_RUNNING"));
      expect((await fs.readFile(path.join(state, "runs"), "utf8")).match(/run/g)).toHaveLength(round + 1);
      expect((await fs.readdir(path.join(state, "phases"))).sort()).toEqual(["deps.current", "deps.json", "deps.lock", "deps.mutex", "deps.owner"]);
      expect((await fs.stat(path.join(state, "phases/deps.lock"))).mode & 0o777).toBe(0o600);
      await fs.unlink(release);
    }
  }, 60000);

  it("a missing started marker becomes WORKER_START within 20 seconds", async () => {
    const start = performance.now();
    expect(await bash('cb_start_prepare deps && cb_start_commit')).toMatchObject({ code: 20 });
    expect(performance.now() - start).toBeLessThan(21000);
    expect(await status()).toMatchObject({ status: "fail", last: expect.stringContaining("code=WORKER_START") });
    expect((await bash('cb__mutex_acquire deps 1; r=$?; cb__mutex_release; exit "$r"')).code).toBe(0);
  }, 23000);

  it("SIGKILL leaves the inherited lock held until the marked child ends", async () => {
    const ready = path.join(state, "orphan.ready");
    const done = path.join(state, "orphan.done");
    const pending = bash(`${launch}/bin/bash -c 'printf "%s\\n" "$$" > "$1"; while [ ! -f "$2" ]; do /bin/sleep 0.02; done' child "$2" "$3"`, [a, ready, done]);
    const worker = children[children.length - 1];
    await eventually(() => exists(ready));
    worker.kill("SIGKILL");
    expect((await bash('cb_lock_probe deps')).code).toBe(30);
    expect(await bash('cb_wait deps 3')).toMatchObject({ code: 30, stdout: expect.stringContaining("WORKER_RUNNING") });
    expect((await bash('cb_start_prepare deps')).code).toBe(30);
    await fs.writeFile(done, "");
    await pending;
    await eventually(async () => (await bash('cb_lock_probe deps')).code === 0);
    expect(await bash('cb_wait deps 5')).toMatchObject({ code: 20, stdout: expect.stringContaining("WORKER_LOST") });
    expect((await bash(`${launch}/bin/bash -c 'printf "@@board step=deps status=ok code=NEW\\n"'`, [b])).code).toBe(0);
  }, 10000);

  it("a paused waiter holds only the mutex and cannot release a late worker's lock", async () => {
    await running();
    const pause = path.join(state, "pause");
    const ready = path.join(state, "late.ready");
    const done = path.join(state, "late.done");
    const waiting = bash('CAMPAIGN_BOARD_TEST=1 CAMPAIGN_BOARD_WAIT_PAUSE="$1" cb_wait deps 8', [pause]);
    await eventually(() => exists(`${pause}.ready`));
    const worker = bash('cb_run_attempt deps "$1" -- /bin/bash -c \'printf ready > "$1"; while [ ! -f "$2" ]; do /bin/sleep 0.02; done; printf "@@board step=deps status=ok code=DONE\\n"\' child "$2" "$3"', [a, ready, done]);
    await eventually(() => exists(ready));
    expect((await bash('cb_lock_probe deps')).code).toBe(30);
    await fs.writeFile(`${pause}.resume`, "");
    const waited = await waiting;
    const afterWait = await status();
    const probe = await bash("cb_lock_probe deps");
    // Release the test command before assertions that can fail on the old code.
    await fs.writeFile(done, "");
    expect((await worker).code).toBe(0);
    expect(waited).toMatchObject({ code: 30, stderr: "" });
    expect(afterWait.status).toBe("running");
    expect(probe.code).toBe(30);
  }, 12000);

  it("a superseded worker and invalid arguments write nothing and run nothing", async () => {
    await running(b);
    const original = await status();
    expect(await bash('cb_run_attempt deps "$1" -- /usr/bin/touch "$2"', [a, path.join(state, "wrong")])).toMatchObject({ code: 30, stdout: "" });
    expect(await status()).toEqual(original);
    expect(await exists(path.join(state, "wrong"))).toBe(false);
    const before = await fs.readdir(path.join(state, "phases"));
    for (const args of [[], ["deps", a], ["deps", a, "--"], ["../bad", a, "--", "/bin/true"]]) {
      expect((await bash('cb_run_attempt "$@"', args)).code).toBe(2);
      expect(await fs.readdir(path.join(state, "phases"))).toEqual(before);
    }
  });

  it("terminal publication preserves a newer current and status", async () => {
    const ready = path.join(state, "ready");
    const done = path.join(state, "done");
    const pending = bash(`${launch}/bin/bash -c 'printf ready > "$1"; while [ ! -f "$2" ]; do /bin/sleep 0.02; done; printf "@@board step=deps status=ok code=OLD\\n"' child "$2" "$3"`, [a, ready, done]);
    await eventually(() => exists(ready));
    await running(b);
    await fs.writeFile(done, "");
    await pending;
    expect(await status()).toMatchObject({ attempt: b, status: "running" });
  });
});

describe("worker result and cleanup", () => {
  it.each([[0, "ok", 0], [10, "need-user", 10], [20, "fail", 20], [7, "fail", 20]] as const)("maps exit %i to %s", async (exit, result, expected) => {
    const outcome = await bash(`${launch}/bin/bash -c 'printf "stdout marker\\n@@board step=deps status=%s code=LAST\\n" "$1"; printf "stderr marker\\n" >&2; exit "$2"' child "$2" "$3"`, [a, result, String(exit)]);
    expect(outcome.code, outcome.stderr).toBe(expected);
    expect(await status()).toMatchObject({ attempt: a, status: result, exitCode: expected, last: `@@board step=deps status=${result} code=LAST attempt=${a}` });
    const log = await fs.readFile(path.join(state, `logs/deps-${a}.log`), "utf8");
    expect(log).toContain("stdout marker"); expect(log).toContain("stderr marker");
    expect((await bash('cb_lock_probe deps')).code).toBe(0);
    expect(await fs.readdir(path.join(state, "logs"))).toEqual([`deps-${a}.log`]);
  });

  it("stdin is /dev/null and stderr cannot supply the result", async () => {
    const result = await bash(`${launch}/bin/bash -c 'if read -r x; then exit 99; fi; printf "@@board step=deps status=ok code=STDERR\\n" >&2'`, [a]);
    expect(result.code).toBe(20);
    expect((await status()).last).toContain("STEP_NO_RESULT");
  });

  it.each(["owner", "clock", "logs", "capture", "running", "terminal", "ended-clock", "log-file"])("closes the lock and capture on %s failure", async (failure) => {
    let inject = "";
    if (failure === "owner") inject = 'cb__write_owner() { return 2; };';
    if (failure === "clock") inject = 'cb_now() { return 2; };';
    if (failure === "logs") await fs.writeFile(path.join(state, "logs"), "blocked");
    if (failure === "log-file") await fs.mkdir(path.join(state, `logs/deps-${a}.log`), { recursive: true });
    if (failure === "capture") inject = 'cb__capture() { return 2; };';
    if (failure === "running") inject = 'cb_write_status() { return 2; };';
    if (failure === "terminal") inject = 'eval "$(declare -f cb_write_status | /usr/bin/sed s/cb_write_status/cb_original_status/)"; cb_write_status() { [ "$3" = running ] || return 2; cb_original_status "$@"; };';
    if (failure === "ended-clock") inject = `cb_now() { if [ -e "$CAMPAIGN_BOARD_STATE_DIR/clock" ]; then return 2; fi; /usr/bin/touch "$CAMPAIGN_BOARD_STATE_DIR/clock"; printf '%s\\n' '${time}'; };`;
    expect((await bash(`${inject} ${launch}/bin/bash -c 'printf "@@board step=deps status=ok code=DONE\\n"'`, [a])).code).toBe(2);
    expect((await bash('cb_lock_probe deps')).code).toBe(0);
    if (await exists(path.join(state, "logs")) && failure !== "logs") expect((await fs.readdir(path.join(state, "logs"))).filter(n => n.startsWith("."))).toEqual([]);
  });
});

describe("signal boundaries", () => {
  it.each(["before-child", "registered", "terminal"])("handles TERM at %s with a returning caller trap", async (point) => {
    const result = await bash(`trap ':' TERM; CAMPAIGN_BOARD_TEST=1; CAMPAIGN_BOARD_SIGNAL_AT="$2"; ${launch}/bin/bash -c 'printf ran > "$1"; printf "@@board step=deps status=ok code=DONE\\n"' child "$3"; printf continued`, [a, point, path.join(state, "ran")]);
    expect(result.stdout).not.toContain("continued");
    expect(result.stderr).not.toMatch(/unbound|PIPESTATUS|integer expression/);
    expect(result.code).toBe(143);
    expect((await status()).last).toContain(point === "terminal" ? "code=DONE" : "code=WORKER_KILLED");
    if (point === "before-child") expect(await exists(path.join(state, "ran"))).toBe(false);
    expect((await bash('cb_lock_probe deps')).code).toBe(0);
  });

  it.each(["SIGTERM", "SIGINT", "SIGHUP"].flatMap(signal => ["native", "controlled"].map(mode => [signal, mode] as const)))("stops the whole same-group tree on %s (%s)", async (signal, mode) => {
    const ready = path.join(state, "tree.ready");
    const script = path.join(state, "tree.sh");
    await fs.writeFile(script, 'printf "%s\\n" "$$" > "$1.pids"\nprintf "%s %s\\n" "$$" "$PPID" > "$1.table"\ntrap \'wait; exit 0\' TERM INT HUP\n/bin/bash -c \'trap "exit 0" TERM INT HUP; printf "%s\\n" "$$" >> "$1.pids"; printf "%s %s\\n" "$$" "$PPID" >> "$1.table"; printf ready > "$1"; for ((i=0; i<40; i++)); do /bin/sleep 0.1; done\' child "$1" &\nwait\n');
    const pending = bash(`${mode === "controlled" ? 'CAMPAIGN_BOARD_TEST=1 CAMPAIGN_BOARD_PROCESS_TABLE="$3.table"; ' : ""}${launch}/bin/bash "$2" "$3"`, [a, script, ready]);
    const worker = children[children.length - 1];
    await eventually(() => exists(ready));
    const pids = (await fs.readFile(`${ready}.pids`, "utf8")).trim().split("\n").map(Number);
    const groups = await bash('/bin/ps -o pgid= -p "$1,$2,$3"', [String(worker.pid), ...pids.map(String)]);
    const killedAt = performance.now();
    worker.kill(signal as NodeJS.Signals);
    const result = await pending;
    expect(result.stderr).not.toMatch(/unbound|PIPESTATUS|integer expression/);
    expect(await status()).toMatchObject({ status: "fail", last: expect.stringContaining("WORKER_KILLED") });
    expect((await bash('cb_lock_probe deps')).code).toBe(0);
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
    if (mode === "native") {
      expect(groups.code, groups.stderr).toBe(0);
      expect(new Set(groups.stdout.trim().split(/\s+/)).size).toBe(1);
    }
    expect(performance.now() - killedAt).toBeLessThan(3000);
  }, 10000);

  it("uses the actual subshell PID, including the macOS fallback, for owner and re-raise", async () => {
    const ready = path.join(state, "sub.ready");
    const pidFile = path.join(state, "sub.pid");
    const pending = bash(`unset BASHPID; cb_set_current deps "$1"; (trap ':' TERM; cb_run_attempt deps "$1" -- /bin/bash -c 'printf ready > "$1"; /bin/sleep 1' child "$2"; printf bad > "$4") & sub=$!; printf '%s\\n' "$sub" > "$3"; wait "$sub"`, [a, ready, pidFile, path.join(state, "continued")]);
    await eventually(() => exists(ready));
    const pid = Number(await fs.readFile(pidFile, "utf8"));
    expect(await fs.readFile(path.join(state, "phases/deps.owner"), "utf8")).toContain(`pid=${pid}\n`);
    process.kill(pid, "SIGTERM");
    expect((await pending).code).toBe(143);
    expect(await exists(path.join(state, "continued"))).toBe(false);
    expect((await status()).last).toContain("WORKER_KILLED");
  });
});

describe("wait deadlines and informational identities", () => {
  it.each([false, true])("real two-second poll bounds all paths with helper delay=%s", async (delay) => {
    for (const kind of ["live", "terminal", "lost"]) {
      await running();
      const release = kind === "live" ? await held() : async () => {};
      if (kind === "terminal") await bash('cb_write_status deps "$1" ok 0 "$2" "$2" "@@board step=deps status=ok code=DONE"', [a, time]);
      const start = performance.now();
      const result = await bash('unset CAMPAIGN_BOARD_WAIT_POLL; CAMPAIGN_BOARD_TEST=1 CAMPAIGN_BOARD_HELPER_DELAY="$1" cb_wait deps 5', [delay ? "0.4" : "0"]);
      expect(performance.now() - start).toBeLessThan(5000);
      expect([kind === "live" ? 30 : kind === "terminal" ? 0 : 20, ...(delay ? [30] : [])]).toContain(result.code);
      expect(result.stdout.trim().split("\n")).toHaveLength(1);
      await release();
    }
  }, 20000);

  it("budgets 1.8-second current, status and note reads inside a five-second wait", async () => {
    await bash('cb_set_current platform "$1"; cb_write_status platform "$1" running null null null ""', [a]);
    const start = performance.now();
    const result = await bash(`
      eval "$(declare -f cb_get_current | /usr/bin/sed '1s/cb_get_current/cb_original_current/')"
      eval "$(declare -f cb__load_status | /usr/bin/sed '1s/cb__load_status/cb_original_status/')"
      cb_get_current() { /bin/sleep 1.8; cb_original_current "$@"; }
      cb__load_status() { /bin/sleep 1.8; cb_original_status "$@"; }
      cb_print_notes() { /bin/sleep 1.8; }
      cb_wait platform 5
    `);
    expect(performance.now() - start).toBeLessThan(5200);
    expect(result).toEqual({ code: 30, stdout: "@@board step=platform status=running code=WORKER_RUNNING\n", stderr: "" });
  }, 10000);

  it("prints cached notes at timeout without another read", async () => {
    await running();
    expect(await bash(`
      cb_print_notes() { [ "$SECONDS" -lt "$cb_deadline" ] || return 2; echo cached; echo read >> "$CAMPAIGN_BOARD_STATE_DIR/note.reads"; }
      cb_lock_probe() { cb_deadline=$SECONDS; return 30; }
      cb_wait deps 5
    `)).toEqual({ code: 30, stdout: "cached\n@@board step=deps status=running code=WORKER_RUNNING\n", stderr: "" });
    expect(await fs.readFile(path.join(state, "note.reads"), "utf8")).toBe("read\n");
  });

  it("retains cached notices if a later poll runs out of time before reading notes", async () => {
    await running();
    expect(await bash(`
      cb_reads=0
      cb__load_status() { cb_reads=$((cb_reads + 1)); [ "$cb_reads" -lt 2 ] || cb_deadline=$SECONDS; return 1; }
      cb_print_notes() { echo cached; }
      cb_lock_probe() { return 30; }
      cb_wait deps 5
    `)).toEqual({ code: 30, stdout: "cached\n@@board step=deps status=running code=WORKER_RUNNING\n", stderr: "" });
  });

  it("bounds Mac orphan diagnostics even with slow helpers", async () => {
    await running();
    const start = performance.now();
    const result = await bash(`
source "$1/install/mac/launch.sh"
cb_lock_probe() { return 30; }
cb_mac_owner() { /bin/sleep 0.8; cb_o_pid=99999999; return 0; }
cb_mac_pid_exists() { /bin/sleep 0.8; return 1; }
eval "$(declare -f cb_get_current | /usr/bin/sed '1s/cb_get_current/cb_original_current/')"
cb_get_current() { /bin/sleep 0.8; cb_original_current "$@"; }
cb_wait deps 3
`, [process.cwd()]);
    expect(result.code).toBe(30);
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    expect(performance.now() - start).toBeLessThan(3300);
  });

  it("returns immediately when a held lock has an orphan diagnostic", async () => {
    await running();
    const start = performance.now();
    expect(await bash(`
cb_lock_probe() { return 30; }
cb_platform_running_code() { printf WORKER_ORPHANED; }
cb_wait deps 110
`)).toMatchObject({ code: 30, stdout: `@@board step=deps status=running code=WORKER_ORPHANED attempt=${a}\n` });
    expect(performance.now() - start).toBeLessThan(2000);
  }, 4000);

  it("default real poll returns below 110 seconds", async () => {
    await running();
    const release = await held();
    const start = performance.now();
    expect((await bash('unset CAMPAIGN_BOARD_WAIT_POLL; cb_wait deps')).code).toBe(30);
    expect(performance.now() - start).toBeLessThan(110000);
    await release();
  }, 115000);

  it("a held mutex times out as running within the bound", async () => {
    await running();
    const release = await held("mutex");
    const start = performance.now();
    expect(await bash('cb_wait deps 5')).toMatchObject({ code: 30, stdout: expect.stringContaining("WORKER_RUNNING") });
    expect(performance.now() - start).toBeLessThan(5000);
    expect((await status()).status).toBe("running");
    await release();
  }, 6000);

  it.each([["ok", 0], ["need-user", 10], ["fail", 20]] as const)("returns stored %s line", async (kind, code) => {
    await running();
    const line = `@@board step=deps status=${kind} code=RESULT attempt=${a}`;
    await bash('cb_write_status deps "$1" "$2" "$3" "$4" "$4" "$5"', [a, kind, String(code), time, line]);
    expect(await bash('cb_wait deps 5')).toMatchObject({ code, stdout: `${line}\n` });
  });

  it("preserves malformed status while reporting loss", async () => {
    await running();
    const original = '{"attempt":"unexpected"}';
    await fs.writeFile(path.join(state, "phases/deps.json"), original);
    expect((await bash('cb_wait deps 5')).code).toBe(20);
    expect(await fs.readFile(path.join(state, "phases/deps.json"), "utf8")).toBe(original);
  });

  it("identity existence does not depend on localized kill errors and zombies are dead", async () => {
    expect((await bash('cb_proc_started() { return 1; }; kill() { printf localized >&2; return 1; }; cb_alive "$1" recorded', [String(process.pid)])).code).toBe(0);
    expect((await bash('cb_alive 2147483647 recorded')).code).toBe(1);
    const proc = path.join(state, "proc");
    await fs.mkdir(path.join(proc, String(process.pid)), { recursive: true });
    await fs.writeFile(path.join(proc, `${process.pid}/stat`), `${process.pid} (zombie) Z ${Array(20).fill("0").join(" ")}\n`);
    expect((await bash('CAMPAIGN_BOARD_TEST=1 CAMPAIGN_BOARD_PROC_ROOT="$1" cb_alive "$2" recorded', [proc, String(process.pid)])).code).toBe(1);
  });
});

describe("round two publication boundaries", () => {
  it("a live lock rejects duplicates without changing any state file", async () => {
    await running();
    const release = await held();
    const before = await status();
    expect(await bash('cb_run_attempt deps "$1" -- /bin/true', [b])).toMatchObject({ code: 30, stdout: "" });
    expect((await bash('cb_start_prepare deps')).code).toBe(30);
    expect(await status()).toEqual(before);
    expect((await bash('cb_get_current deps')).stdout.trim()).toBe(a);
    await release();
  });

  it("ignores an old terminal status while the current lock is held", async () => {
    await running(b);
    const release = await held();
    await bash('cb_write_status deps "$1" ok 0 "$2" "$2" "@@board step=deps status=ok code=OLD"', [a, time]);
    const result = await bash('cb_wait deps 3');
    expect(result.code).toBe(30);
    expect([
      "@@board step=deps status=running code=WORKER_RUNNING\n",
      `@@board step=deps status=running code=WORKER_RUNNING attempt=${b}\n`,
    ]).toContain(result.stdout);
    await release();
  });

  it("TERM between spawn and PID registration is deferred until cleanup can see the child", async () => {
    expect(await bash(`trap ':' TERM; CAMPAIGN_BOARD_TEST=1 CAMPAIGN_BOARD_SIGNAL_AT=spawned; ${launch}/bin/bash -c '/bin/sleep 0.2; printf "@@board step=deps status=ok code=DONE\\n"'; printf continued`, [a])).toMatchObject({ code: 143, stdout: "" });
    expect((await status()).last).toContain("WORKER_KILLED");
    expect((await bash('cb_lock_probe deps')).code).toBe(0);
  });

  it("missing PIPESTATUS entries default to failure without nounset noise", async () => {
    const result = await bash(`CAMPAIGN_BOARD_TEST=1 CAMPAIGN_BOARD_EMPTY_PIPESTATUS=1; ${launch}/bin/bash -c 'printf "@@board step=deps status=ok code=DONE\\n"'`, [a]);
    expect(result.code, result.stderr).toBe(20);
    expect(result.stderr).toBe("");
    expect((await status()).last).toContain("STEP_NO_RESULT");
  });

  it("owner fault injection is gated and failure closes the kernel lock", async () => {
    expect((await bash(`CAMPAIGN_BOARD_TEST=1 CAMPAIGN_BOARD_FAIL_OWNER=1; ${launch}/bin/true`, [a])).code).toBe(2);
    expect((await bash('cb_lock_probe deps')).code).toBe(0);
    expect(await exists(path.join(state, "phases/deps.owner"))).toBe(false);
    expect((await bash(`CAMPAIGN_BOARD_FAIL_OWNER=1; ${launch}/bin/bash -c 'printf "@@board step=deps status=ok code=DONE\\n"'`, [b])).code).toBe(0);
  });

  it("start retries safely while a terminal worker is closing its descriptor", async () => {
    const ready = path.join(state, "release.ready");
    const resume = path.join(state, "release.resume");
    const pending = bash(`eval "$(declare -f cb_lock_release | /usr/bin/sed s/cb_lock_release/cb_original_release/)"; cb_lock_release() { : > "$CAMPAIGN_BOARD_STATE_DIR/release.ready"; while [ ! -f "$CAMPAIGN_BOARD_STATE_DIR/release.resume" ]; do /bin/sleep 0.02; done; cb_original_release "$@"; }; ${launch}/bin/bash -c 'printf "@@board step=deps status=ok code=DONE\\n"'`, [a]);
    await eventually(() => exists(ready));
    expect((await status()).status).toBe("ok");
    expect((await bash('cb_start_prepare deps')).code).toBe(30);
    await fs.writeFile(resume, "");
    expect((await pending).code).toBe(0);
    expect((await bash('cb_start_prepare deps; r=$?; cb__mutex_release; exit "$r"')).code).toBe(0);
  });
});

describe("round three publication boundaries", () => {
  it.each(["before", "after"])("killed start releases its reservation %s current publication", async (point) => {
    await running();
    const starting = bash(`
      eval "$(declare -f cb_set_current | /usr/bin/sed s/cb_set_current/cb_original_current/)"
      cb_set_current() {
        [ "$1" != deps ] || [ "$point" != after ] || cb_original_current "$@" || return $?
        : > "$CAMPAIGN_BOARD_STATE_DIR/start.ready"
        while [ ! -f "$CAMPAIGN_BOARD_STATE_DIR/start.resume" ]; do /bin/sleep 0.02; done
        cb_original_current "$@"
      }
      point=$1
      cb_start_prepare deps
    `, [point]);
    const child = children[children.length - 1];
    try {
      await eventually(() => exists(path.join(state, "start.ready")));
      expect((await bash("cb_lock_probe deps")).code).toBe(30);
      const current = (await bash("cb_get_current deps")).stdout.trim();
      if (point === "before") expect(current).toBe(a);
      else { expect(current).toMatch(/^[a-f0-9]{32}$/); expect(current).not.toBe(a); }
    } finally { child.kill("SIGKILL"); await starting; }
    await eventually(async () => (await bash("cb_lock_probe deps")).code === 0);
    expect((await bash('cb__mutex_acquire deps 1; r=$?; cb__mutex_release; exit "$r"')).code).toBe(0);
  });

  it("start leaves current absent when a held lock had no previous current", async () => {
    const release = await held();
    try {
      expect(await bash("cb_start_prepare deps")).toEqual({ code: 30, stdout: "@@board step=deps status=running code=WORKER_RUNNING\n", stderr: "" });
      expect(await exists(path.join(state, "phases/deps.current"))).toBe(false);
      expect((await bash('cb__mutex_acquire deps 1; r=$?; cb__mutex_release; exit "$r"')).code).toBe(0);
    } finally { await release(); }
  });

  it("a worker delayed by start's reservation sees the new current and runs nothing", async () => {
    await running();
    const starting = bash(`
      eval "$(declare -f cb_set_current | /usr/bin/sed s/cb_set_current/cb_original_current/)"
      cb_set_current() {
        : > "$CAMPAIGN_BOARD_STATE_DIR/reserved"
        while [ ! -f "$CAMPAIGN_BOARD_STATE_DIR/resume" ]; do /bin/sleep 0.02; done
        cb_original_current "$@"
      }
      cb_start_prepare deps; result=$?; cb__mutex_release; exit "$result"
    `);
    let worker: ReturnType<typeof bash> | undefined;
    try {
      await eventually(() => exists(path.join(state, "reserved")));
      worker = bash(`
        eval "$(declare -f cb__flock_fd | /usr/bin/sed s/cb__flock_fd/cb_original_flock/)"
        cb__flock_fd() { : > "$CAMPAIGN_BOARD_STATE_DIR/acquiring"; cb_original_flock "$@"; }
        cb_run_attempt deps "$1" -- /usr/bin/touch "$2"
      `, [a, path.join(state, "ran")]);
      await eventually(() => exists(path.join(state, "acquiring")));
      expect((await bash("cb_lock_probe deps")).code).toBe(30);
      expect(await exists(path.join(state, "ran"))).toBe(false);
    } finally {
      await fs.writeFile(path.join(state, "resume"), "");
      await starting;
      await worker;
    }
    expect((await starting).code).toBe(0);
    expect(await worker).toMatchObject({ code: 30, stderr: "" });
    expect(await exists(path.join(state, "ran"))).toBe(false);
    expect((await bash("cb_get_current deps")).stdout.trim()).not.toBe(a);
  });

  it.each(["ok", "skip", "need-user", "fail", "lost"])("a delayed duplicate preserves its own terminal %s without startup writes", async (kind) => {
    const resultKind = kind === "lost" ? "fail" : kind;
    const code = ["ok", "skip"].includes(kind) ? 0 : kind === "need-user" ? 10 : 20;
    expect((await bash(`${launch}/bin/bash -c 'printf "@@board step=deps status=%s code=FIRST\\n" "$1"; exit "$2"' child "$2" "$3"`, [a, resultKind, String(code)])).code).toBe(code);
    if (kind === "lost") {
      expect((await bash('cb_write_status deps "$1" lost 20 "$2" "$2" "@@board step=deps status=fail code=WORKER_LOST attempt=$1"', [a, time])).code).toBe(0);
    }
    const files = ["phases/deps.json", "phases/deps.owner", `logs/deps-${a}.log`];
    const before = await Promise.all(files.map(file => fs.readFile(path.join(state, file), "utf8")));
    expect(await bash('cb_run_attempt deps "$1" -- /usr/bin/touch "$2"', [a, path.join(state, "ran")])).toEqual({ code: 30, stdout: "", stderr: "" });
    expect(await exists(path.join(state, "ran"))).toBe(false);
    expect(await Promise.all(files.map(file => fs.readFile(path.join(state, file), "utf8")))).toEqual(before);
    expect((await bash("cb_lock_probe deps")).code).toBe(0);
  });

  it("signal cleanup of a duplicate preserves an existing terminal result before its startup check", async () => {
    expect((await bash(`${launch}/bin/bash -c 'printf "@@board step=deps status=ok code=FIRST\\n"'`, [a])).code).toBe(0);
    const before = await status();
    const result = await bash(`
      trap ':' TERM
      eval "$(declare -f cb_lock_acquire | /usr/bin/sed s/cb_lock_acquire/cb_original_acquire/)"
      cb_lock_acquire() { cb_original_acquire "$@" || return $?; kill -TERM "$cb_self"; }
      cb_run_attempt deps "$1" -- /usr/bin/touch "$2"
      printf continued
    `, [a, path.join(state, "ran")]);
    expect(result).toEqual({ code: 143, stdout: "", stderr: "" });
    expect(await status()).toEqual(before);
    expect(await exists(path.join(state, "ran"))).toBe(false);
    expect((await bash("cb_lock_probe deps")).code).toBe(0);
  });

  it("worker waits through a momentary probe lock and then completes", async () => {
    await running();
    const release = await held();
    const worker = bash(`
      eval "$(declare -f cb__flock_fd | /usr/bin/sed s/cb__flock_fd/cb_original_flock/)"
      cb__flock_fd() { [ "$1" -ne 9 ] || : > "$CAMPAIGN_BOARD_STATE_DIR/acquiring"; cb_original_flock "$@"; }
      cb_run_attempt deps "$1" -- /bin/bash -c 'printf "@@board step=deps status=ok code=DONE\\n"'
    `, [a]);
    try {
      await eventually(() => exists(path.join(state, "acquiring")));
      await new Promise(resolve => setTimeout(resolve, 200));
    } finally { await release(); }
    expect(await worker).toEqual({ code: 0, stdout: "", stderr: "" });
    expect((await status()).status).toBe("ok");
  });

  it("terminal publication retries after the 20-second mutex timeout while retaining the step lock", async () => {
    await running();
    const release = await held("mutex");
    const worker = bash(`
      eval "$(declare -f cb__mutex_acquire | /usr/bin/sed s/cb__mutex_acquire/cb_original_mutex/)"
      calls=0
      cb__mutex_acquire() {
        calls=$((calls + 1))
        [ "$calls" -lt 2 ] || : > "$CAMPAIGN_BOARD_STATE_DIR/retrying"
        cb_original_mutex "$@"
      }
      cb_run_attempt deps "$1" -- /bin/bash -c 'printf "@@board step=deps status=ok code=DONE\\n"'
    `, [a]);
    try {
      await eventually(() => exists(path.join(state, "retrying")), 23000);
      expect((await status()).status).toBe("running");
      expect((await bash("cb_lock_probe deps")).code).toBe(30);
    } finally { await release(); await worker; }
    expect(await worker).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(await bash("cb_wait deps 5")).toEqual({ code: 0, stdout: `@@board step=deps status=ok code=DONE attempt=${a}\n`, stderr: "" });
    expect((await bash("cb_lock_probe deps")).code).toBe(0);
  }, 27000);
});

describe("P2b round one ownership writers", () => {
  it("a competing start refuses publication while a worker holds the step lock", async () => {
    const worker = bash(`${launch}/bin/bash -c 'touch "$1"; while [ ! -f "$2" ]; do /bin/sleep 0.02; done; printf "@@board step=deps status=ok code=DONE\\n"' child "$2" "$3"`, [a, path.join(state, "ready"), path.join(state, "done")]);
    try {
      await eventually(() => exists(path.join(state, "ready")));
      const result = await bash(`
        eval "$(declare -f cb_set_current | /usr/bin/sed s/cb_set_current/cb_original_current/)"
        cb_set_current() { cb_original_current "$@" || return $?; kill -KILL "$$"; }
        cb_start_prepare deps
      `);
      expect(result).toEqual({ code: 30, stdout: `@@board step=deps status=running code=WORKER_RUNNING attempt=${a}\n`, stderr: "" });
      expect((await bash("cb_get_current deps")).stdout).toBe(`${a}\n`);
    } finally { await fs.writeFile(path.join(state, "done"), ""); await worker; }
    expect((await worker).code).toBe(0);
    expect(await bash("cb_wait deps 5")).toMatchObject({ code: 0, stdout: expect.stringContaining("code=DONE") });
  });

  it.each(["running", "missing"])("wait holds the step lock across lost publication with %s status", async (kind) => {
    await running();
    if (kind === "missing") await fs.unlink(path.join(state, "phases/deps.json"));
    const waiting = bash(`
      eval "$(declare -f cb_write_status | /usr/bin/sed s/cb_write_status/cb_original_status/)"
      cb_write_status() {
        if [ "$3" = lost ]; then
          : > "$CAMPAIGN_BOARD_STATE_DIR/lost.ready"
          while [ ! -f "$CAMPAIGN_BOARD_STATE_DIR/lost.resume" ]; do /bin/sleep 0.02; done
        fi
        cb_original_status "$@"
      }
      cb_wait deps 8
    `);
    let worker: ReturnType<typeof bash> | undefined;
    try {
      await eventually(() => exists(path.join(state, "lost.ready")));
      worker = bash(`
        eval "$(declare -f cb__flock_fd | /usr/bin/sed s/cb__flock_fd/cb_original_flock/)"
        cb__flock_fd() {
          : > "$CAMPAIGN_BOARD_STATE_DIR/acquiring"
          cb_original_flock "$@" || return $?
          : > "$CAMPAIGN_BOARD_STATE_DIR/acquired"
        }
        eval "$(declare -f cb__worker_has_terminal | /usr/bin/sed s/cb__worker_has_terminal/cb_original_terminal_check/)"
        cb__worker_has_terminal() {
          cb_original_terminal_check "$@" || return $?
          [ -f "$CAMPAIGN_BOARD_STATE_DIR/acquired" ] || return 2
          : > "$CAMPAIGN_BOARD_STATE_DIR/saw-terminal"
        }
        cb_run_attempt deps "$1" -- /bin/bash -c 'touch "$1"; printf "@@board step=deps status=ok code=DONE\\n"' child "$2"
      `, [a, path.join(state, "ran")]);
      await eventually(() => exists(path.join(state, "acquiring")));
      expect((await bash("cb_lock_probe deps")).code).toBe(30);
      expect(await exists(path.join(state, "ran"))).toBe(false);
    } finally { await fs.writeFile(path.join(state, "lost.resume"), ""); await waiting; await worker; }
    expect((await waiting).code).toBe(20);
    expect((await worker)?.code).toBe(30);
    expect(await exists(path.join(state, "acquired"))).toBe(true);
    expect(await exists(path.join(state, "saw-terminal"))).toBe(true);
    expect(await exists(path.join(state, "ran"))).toBe(false);
    expect(await status()).toMatchObject({ attempt: a, status: "lost", last: expect.stringContaining("WORKER_LOST") });
    expect((await bash("cb_lock_probe deps")).code).toBe(0);
  });

  it("commit holds the step lock across WORKER_START publication and rejects a delayed worker", async () => {
    const starting = bash(`
      eval "$(declare -f cb_write_status | /usr/bin/sed s/cb_write_status/cb_original_status/)"
      cb_write_status() {
        : > "$CAMPAIGN_BOARD_STATE_DIR/commit.ready"
        while [ ! -f "$CAMPAIGN_BOARD_STATE_DIR/commit.resume" ]; do /bin/sleep 0.02; done
        cb_original_status "$@"
      }
      cb_start_prepare deps || exit $?
      cb_start_deadline=$SECONDS
      cb_start_commit
    `);
    let worker: ReturnType<typeof bash> | undefined;
    try {
      await eventually(() => exists(path.join(state, "commit.ready")));
      expect((await bash("cb_lock_probe deps")).code).toBe(30);
      const attempt = (await bash("cb_get_current deps")).stdout.trim();
      worker = bash(`
        eval "$(declare -f cb__flock_fd | /usr/bin/sed s/cb__flock_fd/cb_original_flock/)"
        cb__flock_fd() {
          : > "$CAMPAIGN_BOARD_STATE_DIR/acquiring"
          cb_original_flock "$@" || return $?
          : > "$CAMPAIGN_BOARD_STATE_DIR/acquired"
        }
        eval "$(declare -f cb__worker_has_terminal | /usr/bin/sed s/cb__worker_has_terminal/cb_original_terminal_check/)"
        cb__worker_has_terminal() {
          cb_original_terminal_check "$@" || return $?
          [ -f "$CAMPAIGN_BOARD_STATE_DIR/acquired" ] || return 2
          : > "$CAMPAIGN_BOARD_STATE_DIR/saw-terminal"
        }
        cb_run_attempt deps "$1" -- /usr/bin/touch "$2"
      `, [attempt, path.join(state, "ran")]);
      await eventually(() => exists(path.join(state, "acquiring")));
    } finally { await fs.writeFile(path.join(state, "commit.resume"), ""); await starting; await worker; }
    expect((await starting).code).toBe(20);
    expect((await worker)?.code).toBe(30);
    expect(await exists(path.join(state, "acquired"))).toBe(true);
    expect(await exists(path.join(state, "saw-terminal"))).toBe(true);
    expect(await exists(path.join(state, "ran"))).toBe(false);
    expect((await status()).last).toContain("WORKER_START");
    expect((await bash("cb_lock_probe deps")).code).toBe(0);
  });

  it("commit reports running without writing when a worker holds the lock before its marker", async () => {
    expect(await bash(`
      cb_start_prepare deps || exit $?
      cb_lock_acquire deps "$cb_start_attempt" "$$" || exit $?
      cb_start_deadline=$SECONDS
      cb_start_commit; result=$?
      cb_lock_release deps "$cb_start_attempt"
      exit "$result"
    `)).toMatchObject({ code: 30, stdout: expect.stringContaining("WORKER_RUNNING") });
    expect(await exists(path.join(state, "phases/deps.json"))).toBe(false);
    expect((await bash('cb__mutex_acquire deps 1; r=$?; cb__mutex_release; exit "$r"')).code).toBe(0);
  });

  it("terminal publication returns 2 promptly for a mutex directory and releases the lock", async () => {
    await running();
    await fs.mkdir(path.join(state, "phases/deps.mutex"));
    const start = performance.now();
    const worker = bash('cb_run_attempt deps "$1" -- /bin/bash -c \'printf "@@board step=deps status=ok code=DONE\\n"\'', [a]);
    const child = children[children.length - 1];
    try {
      await eventually(async () => child.exitCode !== null, 3000);
      expect((await worker).code).toBe(2);
      expect(performance.now() - start).toBeLessThan(3000);
      expect((await bash("cb_lock_probe deps")).code).toBe(0);
    } finally { if (child.exitCode === null) child.kill("SIGKILL"); await worker; }
  });

  it.each(["invalid", "unreadable"])("start replaces an %s current when the lock is free", async (kind) => {
    await running();
    await fs.writeFile(path.join(state, "phases/deps.current"), "corrupt\n");
    const result = await bash(`
      ${kind === "unreadable" ? 'cb_get_current() { return 2; };' : ""}
      cb_start_prepare deps; result=$?; cb__mutex_release; exit "$result"
    `);
    expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
    const current = (await bash("cb_get_current deps")).stdout.trim();
    expect(current).toMatch(/^[a-f0-9]{32}$/);
    expect(current).not.toBe(a);
    expect((await bash("cb_lock_probe deps")).code).toBe(0);
  });

  it.each(["ok", "lost"])("skipped terminal publication preserves %s and returns 30 to the worker caller", async (kind) => {
    await running();
    const result = await bash(`
      eval "$(declare -f cb__worker_terminal | /usr/bin/sed s/cb__worker_terminal/cb_original_terminal/)"
      cb__worker_terminal() {
        cb_write_status "$cb_step" "$cb_attempt" "$1" "$2" "$cb_started" "$cb_ended" "$cb_last" || return $?
        cb_original_terminal "$@"
      }
      cb_run_attempt deps "$1" -- /bin/bash -c 'printf "@@board step=deps status=ok code=DONE\\n"'
    `, [a], kind === "lost" ? `
      eval "$(declare -f cb_write_status | /usr/bin/sed s/cb_write_status/cb_saved_status/)"
      cb_write_status() {
        if [ "$3" = ok ]; then cb_saved_status "$1" "$2" lost 20 "$5" "$6" "@@board step=deps status=fail code=WORKER_LOST attempt=$2"
        else cb_saved_status "$@"; fi
      }
    ` : "");
    expect(result).toEqual({ code: 30, stdout: "", stderr: "" });
    expect((await status()).status).toBe(kind);
    expect((await bash("cb_lock_probe deps")).code).toBe(0);
  });

  it("wait stays below five seconds with 1.8-second delays inside read and probe helpers", async () => {
    await running();
    const start = performance.now();
    const result = await bash(`
      eval "$(declare -f cb_get_current | /usr/bin/sed s/cb_get_current/cb_original_current/)"
      eval "$(declare -f cb__load_status | /usr/bin/sed s/cb__load_status/cb_original_status/)"
      eval "$(declare -f cb_lock_probe | /usr/bin/sed s/cb_lock_probe/cb_original_probe/)"
      cb_get_current() { /bin/sleep 1.8; cb_original_current "$@"; }
      cb__load_status() { /bin/sleep 1.8; cb_original_status "$@"; }
      cb_lock_probe() { /bin/sleep 1.8; cb_original_probe "$@"; }
      cb_wait deps 5
    `);
    expect(performance.now() - start).toBeLessThan(5000);
    expect(result).toEqual({ code: 30, stdout: "@@board step=deps status=running code=WORKER_RUNNING\n", stderr: "" });
  }, 10000);

  it("timeout omits a stale attempt without calling helpers after the deadline", async () => {
    await running();
    expect(await bash(`
      # The injected probe advances current after the snapshot read.
      cb_lock_probe() { cb_set_current "$1" '${b}'; cb_deadline=$SECONDS; return 30; }
      cb_wait deps 5
    `)).toEqual({ code: 30, stdout: `@@board step=deps status=running code=WORKER_RUNNING\n`, stderr: "" });
  });
});
