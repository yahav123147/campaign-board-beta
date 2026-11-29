import { expect, it, vi } from "vitest";
import { detectUsageLimit } from "@/lib/usageLimit";

const mocks = vi.hoisted(() => ({ update: vi.fn(), emit: vi.fn(), spawn: vi.fn() }));
vi.mock("@/orchestrator/runRegistry", () => ({
  getRun: () => ({ brief: "בריף", clientProfile: { discussion: { rounds: 1 } } }),
  updateRun: mocks.update,
}));
vi.mock("@/orchestrator/loadAgents", () => ({ loadAgents: async () => [
  { slug: "yoni-strategist", active: true, systemPrompt: "test" },
  { slug: "synthesizer", active: true, systemPrompt: "test" },
] }));
vi.mock("@/orchestrator/copyStandard", () => ({ readCopyStandard: async () => "", copyStandardBase: () => "" }));
vi.mock("@/orchestrator/promptBuilder", () => ({ buildAgentPrompt: () => "test", buildSynthesizerPrompt: () => "test" }));
vi.mock("@/orchestrator/spawnAgent", () => ({ spawnAgent: mocks.spawn }));
vi.mock("@/orchestrator/eventBus", () => ({ eventBus: { emit: mocks.emit } }));
vi.mock("@/lib/runStore", () => ({ saveTranscript: vi.fn(), saveStrategy: vi.fn(), appendLog: vi.fn() }));
import { runDiscussion } from "@/orchestrator/runDiscussion";

it("persists and emits a usage-limit discussion failure without retrying", async () => {
  const error = detectUsageLimit("Usage limit reached · resets 5pm", "")!;
  mocks.spawn.mockRejectedValue(error);
  await expect(runDiscussion("run", "/tmp/run")).rejects.toThrow(error.message);
  expect(mocks.spawn).toHaveBeenCalledTimes(1);
  expect(mocks.update).toHaveBeenCalledWith("run", { status: "error", errorMessage: expect.stringContaining(error.message) });
  expect(mocks.emit).toHaveBeenCalledWith("run", { type: "error", runId: "run", errorMessage: expect.stringContaining(error.message) });
});
