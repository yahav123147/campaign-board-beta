import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Next.js types make NODE_ENV required on ProcessEnv; child environments here are deliberately minimal.
const asEnv = (value: Record<string, string | undefined>) => value as NodeJS.ProcessEnv;

const repo = process.cwd();
const fake = path.join(repo, "tests/install/fixtures/fake-launchctl.sh");
const groupProbe = path.join(repo, "tests/install/fixtures/group-probe.sh");
const real = process.platform === "darwin" && process.env.CAMPAIGN_BOARD_REAL_LAUNCHD === "1";
let state: string;
let board: string;
let env: Record<string, string | undefined>;
let children: ChildProcess[];

function run(command: string, args: string[], extra: Record<string, string | undefined> = {}) {
  const child = spawn(command, args, { env: asEnv({ ...env, ...extra }), cwd: "/", stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
const entry = (args: string[], extra: Record<string, string | undefined> = {}) => run("/bin/bash", [board, ...args], extra);
const phase = () => fs.readFile(path.join(state, "phases/selftest.json"), "utf8").then(JSON.parse);
async function owner() {
  const text = await fs.readFile(path.join(state, "phases/selftest.owner"), "utf8");
  const result = Object.fromEntries(text.trim().split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  return result;
}
async function eventually(check: () => Promise<boolean>, timeout = 5000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("condition timed out");
}
const groupGone = async (pgid: string) => (await run(env.CAMPAIGN_BOARD_PGREP || "/usr/bin/pgrep", ["-g", pgid])).code === 1;
const pidGone = async (pid: string) => (await run("/usr/bin/perl", ["-e", "exit(kill(0, $ARGV[0]) ? 0 : 1)", pid])).code === 1;
const labelFor = (attempt: string) => `il.campaign-board.selftest.${attempt}`;

async function replaceRecordingLost() {
  return run("/bin/bash", ["--norc", "-uc", `
source "$1/install/lib/protocol.sh"
source "$1/install/mac/launch.sh"
cb_board_root=$2
eval "$(declare -f cb_start_prepare | /usr/bin/sed '1s/cb_start_prepare/cb_original_prepare/')"
cb_start_prepare() {
    /bin/cp "$CAMPAIGN_BOARD_STATE_DIR/phases/selftest.json" "$CAMPAIGN_BOARD_STATE_DIR/recovered.json"
    cb_original_prepare "$@"
}
cb_mac_start selftest
`, "replace", repo, path.dirname(board)]);
}

beforeEach(async () => {
  state = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mac-worker-")));
  board = path.join(repo, "board.sh");
  children = [];
  env = { ...process.env, CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_STATE_DIR: state,
    CAMPAIGN_BOARD_LAUNCHCTL: fake, CAMPAIGN_BOARD_SELFTEST_SECONDS: "2", CAMPAIGN_BOARD_WAIT_POLL: "0.1",
    FAKE_LAUNCHCTL_MODE: "", CAMPAIGN_BOARD_KILL: "",
    CAMPAIGN_BOARD_CI_RUNNER: undefined, RUNNER_ENVIRONMENT: undefined };
  await fs.chmod(fake, 0o755);
  await fs.chmod(groupProbe, 0o755);
  if (process.platform === "darwin" && (await run("/usr/bin/pgrep", ["-g", "99999999"])).code !== 1) {
    env.CAMPAIGN_BOARD_PGREP = groupProbe;
  }
});
afterEach(async () => {
  if (process.platform === "darwin") {
    try { await owner(); } catch { /* no worker */ }
    if (real && env.CAMPAIGN_BOARD_TEST !== "1") {
      for (const name of await fs.readdir(path.join(state, "launchd")).catch(() => [])) {
        if (name.endsWith(".plist")) await run("/bin/launchctl", ["bootout", `gui/${process.getuid!()}/${name.slice(0, -6)}`]);
      }
    }
    // Fake jobs are finite and supervised until their natural exit. No stale IDs.
    await eventually(async () => (await fs.readdir(path.join(state, "fake-active")).catch(() => [])).length === 0, 45000);
  }
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      child.kill("SIGKILL");
      await closed;
    }
  }
  await fs.rm(state, { recursive: true, force: true });
}, 60000);

// The source contract runs bash and Mac tools; Git Bash on a Windows host is not a target.
describe.skipIf(process.platform === "win32")("Mac worker source contract", () => {
  it("uses Bash 3.2, absolute tools, no environment dumps or production detachment", async () => {
    for (const file of ["board.sh", "install/mac/launch.sh", "install/mac/worker.sh", "install/steps/selftest.sh"]) {
      const source = await fs.readFile(path.join(repo, file), "utf8");
      expect(source).not.toMatch(/[\u2013\u2014\u0590-\u05ff]/);
      for (const forbidden of ["$HOME", "setsid", "nohup", "disown", "declare -A", "mapfile", "launchctl print"]) expect(source).not.toContain(forbidden);
      expect((await run("/bin/bash", ["-n", path.join(repo, file)])).code).toBe(0);
    }
  });
  it("clears CDPATH in both script root resolutions", async () => {
    for (const file of ["board.sh", "install/mac/worker.sh"]) {
      expect(await fs.readFile(path.join(repo, file), "utf8")).toContain("$(CDPATH= cd --");
    }
    const child = spawn("/bin/bash", ["board.sh", "help"], { cwd: repo, env: asEnv({ ...env, CDPATH: repo }) });
    expect(await new Promise((resolve) => child.on("close", resolve))).toBe(0);
  });
  it("has no numeric signalling in the launcher or protocol, except worker self signals", async () => {
    expect(await fs.readFile(path.join(repo, "install/mac/launch.sh"), "utf8")).not.toMatch(/\bkill\s/);
    const protocol = await fs.readFile(path.join(repo, "install/lib/protocol.sh"), "utf8");
    expect(protocol.match(/[^\n]*\bkill\s[^\n]*/g)).toEqual(['    kill -s "$cb_signal" "$cb_self"']);
    expect(protocol).toContain('cb_self=${BASHPID-}');
    expect(protocol).toContain("cb_self=$(exec /bin/sh -c 'echo $PPID')");
    expect(protocol).not.toContain('cb_self=$$');
  });

  it("polls the lock under the mutex after bootout and obeys the start deadline", async () => {
    const result = await run("/bin/bash", ["--norc", "-uc", `
source "$1/install/lib/protocol.sh"
source "$1/install/mac/launch.sh"
cb_mac_uid=123; cb_o_attempt=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
cb_mac_deadline=$((SECONDS + 1)); cb_mutex_step=selftest
cb_mac_unload() { printf 'bootout\\n'; }
cb_lock_probe() { [ "$cb_mutex_step" = selftest ] || exit 99; return 30; }
cb_mac_reap selftest
`, "deadline", repo]);
    expect(result).toMatchObject({ code: 20, stdout: expect.stringContaining("bootout\n@@board step=selftest status=fail code=WORKER_STUCK") });
  });

  it("allows lock release after a slow bootout within the overall start deadline", async () => {
    const result = await run("/bin/bash", ["--norc", "-uc", `
source "$1/install/lib/protocol.sh"
source "$1/install/mac/launch.sh"
cb_mac_uid=123; cb_o_attempt=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
SECONDS=0; cb_mac_deadline=20; cb_mutex_step=selftest
cb_mac_unload() { SECONDS=10; }
cb_lock_probe() { SECONDS=$((SECONDS + 1)); [ "$SECONDS" -ge 17 ] && return 0; return 30; }
cb_mac_reap selftest
`, "slow-bootout", repo]);
    expect(result).toMatchObject({ code: 0, stdout: "" });
  });

  it("finishes recovery as soon as bootout releases the lock", async () => {
    const result = await run("/bin/bash", ["--norc", "-uc", `
source "$1/install/lib/protocol.sh"
source "$1/install/mac/launch.sh"
cb_mac_uid=123; cb_o_attempt=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
cb_mac_deadline=$((SECONDS + 20)); cb_mutex_step=selftest
cb_mac_unload() { :; }
cb_lock_probe() { return 0; }
cb_mac_reap selftest
`, "free", repo]);
    expect(result).toMatchObject({ code: 0, stdout: "" });
  });

  it.each([0, 2, 30])("probes even at the recovery deadline and preserves result %s", async probe => {
    const result = await run("/bin/bash", ["--norc", "-uc", `
source "$1/install/lib/protocol.sh"
source "$1/install/mac/launch.sh"
cb_mac_uid=123; cb_o_attempt=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
cb_mac_deadline=0; cb_mutex_step=selftest
cb_mac_unload() { :; }
probe=$2; cb_lock_probe() { echo probed; return "$probe"; }
cb_mac_reap selftest
`, "late-probe", repo, String(probe)]);
    expect(result.stdout).toContain("probed");
    expect(result.code).toBe(probe === 30 ? 20 : probe);
  });

  it.each(["install/lib/protocol.sh", "protocol.sh"])("loads worker signal helpers after sourcing %s and changing directory", async relative => {
    const result = await run("/bin/bash", ["--norc", "-uc", `
cd "$1"
[ "$2" != protocol.sh ] || cd install/lib
source "$2"
cd /
cb_start_prepare selftest >/dev/null || exit $?
cb__mutex_release
cb_run_attempt selftest "$cb_start_attempt" -- /bin/echo '@@board step=selftest status=ok code=SELFTEST_OK'
`, "relative-source", repo, relative]);
    expect(result.code, result.stderr).toBe(0);
    expect((await phase()).status).toBe("ok");
  });

  it("never reports an orphan after the current status became terminal", async () => {
    const result = await run("/bin/bash", ["--norc", "-uc", `
source "$1/install/lib/protocol.sh"
source "$1/install/mac/launch.sh"
cb_get_current() { echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; }
cb_mac_owner() { cb_o_pid=123; return 0; }
cb_mac_owner_alive() { return 1; }
cb_lock_probe() { return 30; }
cb__load_status() { cb_s_attempt=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; cb_s_status=ok; }
cb_platform_running_code selftest
`, "terminal-orphan", repo]);
    expect(result).toMatchObject({ code: 0, stdout: "WORKER_RUNNING" });
  });

  it("provides the restart instruction for WORKER_STUCK", async () => {
    const messages = JSON.parse(await fs.readFile(path.join(repo, "install/messages-he.json"), "utf8"));
    expect(messages["worker.stuck"]).toContain("\u05dc\u05d4\u05e4\u05e2\u05d9\u05dc \u05de\u05d7\u05d3\u05e9");
    expect(messages["worker.stuck"]).toContain("\u05dc\u05d4\u05d3\u05d1\u05d9\u05e7 \u05e9\u05d5\u05d1");
  });

  it("rejects unknown steps and invalid arity, and shows help", async () => {
    for (const args of [[], ["start", "../bad"], ["start", "unknown-step"], ["wait"], ["status", "selftest", "extra"], ["bogus"]]) {
      expect(await entry(args)).toMatchObject({ code: 2 });
    }
    expect(await entry(["help"])).toMatchObject({ code: 0, stdout: expect.stringContaining("Usage:") });
  });
  it("refuses root before launching, without needing sudo in the test", async () => {
    expect(await run("/bin/bash", ["--norc", "-uc", '/usr/bin/id() { printf "0\\n"; }; source "$1" start selftest', "root-test", board]))
      .toMatchObject({ code: 20, stdout: expect.stringContaining("@@board step=selftest status=fail code=RUN_AS_ROOT\n") });
  });
  it("ignores every tool hook outside explicit test mode", async () => {
    const result = await run("/bin/bash", ["--norc", "-uc", 'source "$1"; cb_mac_tools; printf "%s\\n" "$cb_launchctl"', "tools", path.join(repo, "install/mac/launch.sh")],
      { CAMPAIGN_BOARD_TEST: "0", CAMPAIGN_BOARD_LAUNCHCTL: "/bad", CAMPAIGN_BOARD_KILL: "/bad", CAMPAIGN_BOARD_PGREP: "/bad" });
    expect(result.stdout).toBe("/bin/launchctl\n");
  });
  // Linux exposes only run/help; status and wait are Darwin entry contracts.
  it.skipIf(process.platform !== "darwin")("translates stored user action to exit 10 for both status and wait", async () => {
    const attempt = "a".repeat(32);
    const line = `@@board step=selftest status=need-user code=TEST_ACTION attempt=${attempt}`;
    expect((await run("/bin/bash", ["--norc", "-uc", 'source "$1"; cb_set_current selftest "$2" && cb_write_status selftest "$2" need-user 10 null null "$3"', "seed", path.join(repo, "install/lib/protocol.sh"), attempt, line])).code).toBe(0);
    for (const command of ["status", "wait"]) expect(await entry([command, "selftest"])).toMatchObject({ code: 10, stdout: `${line}\n` });
  });
  it("validates the selftest duration before starting children", async () => {
    for (const seconds of ["601", "-1", "01", "1.5", "", "x", "9999999999999"]) {
      expect(await run("/bin/bash", [path.join(repo, "install/steps/selftest.sh")], { CAMPAIGN_BOARD_SELFTEST_SECONDS: seconds }))
        .toMatchObject({ code: 20, stdout: "@@board step=selftest status=fail code=SELFTEST_SECONDS\n" });
    }
    expect(await run("/bin/bash", [path.join(repo, "install/steps/selftest.sh")], { CAMPAIGN_BOARD_SELFTEST_SECONDS: "0" }))
      .toMatchObject({ code: 0, stdout: "@@board step=selftest status=ok code=SELFTEST_OK\n" });
  });
});

describe.skipIf(process.platform !== "darwin" || process.getuid?.() === 0)("Mac worker with fake launchctl", () => {
  it("does not forward CI flags into a non-Darwin plist", async () => {
    const plist = path.join(state, "non-darwin.plist");
    expect(await run("/bin/bash", ["--norc", "-uc", `
source "$1/install/mac/launch.sh"
/usr/bin/uname() { echo Linux; }
cb_mac_root=$CAMPAIGN_BOARD_STATE_DIR; cb_board_root=$1
cb_start_step=selftest; cb_start_attempt=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
cb_mac_label=il.campaign-board.selftest.$cb_start_attempt; cb_mac_plist=$2
cb_mac_plist
`, "plist", repo, plist], { CAMPAIGN_BOARD_TEST: undefined, CAMPAIGN_BOARD_CI_RUNNER: "1", RUNNER_ENVIRONMENT: "github-hosted" })).toMatchObject({ code: 0 });
    const data = JSON.parse((await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist])).stdout);
    expect(data.EnvironmentVariables).toEqual({ CAMPAIGN_BOARD_STATE_DIR: state, CAMPAIGN_BOARD_SELFTEST_SECONDS: "2" });
  });

  it.each([
    ["1", "github-hosted", true], ["1", "self-hosted", false],
    [undefined, undefined, false], ["1", undefined, false],
    [undefined, "github-hosted", false], ["0", "github-hosted", false],
  ] as const)("passes only allowed CI flags to a clean worker: %s / %s", async (flag, runner, allowed) => {
    const copy = path.join(state, "clean-worker-board");
    await fs.mkdir(copy);
    await fs.copyFile(board, path.join(copy, "board.sh"));
    await fs.cp(path.join(repo, "install"), path.join(copy, "install"), { recursive: true });
    board = path.join(copy, "board.sh");
    const names = ["CAMPAIGN_BOARD_CI_RUNNER", "RUNNER_ENVIRONMENT", "CAMPAIGN_BOARD_TEST", "ANTHROPIC_API_KEY", "CALLER_ONLY"];
    const launcher = path.join(state, "clean-launchctl.sh");
    const cleanEnv = `worker_env=()
        for key in CAMPAIGN_BOARD_STATE_DIR CAMPAIGN_BOARD_SELFTEST_SECONDS CAMPAIGN_BOARD_LAUNCHCTL ${names.join(" ")}; do
            value=$(/usr/bin/plutil -extract "EnvironmentVariables.$key" raw "$plist" 2>/dev/null) || continue
            worker_env+=("$key=$value")
        done
        `;
    await fs.writeFile(launcher, (await fs.readFile(fake, "utf8"))
      .replace('log=$(/usr/bin/plutil', cleanEnv + 'log=$(/usr/bin/plutil')
      .replace('/usr/bin/perl -MPOSIX', '/usr/bin/env -i "${worker_env[@]}" /usr/bin/perl -MPOSIX'), { mode: 0o700 });
    await fs.writeFile(path.join(copy, "install/steps/selftest.sh"), `#!/bin/bash
for name in ${names.join(" ")}; do
    printf '%s=%s\\n' "$name" "\${!name-unset}"
done > "$CAMPAIGN_BOARD_STATE_DIR/attempt-env"
printf '@@board step=selftest status=ok code=SELFTEST_OK\\n'
`);
    expect(await entry(["start", "selftest"], { CAMPAIGN_BOARD_LAUNCHCTL: launcher,
      CAMPAIGN_BOARD_CI_RUNNER: flag, RUNNER_ENVIRONMENT: runner,
      ANTHROPIC_API_KEY: "caller-secret-sentinel", CALLER_ONLY: "caller-sentinel" })).toMatchObject({ code: 0 });
    expect(await entry(["wait", "selftest"])).toMatchObject({ code: 0 });
    const current = (await fs.readFile(path.join(state, "phases/selftest.current"), "utf8")).trim();
    const plist = path.join(state, "launchd", `${labelFor(current)}.plist`);
    const data = JSON.parse((await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist])).stdout);
    expect(data.EnvironmentVariables).toEqual({ CAMPAIGN_BOARD_STATE_DIR: state, CAMPAIGN_BOARD_SELFTEST_SECONDS: "2",
      CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_LAUNCHCTL: launcher,
      ...(allowed ? { CAMPAIGN_BOARD_CI_RUNNER: "1", RUNNER_ENVIRONMENT: "github-hosted" } : {}) });
    expect(await fs.readFile(path.join(state, "attempt-env"), "utf8")).toBe(
      `CAMPAIGN_BOARD_CI_RUNNER=${allowed ? "1" : "unset"}\nRUNNER_ENVIRONMENT=${allowed ? "github-hosted" : "unset"}\nCAMPAIGN_BOARD_TEST=1\nANTHROPIC_API_KEY=unset\nCALLER_ONLY=unset\n`);
    expect(await fs.readFile(path.join(state, "env"), "utf8")).toBe("export PATH=/usr/bin:/bin:/usr/sbin:/sbin\n");
  }, 15000);

  it("starts, rejects duplicates, waits, reports status and unloads", async () => {
    const started = await entry(["start", "selftest"]);
    expect(started, started.stderr).toMatchObject({ code: 0, stdout: expect.stringMatching(/^@@board step=selftest status=start code=WORKER_STARTED attempt=[a-f0-9]{32}\n$/) });
    const first = await owner();
    expect(first.pgid).toBe(first.pid);
    expect(await entry(["start", "selftest"])).toMatchObject({ code: 30, stdout: `@@board step=selftest status=running code=WORKER_RUNNING attempt=${first.attempt}\n` });
    expect((await owner()).attempt).toBe(first.attempt);
    expect(await entry(["status", "selftest"])).toMatchObject({ code: 0, stdout: expect.stringContaining("status=running") });
    const terminal = `@@board step=selftest status=ok code=SELFTEST_OK attempt=${first.attempt}\n`;
    expect(await entry(["wait", "selftest"])).toMatchObject({ code: 0, stdout: terminal });
    expect(await entry(["status", "selftest"])).toMatchObject({ code: 0, stdout: terminal });
    expect(await phase()).toMatchObject({ attempt: first.attempt, status: "ok", exitCode: 0 });
    const identity = JSON.parse(await fs.readFile(path.join(state, `phases/selftest.${first.attempt}.identity.json`), "utf8"));
    expect(identity.boardRoot).toBe(await fs.realpath(repo));
    expect(identity.releaseCommit).toMatch(/^(?:unknown|[a-f0-9]{40,64})$/);
    const completed = JSON.parse(await fs.readFile(path.join(state, "install-state.json"), "utf8"));
    expect(completed).toMatchObject(identity);
    expect(completed.completedSteps).toEqual([{step:"selftest", completedAt:expect.any(String)}]);
    await eventually(async () => (await run(fake, ["list", labelFor(first.attempt)])).code !== 0);
    expect(await fs.readFile(path.join(state, "env"), "utf8")).toBe("export PATH=/usr/bin:/bin:/usr/sbin:/sbin\n");
    expect((await fs.stat(path.join(state, "env"))).mode & 0o777).toBe(0o600);
  }, 15000);

  it("starts again after ok without any numeric group signal", async () => {
    const hook = path.join(state, "kill-hook");
    await fs.writeFile(hook, '#!/bin/bash\nprintf "%s\\n" "$*" >> "$CAMPAIGN_BOARD_STATE_DIR/kill.calls"\nexit 99\n', { mode: 0o755 });
    env.CAMPAIGN_BOARD_KILL = hook;
    expect(await entry(["start", "selftest"])).toMatchObject({ code: 0 });
    const first = await owner();
    expect(await entry(["wait", "selftest"])).toMatchObject({ code: 0 });
    await eventually(() => pidGone(first.pid));
    expect(await entry(["start", "selftest"])).toMatchObject({ code: 0 });
    await owner();
    expect(await fs.readFile(path.join(state, "kill.calls"), "utf8").catch(() => "")).toBe("");
    expect(await entry(["wait", "selftest"])).toMatchObject({ code: 0 });
  }, 30000);

  it("makes cleanup idempotent when a listed worker unloads before bootout", async () => {
    const attempt = "a".repeat(32), label = labelFor(attempt);
    await fs.mkdir(path.join(state, "launchd"));
    await fs.mkdir(path.join(state, "fake-jobs"));
    await fs.writeFile(path.join(state, "launchd", `${label}.plist`), "stale");
    await fs.writeFile(path.join(state, "launchd/.job.selftest.stale"), "partial plist");
    await fs.writeFile(path.join(state, "launchd/.job.other.stale"), "other step");
    await fs.writeFile(path.join(state, "fake-jobs", label), "");
    expect(await entry(["start", "selftest"], { FAKE_LAUNCHCTL_MODE: "unload-race" })).toMatchObject({ code: 0 });
    await owner();
    expect(await fs.readdir(path.join(state, "launchd"))).not.toContain(`${label}.plist`);
    expect(await fs.readdir(path.join(state, "launchd"))).not.toContain(".job.selftest.stale");
    expect(await fs.readFile(path.join(state, "launchd/.job.other.stale"), "utf8")).toBe("other step");
    const calls = await fs.readFile(path.join(state, "launchctl.calls"), "utf8");
    expect(calls.split(`list ${label}\n`)).toHaveLength(3);
    expect(await entry(["wait", "selftest"])).toMatchObject({ code: 0 });
  }, 15000);

  it("keeps a plist when bootout fails and the label remains loaded", async () => {
    const label = labelFor("a".repeat(32));
    await fs.mkdir(path.join(state, "launchd"));
    await fs.mkdir(path.join(state, "fake-jobs"));
    await fs.writeFile(path.join(state, "launchd", `${label}.plist`), "stale");
    await fs.writeFile(path.join(state, "fake-jobs", label), "");
    expect(await entry(["start", "selftest"], { FAKE_LAUNCHCTL_MODE: "bootout-fail" })).toMatchObject({ code: 20 });
    expect(await fs.readFile(path.join(state, "launchd", `${label}.plist`), "utf8")).toBe("stale");
  });

  it("does not boot out any label when current is invalid and the lock is held", async () => {
    expect(await entry(["start", "selftest"], { CAMPAIGN_BOARD_SELFTEST_SECONDS: "40" })).toMatchObject({ code: 0 });
    await owner();
    await fs.writeFile(path.join(state, "phases/selftest.current"), "invalid\n");
    await fs.writeFile(path.join(state, "launchd/.job.selftest.stale"), "partial plist");
    await fs.writeFile(path.join(state, "launchd/.job.other.stale"), "other step");
    await fs.writeFile(path.join(state, "launchctl.calls"), "");
    expect(await entry(["start", "selftest"])).toMatchObject({ code: 30 });
    expect(await fs.readFile(path.join(state, "launchctl.calls"), "utf8")).not.toContain("bootout");
    expect(await fs.readdir(path.join(state, "launchd"))).not.toContain(".job.selftest.stale");
    expect(await fs.readFile(path.join(state, "launchd/.job.other.stale"), "utf8")).toBe("other step");
  }, 15000);

  it("attempts recovery of a reused worker PID through its launchd label without numeric signals", async () => {
    expect(await entry(["start", "selftest"], { CAMPAIGN_BOARD_SELFTEST_SECONDS: "8" })).toMatchObject({ code: 0 });
    const first = await owner();
    const file = path.join(state, "phases/selftest.owner");
    await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace(/^started=.*$/m, "started=another incarnation"));
    const hook = path.join(state, "kill-hook");
    await fs.writeFile(hook, '#!/bin/bash\nprintf "%s\\n" "$*" >> "$CAMPAIGN_BOARD_STATE_DIR/kill.calls"\n', { mode: 0o755 });
    // Supply deterministic identity even where the sandbox denies native ps.
    const proc = path.join(state, "proc");
    await fs.mkdir(path.join(proc, "sys/kernel/random"), { recursive: true });
    await fs.mkdir(path.join(proc, first.pid));
    await fs.writeFile(path.join(proc, "sys/kernel/random/boot_id"), "test-boot");
    await fs.writeFile(path.join(proc, first.pid, "stat"), `${first.pid} (worker) S ${Array(18).fill("0").join(" ")} 123\n`);
    expect(await entry(["wait", "selftest"], { CAMPAIGN_BOARD_PROC_ROOT: proc })).toMatchObject({ code: 30, stdout: expect.stringContaining("WORKER_ORPHANED") });
    // The fake unloads the label but deliberately does not terminate jobs.
    // Its worker retains the lock while waiting for terminal publication.
    expect(await entry(["start", "selftest"], { CAMPAIGN_BOARD_KILL: hook, CAMPAIGN_BOARD_PROC_ROOT: proc })).toMatchObject({ code: 20, stdout: expect.stringContaining("WORKER_STUCK") });
    expect(await fs.readFile(path.join(state, "launchctl.calls"), "utf8")).toContain(`bootout gui/${process.getuid!()}/${labelFor(first.attempt)}`);
    expect(await fs.readFile(path.join(state, "kill.calls"), "utf8").catch(() => "")).toBe("");
  }, 30000);

  it("rejects an env file that redirects the worker state root", async () => {
    const other = path.join(state, "redirected");
    await fs.writeFile(path.join(state, "env"), `export CAMPAIGN_BOARD_STATE_DIR='${other}'\n`);
    const result = await run("/bin/bash", [path.join(repo, "install/mac/worker.sh"), "selftest", "a".repeat(32)]);
    expect(result.code).toBe(20);
    expect(result.stderr).toContain("state root changed");
    expect(await fs.access(other).then(() => true, () => false)).toBe(false);
  });

  it("constructs an exact plist safely in a board folder with Unicode, spaces and XML characters", async () => {
    const copy = path.join(state, "board \u05d1\u05d3\u05d9\u05e7\u05d4 & <test> 'quoted'");
    await fs.mkdir(copy);
    await fs.copyFile(board, path.join(copy, "board.sh"));
    await fs.cp(path.join(repo, "install"), path.join(copy, "install"), { recursive: true });
    board = path.join(copy, "board.sh");
    expect(await entry(["start", "selftest"])).toMatchObject({ code: 0 });
    const first = await owner();
    const label = labelFor(first.attempt);
    const plist = path.join(state, "launchd", `${label}.plist`);
    expect((await run("/usr/bin/plutil", ["-lint", plist])).code).toBe(0);
    const data = JSON.parse((await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist])).stdout);
    expect(data).toEqual({ Label: label, ProgramArguments: ["/bin/bash", path.join(copy, "install/mac/worker.sh"), "selftest", first.attempt],
      StandardInPath: "/dev/null", StandardOutPath: path.join(state, "logs", `selftest-${first.attempt}.launchd.log`),
      StandardErrorPath: path.join(state, "logs", `selftest-${first.attempt}.launchd.log`), RunAtLoad: true, KeepAlive: false,
      AbandonProcessGroup: false, ExitTimeOut: 10, ProcessType: "Interactive", EnvironmentVariables: { CAMPAIGN_BOARD_STATE_DIR: state, CAMPAIGN_BOARD_SELFTEST_SECONDS: "2",
        CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_LAUNCHCTL: fake } });
    expect((await fs.stat(plist)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.dirname(plist))).mode & 0o777).toBe(0o700);
    expect((await fs.stat(data.StandardOutPath)).mode & 0o777).toBe(0o600);
    expect(await entry(["wait", "selftest"])).toMatchObject({ code: 0 });
  }, 15000);

  it("records bootstrap failure and boots out without waiting 20 seconds", async () => {
    const began = Date.now();
    expect(await entry(["start", "selftest"], { FAKE_LAUNCHCTL_MODE: "fail" })).toMatchObject({ code: 20, stdout: expect.stringContaining("code=WORKER_START") });
    expect(Date.now() - began).toBeLessThan(5000);
    expect(await phase()).toMatchObject({ status: "fail", exitCode: 20 });
    expect(await entry(["status", "selftest"])).toMatchObject({ code: 20, stdout: expect.stringContaining("code=WORKER_START") });
  });

  it("bounds the started marker wait to 20 seconds and boots out", async () => {
    const began = Date.now();
    expect(await entry(["start", "selftest"], { FAKE_LAUNCHCTL_MODE: "timeout" })).toMatchObject({ code: 20, stdout: expect.stringContaining("code=WORKER_START") });
    expect(Date.now() - began).toBeGreaterThanOrEqual(19000);
    expect(Date.now() - began).toBeLessThan(24000);
    expect(await fs.readFile(path.join(state, "launchctl.calls"), "utf8")).toContain("bootout gui/");
    expect(await fs.readdir(path.join(state, "fake-jobs"))).toEqual([]);
  }, 30000);

  it.each([false, true])("recovers only after the orphan lock is free (escaped session=%s)", async (escaped) => {
    const attempt = "a".repeat(32), label = labelFor(attempt);
    await fs.mkdir(path.join(state, "phases"));
    await fs.mkdir(path.join(state, "launchd"));
    await fs.mkdir(path.join(state, "fake-jobs"));
    await fs.writeFile(path.join(state, "fake-jobs", label), "");
    await fs.writeFile(path.join(state, "launchd", `${label}.plist`), "old plist");
    // The test owns this child handle throughout. It retains fd 9 after setsid
    // and ignores TERM. The cooperative case releases on fake bootout.
    const holder = spawn("/usr/bin/perl", ["-MPOSIX", "-MFcntl=:flock", "-e", `
      $SIG{TERM} = "IGNORE";
      open(my $lock, ">>", "$ARGV[0]/phases/selftest.lock") or die $!;
      POSIX::dup2(fileno($lock), 9) >= 0 or die $!;
      flock($lock, LOCK_EX) or die $!;
      setsid() >= 0 or die $!;
      open(my $ready, ">", "$ARGV[0]/holder.ready") or die $!; close $ready;
      while ($ARGV[2] || -f "$ARGV[0]/fake-jobs/$ARGV[1]") { select undef, undef, undef, 0.02; }
    `, state, label, escaped ? "1" : "0"], { stdio: "ignore" });
    children.push(holder);
    await eventually(async () => fs.access(path.join(state, "holder.ready")).then(() => true, () => false));
    expect((await run("/bin/bash", ["--norc", "-uc", `
source "$1/install/lib/protocol.sh"
cb_set_current selftest "$2"
cb_write_status selftest "$2" running null null null ''
printf 'attempt=%s\\npid=99999999\\nstarted=gone\\npgid=99999999\\n' "$2" > "$CAMPAIGN_BOARD_STATE_DIR/phases/selftest.owner"
`, "seed", repo, attempt])).code).toBe(0);
    holder.kill("SIGTERM");
    expect(await groupGone("99999999")).toBe(true);
    const began = Date.now();
    expect(await entry(["wait", "selftest"])).toMatchObject({ code: 30, stdout: expect.stringContaining("WORKER_ORPHANED") });
    expect(Date.now() - began).toBeLessThan(3000);
    expect(await entry(["status", "selftest"])).toMatchObject({ code: 0, stdout: expect.stringContaining("WORKER_ORPHANED") });
    if (escaped) {
      expect(await entry(["start", "selftest"])).toMatchObject({ code: 20, stdout: `@@board step=selftest status=fail code=WORKER_STUCK attempt=${attempt}\n` });
      expect(await phase()).toMatchObject({ attempt, status: "running" });
      expect(await fs.readFile(path.join(state, "phases/selftest.current"), "utf8")).toBe(`${attempt}\n`);
      expect(await fs.readFile(path.join(state, "launchctl.calls"), "utf8")).toContain(`bootout gui/${process.getuid!()}/${label}`);
      const closed = new Promise<void>((resolve) => holder.once("close", () => resolve()));
      holder.kill("SIGKILL");
      await closed;
    }
    const replacement = await replaceRecordingLost();
    expect(replacement).toMatchObject({ code: 0 });
    expect(JSON.parse(await fs.readFile(path.join(state, "recovered.json"), "utf8"))).toMatchObject({ attempt, status: "lost", exitCode: 20 });
    expect((await owner()).attempt).not.toBe(attempt);
    expect(await fs.readdir(path.join(state, "launchd"))).not.toContain(`${label}.plist`);
    expect(await entry(["wait", "selftest"])).toMatchObject({ code: 0 });
  }, 45000);

  it("preserves the env file and sources it in the worker", async () => {
    const content = "export PATH=/usr/bin:/bin:/usr/sbin:/sbin\nexport CAMPAIGN_BOARD_SELFTEST_SECONDS=0\n";
    await fs.writeFile(path.join(state, "env"), content, { mode: 0o600 });
    expect(await entry(["start", "selftest"])).toMatchObject({ code: 0 });
    await owner();
    expect(await entry(["wait", "selftest"])).toMatchObject({ code: 0 });
    expect(await fs.readFile(path.join(state, "env"), "utf8")).toBe(content);
  }, 30000);

  it("reports missing status without waiting or creating state, translates library errors", async () => {
    expect(await entry(["status", "selftest"])).toMatchObject({ code: 20, stdout: expect.stringContaining("code=WORKER_LOST") });
    expect(await fs.readdir(state)).toEqual([]);
    expect(await entry(["wait", "selftest"], { CAMPAIGN_BOARD_STATE_DIR: "relative" })).toMatchObject({ code: 20, stdout: expect.stringContaining("status=fail") });
    expect(await entry(["start", "selftest"], { CAMPAIGN_BOARD_LAUNCHCTL: "relative" })).toMatchObject({ code: 20, stdout: expect.stringContaining("code=WORKER_START") });
  });
});

describe.skipIf(!real)("real launchd (explicit CI opt-in only)", () => {
  beforeEach(() => {
    delete env.CAMPAIGN_BOARD_TEST;
    delete env.CAMPAIGN_BOARD_LAUNCHCTL;
    delete env.CAMPAIGN_BOARD_PGREP;
    env.CAMPAIGN_BOARD_SELFTEST_SECONDS = "20";
  });
  it("survives termination of the launching shell's whole process group", async () => {
    const done = path.join(state, "launcher.done");
    const launcher = spawn("/bin/bash", ["--norc", "-uc", '"/bin/bash" "$1" start selftest > "$2"; result=$?; printf "%s\\n" "$result" > "$3"; /bin/sleep 60', "launcher", board, path.join(state, "launcher.out"), done], { detached: true, env: asEnv(env), stdio: "ignore" });
    children.push(launcher);
    await eventually(async () => fs.access(done).then(() => true, () => false), 25000);
    expect(await fs.readFile(done, "utf8")).toBe("0\n");
    const first = await owner();
    expect(first.pgid).not.toBe(String(launcher.pid));
    expect(launcher.exitCode).toBeNull();
    expect(launcher.signalCode).toBeNull();
    process.kill(-launcher.pid!, "SIGKILL");
    expect(await entry(["wait", "selftest"])).toMatchObject({ code: 0, stdout: expect.stringContaining("code=SELFTEST_OK") });
  }, 45000);
  it("launchd reaps the selftest child after main-process SIGKILL, then start marks lost", async () => {
    const copy = path.join(state, "real-orphan-board");
    await fs.mkdir(copy);
    await fs.copyFile(board, path.join(copy, "board.sh"));
    await fs.cp(path.join(repo, "install"), path.join(copy, "install"), { recursive: true });
    const step = path.join(copy, "install/steps/selftest.sh");
    await fs.writeFile(step, (await fs.readFile(step, "utf8")).replace('child=$!', 'child=$!\nprintf "%s\\n" "$child" > "$CAMPAIGN_BOARD_STATE_DIR/step-child"'));
    board = path.join(copy, "board.sh");
    expect(await entry(["start", "selftest"])).toMatchObject({ code: 0 });
    const first = await owner();
    await eventually(async () => fs.access(path.join(state, "step-child")).then(() => true, () => false));
    const child = (await fs.readFile(path.join(state, "step-child"), "utf8")).trim();
    const listed = await run("/bin/launchctl", ["list", labelFor(first.attempt)]);
    expect(listed.code).toBe(0);
    const pid = listed.stdout.match(/"PID"\s*=\s*(\d+)/)?.[1];
    expect(pid).toBe(first.pid);
    process.kill(Number(pid), "SIGKILL");
    await eventually(() => pidGone(child), 15000);
    await eventually(() => groupGone(first.pgid), 15000);
    expect(await replaceRecordingLost()).toMatchObject({ code: 0 });
    expect(JSON.parse(await fs.readFile(path.join(state, "recovered.json"), "utf8"))).toMatchObject({ attempt: first.attempt, status: "lost" });
    expect((await owner()).attempt).not.toBe(first.attempt);
    expect((await run("/bin/launchctl", ["list", labelFor(first.attempt)])).code).not.toBe(0);
    expect(await entry(["wait", "selftest"])).toMatchObject({ code: 0 });
  }, 60000);
  it("unloads its label after publishing ok", async () => {
    expect(await entry(["start", "selftest"], { CAMPAIGN_BOARD_SELFTEST_SECONDS: "1" })).toMatchObject({ code: 0 });
    const first = await owner();
    expect(await entry(["wait", "selftest"])).toMatchObject({ code: 0 });
    await eventually(async () => (await run("/bin/launchctl", ["list", labelFor(first.attempt)])).code !== 0);
  }, 15000);
});
