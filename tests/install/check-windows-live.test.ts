import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import messages from "../../install/messages-he.json";
import rules from "../../install/rules.json";
import { powershells } from "./shells";

const exec = promisify(execFile);
describe.skipIf(process.platform !== "win32")("Windows live private probes", () => {
  for (const shell of powershells) {
    it.each([false, true])(`${shell}: O4/O13 private output and CI environment pair hosted=%s`, async hosted => {
      const folder = await fs.mkdtemp(path.join(os.tmpdir(), "check-live-"));
      const temp = path.join(folder, "tmp"); await fs.mkdir(temp);
      try {
        await fs.writeFile(path.join(folder, "claude.cmd"), '@echo off\r\necho STDERR_PRIVATE_SENTINEL 1>&2\r\nif "%1"=="--version" (\r\necho 2.1.328\r\n) else (\r\necho {"loggedIn":true,"planTier":"max_20x","email":"privacy-probe@example.invalid","orgName":"PRIVATE_ORG_SENTINEL"}\r\n)\r\n');
        const start = Date.now();
        const result = await exec(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.resolve("install/check/check-windows.ps1")], {
          timeout: 59000,
          env: { ...process.env, PATH: `${folder};${process.env.PATH}`, TEMP: temp, TMP: temp,
            CAMPAIGN_BOARD_CHECK_NO_NETWORK: "1", CAMPAIGN_BOARD_CHECK_TEST: "1", CAMPAIGN_BOARD_CHECK_MEMORY_BYTES: "1073741824",
            CAMPAIGN_BOARD_CI_RUNNER: "1", RUNNER_ENVIRONMENT: hosted ? "github-hosted" : "" },
        }).catch(e => { if (e.code !== 20) throw e; return e; });
        expect(Date.now() - start).toBeLessThan(60000);
        expect(result.stderr).toBe("");
        const out = result.stdout.replace(/\r\n/g, "\n");
        expect(out).toContain(messages["check.title"]);
        expect(out).toContain("@@board step=check status=");
        expect(out).toContain(messages["tier.max"]);
        expect(out).not.toContain("privacy-probe@example.invalid");
        expect(out).not.toContain("PRIVATE_ORG_SENTINEL");
        expect(result.stdout).not.toContain("STDERR_PRIVATE_SENTINEL");
        expect(result.stderr).not.toContain("STDERR_PRIVATE_SENTINEL");
        const memory = messages["memory.fail"].replace("{gb}", "1").replace("{min}", String(rules.memory.minGB));
        expect(out).toContain(`${messages[hosted ? "mark.yellow" : "mark.red"]} ${memory}${hosted ? messages["check.ci_suffix"] : ""}\n`);
        for (const line of out.trim().split("\n")) {
          expect(!line || ["check.title", "check.nothing_installed", "verdict.ok", "verdict.notes", "verdict.fail"].some(id => (messages as Record<string, string>)[id] === line)
            || ["mark.green", "mark.yellow", "mark.red"].some(id => line.startsWith(`${(messages as Record<string, string>)[id]} `)) || line.startsWith("@@board ")).toBe(true);
        }
      } finally { await fs.rm(folder, { recursive: true, force: true }); }
    }, 65000);
  }
});
