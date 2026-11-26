import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import cases from "./fixtures/check-cases.json";
import messages from "../../install/messages-he.json";
import rules from "../../install/rules.json";
import { powershells } from "./shells";

const exec = promisify(execFile);
const temporary: string[] = [];
const ascii = (value: unknown) => String(value ?? "").replace(/[^\x20-\x7e]/g, "");
const text = (id: string) => (messages as Record<string, string>)[id];
type Case = typeof cases[number];
function expected(test: Case) {
  const facts = test.facts as unknown as Record<string, string>;
  let hostIndex = 0;
  const lines = test.expect.lines.map(([id, color]) => {
    const isDisk = id.startsWith("disk.");
    const values: Record<string, string> = {
      version: ascii(id.startsWith("mac.") ? facts.mac_version : facts.claude_version),
      min: String(isDisk ? (test.platform === "darwin" ? rules.mac.minFreeDiskGB : rules.windows.minFreeDiskGB)
        : id.startsWith("memory.") ? rules.memory.minGB : id.startsWith("mac.") ? rules.mac.minVersion : rules.claude.minVersion),
      gb: String(isDisk ? Math.floor(Number(facts.disk_free_bytes) / 1e9) : Math.round(Number(facts.memory_bytes) / 2 ** 30)),
      recommended: String(rules.memory.recommendedGB), tier: ascii(facts.subscription_type),
      host: id === "net.blocked" ? ascii(facts.net_blocked.split(/\s+/)[hostIndex++]) : "",
    };
    const softened = facts.ci_runner === "1" && color === "yellow"
      && ["memory.fail", "disk.fail", "win.version.old", "win.version.server"].includes(id);
    return `${text(`mark.${color}`)} ${text(id).replace(/\{(\w+)\}/g, (_, key) => values[key])}${softened ? text("check.ci_suffix") : ""}`;
  });
  return [text("check.title"), text("check.nothing_installed"), ...lines, "", text(`verdict.${test.expect.verdict}`),
    `@@board step=check status=${test.expect.exit ? "fail" : "ok"} code=${test.expect.exit ? "CHECK_RED" : test.expect.verdict === "notes" ? "CHECK_NOTES" : "CHECK_OK"}`, ""].join("\n");
}
async function dir(prefix = "check-facts-") {
  const result = await fs.mkdtemp(path.join(os.tmpdir(), prefix)); temporary.push(result); return result;
}
afterEach(async () => {
  await Promise.all(temporary.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});
async function run(command: string, args: string[], env = process.env) {
  try { const result = await exec(command, args, { env, timeout: 30000 }); return { ...result, code: 0 }; }
  catch (error) {
    const failure = error as { code: number; stdout: string; stderr: string; killed?: boolean };
    if (failure.killed || typeof failure.code !== "number") throw error;
    return failure;
  }
}
async function runCase(test: Case, command: string, prefix: string[], script: string, folder: string) {
  const factsFile = path.join(folder, "facts.txt");
  await fs.writeFile(factsFile, Object.entries(test.facts).map(([key, value]) => `${key}=${value}`).join("\n"));
  const result = await run(command, [...prefix, script, "--facts", factsFile], { ...process.env, CAMPAIGN_BOARD_CHECK_NO_NETWORK: "1" });
  expect(result.stderr).toBe("");
  expect(result.code).toBe(test.expect.exit);
  expect(result.stdout.replace(/\r\n/g, "\n")).toBe(expected(test));
}

describe("shared fact contract", () => {
  it("covers at least 25 scenarios", () => expect(cases.length).toBeGreaterThanOrEqual(25));
  for (const moved of [false, true]) {
    describe.skipIf(process.platform === "win32")(`bash facts${moved ? " in a Unicode path with spaces" : ""}`, () => {
      it.each(cases.filter(test => test.platform === "darwin"))("$name", async test => {
        const folder = await dir(moved ? "\u05d1\u05d3\u05d9\u05e7\u05d4 check " : undefined);
        let script = path.resolve("install/check/check-mac.sh");
        if (moved) { const target = path.join(folder, "check.sh"); await fs.copyFile(script, target); script = target; }
        await runCase(test, "/bin/bash", [], script, folder);
        expect((await fs.readdir(folder)).sort()).toEqual(moved ? ["check.sh", "facts.txt"] : ["facts.txt"]);
      });
    });
  }
  const shells = powershells;
  describe.skipIf(shells.length === 0)("Windows facts (skipped when neither pwsh nor powershell is on PATH)", () => {
    for (const shell of shells.length ? shells : ["powershell"]) {
      it.each(cases.filter(test => test.platform === "windows"))(`${shell}: $name`, async test => {
        const folder = await dir("\u05d1\u05d3\u05d9\u05e7\u05d4 check ");
        const script = path.join(folder, "check.ps1");
        await fs.copyFile("install/check/check-windows.ps1", script);
        await runCase(test, shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"], script, folder);
      });
    }
  });
});

it.skipIf(process.platform !== "darwin")("live Mac probes are bounded, private and clean (network disabled)", async () => {
  const folder = await dir();
  const temp = path.join(folder, "tmp"); await fs.mkdir(temp);
  const fake = path.join(folder, "claude");
  await fs.writeFile(fake, '#!/bin/bash\nif [ "$1" = "--version" ]; then echo "2.1.328"; else echo \'{"loggedIn":true,"subscriptionType":"max","planTier":"ignored","email":"privacy-probe@example.invalid","orgName":"PRIVATE_ORG_SENTINEL"}\'; fi\n', { mode: 0o700 });
  const start = Date.now();
  const result = await run("/bin/bash", [path.resolve("install/check/check-mac.sh")], {
    ...process.env, PATH: `${folder}:${process.env.PATH}`, TMPDIR: temp, CAMPAIGN_BOARD_CHECK_NO_NETWORK: "1",
  });
  expect([0, 20]).toContain(result.code); expect(result.stderr).toBe("");
  expect(Date.now() - start).toBeLessThan(30000);
  expect(result.stdout).not.toContain("privacy-probe@example.invalid");
  expect(result.stdout).not.toContain("PRIVATE_ORG_SENTINEL");
  expect(result.stdout).toContain(text("tier.max"));
  for (const line of result.stdout.trim().split("\n")) {
    expect(line === "" || ["check.title", "check.nothing_installed", "verdict.ok", "verdict.notes", "verdict.fail"].some(id => text(id) === line)
      || ["mark.green", "mark.yellow", "mark.red"].some(id => line.startsWith(`${text(id)} `)) || line.startsWith("@@board ")).toBe(true);
  }
  expect(await fs.readdir(temp)).toEqual([]);
});

describe.skipIf(process.platform !== "darwin")("failed authentication probes (network disabled)", () => {
  it.each([
    ['missing fields', 'echo \'{"loggedIn":true}\''],
    ['invalid response', 'echo "privacy-failure@example.invalid"'],
    ['hanging wrapper', '/bin/sleep 90'],
  ])("keeps %s unknown and finishes promptly", async (_name, authCommand) => {
    const folder = await dir();
    const temp = path.join(folder, "tmp"); await fs.mkdir(temp);
    await fs.writeFile(path.join(folder, "claude"), `#!/bin/bash\nif [ "$1" = "--version" ]; then echo 2.1.328; else ${authCommand}; fi\n`, { mode: 0o700 });
    const start = Date.now();
    const result = await run("/bin/bash", [path.resolve("install/check/check-mac.sh")], {
      ...process.env, PATH: `${folder}:${process.env.PATH}`, TMPDIR: temp, CAMPAIGN_BOARD_CHECK_NO_NETWORK: "1",
    });
    expect(result.stderr).toBe("");
    expect([0, 20]).toContain(result.code);
    expect(result.stdout).toContain(`${text("mark.yellow")} ${text("tier.unknown")}`);
    expect(result.stdout).not.toContain("privacy-failure@example.invalid");
    expect(Date.now() - start).toBeLessThan(15000);
    expect(await fs.readdir(temp)).toEqual([]);
  }, 20000);
});
