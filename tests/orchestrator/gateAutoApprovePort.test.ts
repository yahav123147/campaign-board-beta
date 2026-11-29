import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/config/clientProfile", () => ({
  loadClientProfile: vi.fn(async () => ({ gates: { policy: "express" } })),
}));
vi.mock("@/orchestrator/runRegistry", () => ({ getRun: vi.fn() }));
vi.mock("@/orchestrator/eventBus", () => ({ eventBus: { onAny: vi.fn() } }));

describe("express approval port", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.stubGlobal("__councilExpressGatesInstalled", false);
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    { configured: "4500", expected: "4500" },
    { configured: undefined, expected: "3000" },
  ])("posts to port $expected with a matching Origin", async ({ configured, expected }) => {
    vi.stubEnv("PORT", configured);
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { installExpressGateAutoApprover } = await import("@/orchestrator/gateAutoApprove");
    const { eventBus } = await import("@/orchestrator/eventBus");
    installExpressGateAutoApprover();
    const listener = vi.mocked(eventBus.onAny).mock.calls.at(-1)![0];
    listener({ type: "subtask-completed", runId: "custom-port-run", stageNumber: 1, subTaskId: "1", content: "routine output" });
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `http://127.0.0.1:${expected}/api/runs/custom-port-run/stages/1/subtasks/1/decide`,
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Origin: `http://127.0.0.1:${expected}` }),
        body: JSON.stringify({ action: "approve" }),
      }),
    );
  });

  it.each([undefined, false, true])("preserves routine gates with strategyByHuman=%s", async (strategyByHuman) => {
    const { loadClientProfile } = await import("@/config/clientProfile");
    vi.mocked(loadClientProfile).mockResolvedValue({ gates: { policy: "express", strategyByHuman } } as Awaited<ReturnType<typeof loadClientProfile>>);
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { installExpressGateAutoApprover } = await import("@/orchestrator/gateAutoApprove");
    const { eventBus } = await import("@/orchestrator/eventBus");
    installExpressGateAutoApprover();
    const listener = vi.mocked(eventBus.onAny).mock.calls.at(-1)![0];
    listener({ type: "synthesis-completed", runId: "owner", content: "רעיון" });
    await vi.advanceTimersByTimeAsync(20000);
    expect(fetchMock).toHaveBeenCalledTimes(strategyByHuman ? 0 : 1);
    if (!strategyByHuman) expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/\/owner\/decide$/), expect.anything());
    fetchMock.mockClear();
    listener({ type: "subtask-completed", runId: "owner", stageNumber: 1, subTaskId: "1", content: "routine" });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
