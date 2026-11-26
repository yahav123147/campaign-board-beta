import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

const temporary: string[] = [];
const receiver = path.resolve("install/wsl/receive.sh");
const answers = { name: "\u05d3\u05e0\u05d4", fact: "A verified fact" };
const payload = JSON.stringify(answers);
const python = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout?.trim();
afterEach(async () => {
  await Promise.all(temporary.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});
async function fixture() {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "board-receive-")));
  temporary.push(dir);
  const home = path.join(dir, "account");
  await fs.mkdir(home);
  const getent = path.join(dir, "getent");
  await fs.writeFile(getent, '#!/bin/bash\n[ "$1" = passwd ] || exit 1\nprintf "%s:x:%s:1000::%s:%s\\n" "$2" "$FIXTURE_UID" "$FIXTURE_HOME" "${FIXTURE_SHELL-/bin/bash}"\n', { mode: 0o700 });
  const env = { ...process.env, CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_GETENT: getent,
    CAMPAIGN_BOARD_PYTHON: python, FIXTURE_HOME: home, FIXTURE_UID: "1000", HOME: path.join(dir, "wrong-home") };
  const inbox = path.join(home, ".campaign-board/inbox");
  const run = (input: string | Buffer = payload, kind = "answers", extra = {}) =>
    spawnSync("/bin/bash", [receiver, kind], { env: { ...env, ...extra }, input, encoding: "utf8", timeout: 10000 });
  return { dir, home, inbox, env, run };
}
function check(result: ReturnType<typeof spawnSync>, code: string) {
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(code === "RECEIVE_OK" ? 0 : 20);
  expect(result.stderr).toBe("");
  expect(result.stdout).toBe(`@@board step=receive status=${code === "RECEIVE_OK" ? "ok" : "fail"} code=${code}\n`);
}

describe.skipIf(process.platform === "win32")("WSL stdin receiver", () => {
  it("saves exact bytes privately, replaces atomically and ignores the shell home", async () => {
    const f = await fixture();
    check(f.run(), "RECEIVE_OK");
    const target = path.join(f.inbox, "answers.json");
    expect(await fs.readFile(target, "utf8")).toBe(payload);
    expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(f.inbox)).mode & 0o777).toBe(0o700);
    const old = await fs.open(target, "r");
    try {
      const next = JSON.stringify({ ...answers, name: "Replacement" });
      check(f.run(next), "RECEIVE_OK");
      expect(await old.readFile("utf8")).toBe(payload);
      expect(await fs.readFile(target, "utf8")).toBe(next);
    } finally { await old.close(); }
    expect(await fs.readdir(f.inbox)).toEqual(["answers.json"]);
    await expect(fs.stat(f.env.HOME)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("keeps answers stdin away from getent", async () => {
    const f = await fixture();
    const getent = f.env.CAMPAIGN_BOARD_GETENT;
    const source = await fs.readFile(getent, "utf8");
    await fs.writeFile(getent, source.replace('[ "$1" = passwd ]', 'cat > "$GETENT_INPUT"\n[ "$1" = passwd ]'));
    const captured = path.join(f.dir, "getent-input");
    check(f.run(payload, "answers", { GETENT_INPUT: captured }), "RECEIVE_OK");
    expect(await fs.readFile(captured, "utf8")).toBe("");
    expect(await fs.readFile(path.join(f.inbox, "answers.json"), "utf8")).toBe(payload);
  });
  it.each(["directory", "file"])("handles a %s fsync failure at the publication boundary", async kind => {
    const f = await fixture();
    check(f.run(), "RECEIVE_OK");
    // Inject an OS error through the existing Python executable hook. Production
    // code and its isolated Python command are executed unchanged.
    const wrapper = path.join(f.dir, "python-wrapper");
    await fs.writeFile(wrapper, `#!${python}
import os, stat, sys
original = os.fsync
def fsync(fd):
    directory = stat.S_ISDIR(os.fstat(fd).st_mode)
    if directory == ${kind === "directory" ? "True" : "False"}:
        raise OSError("injected fsync failure")
    return original(fd)
os.fsync = fsync
source = sys.argv[3]
sys.argv = ["-c"] + sys.argv[4:]
exec(compile(source, "receive", "exec"))
`, { mode: 0o700 });
    const next = JSON.stringify({ ...answers, name: "Replacement" });
    check(f.run(next, "answers", { CAMPAIGN_BOARD_PYTHON: wrapper }), kind === "directory" ? "RECEIVE_OK" : "RECEIVE_INVALID");
    expect(await fs.readFile(path.join(f.inbox, "answers.json"), "utf8")).toBe(kind === "directory" ? next : payload);
    expect(await fs.readdir(f.inbox)).toEqual(["answers.json"]);
  });
  it("accepts the exact 64 KiB limit and rejects one extra byte without changing the target", async () => {
    const f = await fixture();
    const full = payload + " ".repeat(65536 - Buffer.byteLength(payload));
    check(f.run(full), "RECEIVE_OK");
    check(f.run(full + " "), "RECEIVE_TOO_LARGE");
    expect(await fs.readFile(path.join(f.inbox, "answers.json"), "utf8")).toBe(full);
    expect(await fs.readdir(f.inbox)).toEqual(["answers.json"]);
  });
  it.each([
    ["invalid JSON", "{"], ["array", "[]"], ["null", "null"],
    ["extra field", JSON.stringify({ ...answers, extra: "x" })],
    ["missing field", '{"name":"x"}'], ["wrong field", '{"name":"x","other":"y"}'],
    ["non-string", '{"name":1,"fact":"x"}'], ["empty", '{"name":" ","fact":"x"}'],
    ["long name", JSON.stringify({ ...answers, name: "n".repeat(81) })],
    ["long fact", JSON.stringify({ ...answers, fact: "f".repeat(401) })],
    ["duplicate field", '{"name":"x","fact":"y","name":"z"}'],
    ["control", JSON.stringify({ ...answers, fact: "line\nbreak" })],
    ["bidi control", JSON.stringify({ ...answers, fact: "x\u202ey" })],
    ["surrogate", '{"name":"\\ud800","fact":"x"}'],
    ["invalid UTF-8", Buffer.from([0xff])],
  ])("rejects %s with no temporary file or changed answer", async (_label, input) => {
    const f = await fixture();
    check(f.run(), "RECEIVE_OK");
    check(f.run(input), "RECEIVE_INVALID");
    expect(await fs.readFile(path.join(f.inbox, "answers.json"), "utf8")).toBe(payload);
    expect(await fs.readdir(f.inbox)).toEqual(["answers.json"]);
  });
  it("accepts the configure character boundaries, including supplementary characters", async () => {
    const f = await fixture();
    check(f.run(JSON.stringify({ name: "\u{1f600}".repeat(80), fact: "f".repeat(400) })), "RECEIVE_OK");
  });
  it("refuses root before creating state", async () => {
    const f = await fixture();
    check(f.run(payload, "answers", { FIXTURE_UID: "0" }), "RECEIVE_ROOT");
    expect(await fs.readdir(f.home)).toEqual([]);
  });
  it("refuses unknown kinds", async () => {
    const f = await fixture();
    check(f.run(payload, "../other"), "RECEIVE_KIND");
    expect(await fs.readdir(f.home)).toEqual([]);
  });
  it.each(["relative", "/home/has space", "/home/../dana", "/home/\u05d3\u05e0\u05d4", "/home/dana\n"])("refuses invalid account home %j", async home => {
    const f = await fixture();
    check(f.run(payload, "answers", { FIXTURE_HOME: home }), "HOME_INVALID");
    expect(await fs.readdir(f.home)).toEqual([]);
  });
  it("refuses relative test executables", async () => {
    const f = await fixture();
    check(f.run(payload, "answers", { CAMPAIGN_BOARD_GETENT: "getent" }), "HOME_INVALID");
    check(f.run(payload, "answers", { CAMPAIGN_BOARD_PYTHON: "python3" }), "RECEIVE_INVALID");
  });
  it("ignores receiver test hooks in production", async () => {
    const f = await fixture();
    const marker = path.join(f.dir, "hook-used");
    const forbidden = path.join(f.dir, "forbidden");
    await fs.writeFile(forbidden, `#!/bin/bash\ntouch '${marker}'\nexit 1\n`, { mode: 0o700 });
    // Replace only fixed production tool paths in a disposable copy, so the
    // gate is exercised without ever writing to the real account home.
    const copy = path.join(f.dir, "receive.sh");
    const source = await fs.readFile(receiver, "utf8");
    const uid = process.getuid!();
    const executable = source.replace("getent_command=/usr/bin/getent", `getent_command='${f.env.CAMPAIGN_BOARD_GETENT}'`)
      .replace("python_command=/usr/bin/python3", `python_command='${python}'`);
    await fs.writeFile(copy, executable);
    check(spawnSync("/bin/bash", [copy, "answers"], { input: payload, encoding: "utf8", timeout: 10000,
      env: { ...f.env, FIXTURE_UID: String(uid), CAMPAIGN_BOARD_TEST: "0", CAMPAIGN_BOARD_GETENT: forbidden, CAMPAIGN_BOARD_PYTHON: forbidden } }), uid === 0 ? "RECEIVE_ROOT" : "RECEIVE_OK");
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("accepts an empty passwd shell field", async () => {
    const f = await fixture();
    check(f.run(payload, "answers", { FIXTURE_SHELL: "" }), "RECEIVE_OK");
  });
  it("refuses a symlinked state directory", async () => {
    const f = await fixture();
    const outside = path.join(f.dir, "outside");
    await fs.mkdir(outside);
    await fs.symlink(outside, path.dirname(f.inbox));
    check(f.run(), "RECEIVE_INVALID");
    expect(await fs.readdir(outside)).toEqual([]);
  });
  it("refuses a symlink component in the account home", async () => {
    const f = await fixture();
    const link = path.join(f.dir, "link");
    await fs.symlink(f.home, link);
    check(f.run(payload, "answers", { FIXTURE_HOME: link }), "HOME_INVALID");
    expect(await fs.readdir(f.home)).toEqual([]);
  });
  it("refuses a pre-placed temporary symlink without modifying its target", async () => {
    const f = await fixture();
    await fs.mkdir(f.inbox, { recursive: true });
    const outside = path.join(f.dir, "outside.txt");
    await fs.writeFile(outside, "unchanged");
    await fs.symlink(outside, path.join(f.inbox, ".answers.collision"));
    check(f.run(payload, "answers", { CAMPAIGN_BOARD_RECEIVE_TEMP: ".answers.collision" }), "RECEIVE_INVALID");
    expect(await fs.readFile(outside, "utf8")).toBe("unchanged");
    expect(await fs.readdir(f.inbox)).toEqual([".answers.collision"]);
  });
  it("refuses a symlinked inbox", async () => {
    const f = await fixture();
    const outside = path.join(f.dir, "outside");
    await fs.mkdir(outside); await fs.mkdir(path.dirname(f.inbox));
    await fs.symlink(outside, f.inbox);
    check(f.run(), "RECEIVE_INVALID");
    expect(await fs.readdir(outside)).toEqual([]);
  });
  it.each(["state", "inbox", "temporary", "destination"])("pins descriptors during a %s substitution", async substitution => {
    const f = await fixture();
    const outside = path.join(f.dir, "outside");
    await fs.mkdir(outside);
    const untouched = path.join(outside, "untouched");
    await fs.writeFile(untouched, "unchanged");
    const child = spawn("/bin/bash", [receiver, "answers"], { env: f.env });
    let stdout = "", stderr = "";
    child.stdout.on("data", data => { stdout += data; });
    child.stderr.on("data", data => { stderr += data; });
    const finished = new Promise<number | null>((resolve, reject) => {
      child.on("error", reject); child.on("exit", resolve);
    });
    try {
      // The exclusive temp fd is open before Python waits for stdin.
      await expect.poll(async () => (await fs.readdir(f.inbox).catch(() => [])).length, { timeout: 5000 }).toBe(1);
      const [temp] = await fs.readdir(f.inbox);
      let pinnedInbox = f.inbox;
      if (substitution === "state" || substitution === "inbox") {
        const target = substitution === "state" ? path.dirname(f.inbox) : f.inbox;
        const moved = path.join(f.home, "pinned");
        await fs.rename(target, moved);
        await fs.symlink(outside, target);
        pinnedInbox = substitution === "state" ? path.join(moved, "inbox") : moved;
      } else if (substitution === "temporary") {
        await fs.unlink(path.join(f.inbox, temp));
        await fs.symlink(untouched, path.join(f.inbox, temp));
      } else {
        await fs.mkdir(path.join(f.inbox, "answers.json"));
      }
      child.stdin.end(payload);
      const code = substitution === "state" || substitution === "inbox" ? "RECEIVE_OK" : "RECEIVE_INVALID";
      expect(await finished).toBe(code === "RECEIVE_OK" ? 0 : 20);
      expect(stdout).toBe(`@@board step=receive status=${code === "RECEIVE_OK" ? "ok" : "fail"} code=${code}\n`);
      expect(stderr).toBe("");
      expect(await fs.readFile(untouched, "utf8")).toBe("unchanged");
      expect(await fs.readdir(outside)).toEqual(["untouched"]);
      if (code === "RECEIVE_OK") expect(await fs.readFile(path.join(pinnedInbox, "answers.json"), "utf8")).toBe(payload);
      expect((await fs.readdir(pinnedInbox)).filter(name => name.startsWith(".answers."))).toEqual([]);
    } finally {
      child.stdin.destroy();
      if (child.exitCode === null) child.kill("SIGKILL");
      await finished;
    }
  });
  it("cleans the temporary file when publication fails", async () => {
    const f = await fixture();
    await fs.mkdir(path.join(f.inbox, "answers.json"), { recursive: true });
    check(f.run(), "RECEIVE_INVALID");
    expect(await fs.readdir(f.inbox)).toEqual(["answers.json"]);
    expect(await fs.readdir(path.join(f.inbox, "answers.json"))).toEqual([]);
  });
});

it("keeps the receiver independent of shell home and validates with isolated Python", async () => {
  const source = await fs.readFile(receiver, "utf8");
  expect(source).not.toMatch(/\$(?:HOME\b|\{HOME[}:])/);
  expect(source).toContain('PATH=/usr/bin:/bin');
  for (const token of ['O_DIRECTORY', 'O_NOFOLLOW', 'O_EXCL', 'dir_fd=', 'os.replace(', 'os.fsync(']) expect(source).toContain(token);
  expect(source).toContain('"$python_command" -I -c');
  expect(source).toContain('if [ "${CAMPAIGN_BOARD_TEST:-}" = 1 ]; then');
  expect(source).not.toMatch(/[\u0590-\u05ff\u2013\u2014]/);
});
