import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveClaudeBin, resolveClaudeBinDetailed } from "@/orchestrator/claudeBin.mjs";
import { claudeChecks } from "@/scripts/doctor.mjs";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-bin-"));
  fs.writeFileSync(path.join(root, "executable with spaces"), "#!/bin/sh\n", { mode: 0o700 });
  fs.writeFileSync(path.join(root, "nonexecutable"), "", { mode: 0o600 });
  fs.symlinkSync(path.join(root, "executable with spaces"), path.join(root, "link"));
  fs.symlinkSync(path.join(root, "missing"), path.join(root, "broken"));
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

it.each([
  [undefined, undefined], ["", undefined], [" \t\n ", undefined], ["relative/claude", "absolute"],
  ["$ROOT/with\ncontrol", "control"], ["$ROOT/with\u007fcontrol", "control"],
  ["$ROOT/with\u0085control", "control"],
  ["$ROOT/missing", "resolve"], ["$ROOT/broken", "resolve"],
  ["$ROOT", "regular file"], ["$ROOT/nonexecutable", "executable"],
  ["$ROOT/executable with spaces", undefined], ["$ROOT/link", undefined],
])("runtime and doctor agree on %j", async (input, reason) => {
  const value = input?.replace("$ROOT", root);
  const env: Record<string, string> = value === undefined ? {} : { CAMPAIGN_COUNCIL_CLAUDE_BIN: value };
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const expected = value?.trim() && !reason ? value : "claude";
  expect(resolveClaudeBin(env)).toBe(expected);
  expect(warning).toHaveBeenCalledTimes(reason ? 1 : 0);
  if (reason) {
    expect(warning.mock.calls[0][0]).toContain(reason);
    expect(warning.mock.calls[0][0]).not.toMatch(/[\r\n]/);
  }
  warning.mockClear();
  const runCommand = vi.fn(async () => ({ ok: true, stdout: "{}", stderr: "", code: 0 }));
  const detailed = resolveClaudeBinDetailed(env);
  expect(detailed.bin).toBe(expected);
  if (reason) expect(detailed.reason).toContain(reason);
  else expect(detailed.reason).toBeUndefined();
  const checks = await claudeChecks(env, { root, runCommand });
  expect(runCommand.mock.calls).toHaveLength(2);
  for (const call of runCommand.mock.calls) expect((call as unknown[])[0]).toBe(expected);
  expect(warning).not.toHaveBeenCalled();
  const override = checks.find(check => check.id === "claude-cli-override");
  if (reason) expect(override).toMatchObject({ status: "warn", summary: expect.stringContaining(reason), action: expect.any(String) });
  else expect(override).toBeUndefined();
});

it("warns only once per distinct invalid value even across resolver entry points", () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const first = { CAMPAIGN_COUNCIL_CLAUDE_BIN: path.join(root, "first-missing") };
  const second = { CAMPAIGN_COUNCIL_CLAUDE_BIN: path.join(root, "second-missing") };
  resolveClaudeBin(first);
  resolveClaudeBinDetailed(first);
  resolveClaudeBin(second);
  resolveClaudeBinDetailed(second);
  resolveClaudeBin(first);
  expect(warning).toHaveBeenCalledTimes(2);
});
