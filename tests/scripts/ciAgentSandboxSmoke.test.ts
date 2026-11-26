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
