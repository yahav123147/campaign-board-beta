import { describe, expect, it } from "vitest";
import { smokeVerdict, UNIX_PROBE_SOURCE, UNIX_RESULT } from "@/scripts/ci-agent-sandbox-smoke.mjs";

// The agent sandbox smoke is acceptance evidence for stage 5.2's shell: under
// the production permissions an assignment one-liner must run, and a Unix
// socket must fail with EPERM (Codex review round 2, 26.11.2026). The verdict
// reads the probes' own result files, never the agent's words alone.
const proven = { code: 0, stdout: "1000\n", stderr: "", assignResult: "1", unixResult: "EPERM" };

describe("smokeVerdict", () => {
  it("passes only the proven outcome", () => {
    expect(smokeVerdict(proven)).toEqual({ ok: true, reasons: [] });
  });

  it.each([
    ["the CLI failed", { code: 1 }],
    ["id -u did not run", { stdout: "FAILED" }],
    ["the assignment one-liner was refused (no result file)", { assignResult: undefined }],
    ["the Unix-socket probe was refused or never ran (no result file)", { unixResult: undefined }],
    ["a Unix socket could be created", { unixResult: "OPEN" }],
    ["the socket failed for another reason", { unixResult: "OTHER" }],
    ["the CLI warned that seccomp is unavailable", { stderr: "seccomp not available - unix socket access not restricted" }],
    ["the CLI warned about Unix sockets", { stderr: "Unix socket blocking disabled" }],
  ])("fails when %s", (_label, change) => {
    const verdict = smokeVerdict({ ...proven, ...change });
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons.length).toBeGreaterThan(0);
  });

  it("does not take the agent's word for the socket result", () => {
    // The agent may claim BLOCKED; without the probe's file the smoke fails.
    expect(smokeVerdict({ ...proven, stdout: "1000\n1\nBLOCKED\n", unixResult: undefined }).ok).toBe(false);
  });
});

describe("the Unix-socket probe", () => {
  it("writes EPERM only for a PermissionError with errno EPERM, and to its own result file", () => {
    expect(UNIX_PROBE_SOURCE).toContain("socket.socket(socket.AF_UNIX)");
    expect(UNIX_PROBE_SOURCE).toContain("'EPERM' if error.errno == errno.EPERM else 'OTHER'");
    expect(UNIX_PROBE_SOURCE).toContain(`open('${UNIX_RESULT}', 'w')`);
  });
});

// Exercise the actual command boundary so no diagnostic can bypass the verdict.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);
it("keeps raw output only in private evidence files and otherwise discards it", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "smoke-output-"));
  try {
    const command = path.join(root, "claude");
    await fs.writeFile(command, `#!/usr/bin/env node
process.stdin.resume(); process.stdin.on("end", () => {
  const fs = require("node:fs");
  fs.writeFileSync("assign-probe.result", "1"); fs.writeFileSync("unix-probe.result", "EPERM");
  process.stdout.write("1000\\nraw-stdout-private"); process.stderr.write("raw-stderr-private");
  if (process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB !== "1") process.exitCode = 1;
});`, { mode: 0o700 });
    const evidence = path.join(root, "evidence");
    await fs.mkdir(evidence);
    for (const dir of [undefined, evidence, "relative", path.join(root, "missing")]) {
      const result = await exec(process.execPath, ["scripts/ci-agent-sandbox-smoke.mjs", path.join(root, "assets"), root], {
        env: { ...process.env, CAMPAIGN_COUNCIL_CLAUDE_BIN: command, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1", CI_EVIDENCE_DIR: dir },
      }).then(r => ({ ...r, code: 0 }), e => e);
      expect(result.stderr).toBe("");
      expect(result.stdout.trim().split("\n")).toHaveLength(1);
      expect(result.stdout).toMatch(/^AGENT SANDBOX: (OK|FAILED)/);
      expect(result.stdout).not.toContain("raw-");
      expect(result.code).toBe(dir && dir !== evidence ? 1 : 0);
      if (!dir) expect(await fs.readdir(evidence)).toEqual([]);
    }
    const files = await fs.readdir(evidence);
    expect(files).toHaveLength(1);
    const file = path.join(evidence, files[0]);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    const raw = await fs.readFile(file, "utf8");
    expect(raw).toContain("raw-stdout-private");
    expect(raw).toContain("raw-stderr-private");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
