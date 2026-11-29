import { describe, it, expect, vi } from "vitest";
import { detectUsageLimit, UsageLimitError, usageLimitMessage } from "@/lib/usageLimit";
import { runAgentPool, classifyClaudeError, assertAgentQuorum } from "@/orchestrator/agentPool";

describe("usage limits", () => {
  it.each(["5pm", "3am (Asia/Bangkok)", "at 17:00", "Aug 8", "Nov 30, 5pm (Asia/Bangkok)"])("parses resets %s", (reset) => {
    const error = detectUsageLimit(`You've hit your limit · resets ${reset}`, "");
    expect(error).toBeInstanceOf(UsageLimitError);
    expect(error?.resetText).toBe(reset.replace(/^at /, ""));
    expect(error?.resetsAt).toBe(reset.replace(/^at /, ""));
  });
  it("parses legacy epoch", () => {
    expect(detectUsageLimit("", "Claude AI usage limit reached|1700000000")).toMatchObject({ resetText: "1700000000", resetsAt: "2023-11-14T22:13:20.000Z" });
  });
  it.each(["spend limit reached", "You've hit your budget limit", "You've reached your spend limit", "Context limit reached", "We discuss usage limit reached", "x".repeat(401) + "\nUsage limit reached"])("ignores %s", (text) => {
    expect(detectUsageLimit(text, "")).toBeUndefined();
  });
  it("bounds combined output and matches case insensitive line starts", () => {
    expect(detectUsageLimit("x".repeat(401), "Usage limit reached")).toBeUndefined();
    expect(detectUsageLimit("warning\nuSAGE limit reached", "")).toBeInstanceOf(UsageLimitError);
  });
  it("never retries and preserves the quorum reason", async () => {
    const error = detectUsageLimit("Usage limit reached · resets 5pm", "")!;
    expect(classifyClaudeError(error)).toBe("usage-limit");
    const worker = vi.fn().mockRejectedValue(error);
    const results = await runAgentPool([1], worker);
    expect(worker).toHaveBeenCalledTimes(1);
    expect(() => assertAgentQuorum(results, 1)).toThrow(error.message);
  });
});

it("does not let a retry override retry a usage limit", async () => {
  const worker = vi.fn().mockRejectedValue(new UsageLimitError());
  const sleep = vi.fn();
  const results = await runAgentPool([1], worker, { retry: { classifyError: () => "rate-limit", sleep } });
  expect(worker).toHaveBeenCalledTimes(1);
  expect(sleep).not.toHaveBeenCalled();
  expect(results[0]).toMatchObject({ ok: false, classification: "usage-limit" });
});

it("clears a streamed CLI limit from the synthesis answer on failure", async () => {
  const { runPageReducer, initialRunPageState } = await import("@/lib/runPageReducer");
  const state = runPageReducer({ ...initialRunPageState, synthesisStreaming: true, strategyDoc: "Usage limit reached" }, { type: "error", runId: "test", errorMessage: new UsageLimitError().message });
  expect(state.strategyDoc).toBe("");
  expect(state.synthesisStreaming).toBe(false);
});

it("accepts exactly 400 characters but rejects longer output", () => {
  const line = "Usage limit reached · ";
  expect(detectUsageLimit(line + ".".repeat(400 - line.length), "")).toBeInstanceOf(UsageLimitError);
  expect(detectUsageLimit(line + ".".repeat(401 - line.length), "")).toBeUndefined();
});

it("keeps only the reset text, not neighboring output or CLI advice", () => {
  const error = detectUsageLimit("warning\nYou've hit your limit · resets 5pm · upgrade your plan\nprivate text", "")!;
  expect(error.resetText).toBe("5pm");
  expect(error.message).not.toMatch(/warning|upgrade|private/);
});

it.each(["prefix [usage-limit:5pm]", "[usage-limit:5pm] suffix"])("rejects untrusted marker positions: %s", (message) => {
  expect(usageLimitMessage(message)).toBeUndefined();
});
it.each(["%3Cscript%3E", "a".repeat(41), "%FF"])("falls back to no time for invalid decoded time: %s", (time) => {
  expect(usageLimitMessage(`[usage-limit:${time}]`)).toBe(usageLimitMessage("[usage-limit:]"));
});
it("accepts the quorum wrapper", () => {
  expect(usageLimitMessage("Agent quorum not met: 0/1 succeeded; at least 1 required. First failure: [usage-limit:5pm]")).toContain("5pm");
});

it("preserves underscores in a decoded reset timezone", () => {
  const error = detectUsageLimit("You've hit your limit · resets 5pm (America/Los_Angeles)", "")!;
  expect(usageLimitMessage(error.message)).toContain("5pm (America/Los_Angeles)");
});
it.each([
  "You've hit your session limit · resets 3am (Asia/Bangkok)",
  "You've hit your weekly limit · resets Nov 30, 5pm (Asia/Bangkok)",
  "You've hit your limit · resets 5pm",
  "Goal paused · usage limit reached · send a message after it resets to continue",
  "Usage limit reached resets 5pm",
  "Usage limit reached. resets 5pm",
])("recognizes CLI suffixes: %s", line => {
  expect(detectUsageLimit(line, "")).toBeInstanceOf(UsageLimitError);
});
