import { beforeEach, expect, it, vi } from "vitest";
import { runFeedbackCycle } from "@/orchestrator/runFeedbackCycle";
import { runDiscussion } from "@/orchestrator/runDiscussion";
import { getRun, updateRun } from "@/orchestrator/runRegistry";
import { spawnAgent } from "@/orchestrator/spawnAgent";
import { saveStrategy } from "@/lib/runStore";
import { eventBus } from "@/orchestrator/eventBus";
vi.mock("@/orchestrator/runRegistry", () => ({ getRun: vi.fn(), updateRun: vi.fn() }));
vi.mock("@/orchestrator/loadAgents", () => ({ loadAgents: async () => [
  { slug: "speaker", active: true, systemPrompt: "דבר" },
  { slug: "synthesizer", active: true, systemPrompt: "סכם" },
] }));
vi.mock("@/orchestrator/spawnAgent", () => ({ spawnAgent: vi.fn() }));
vi.mock("@/orchestrator/copyStandard", () => ({ readCopyStandard: async () => "", copyStandardBase: () => "" }));
vi.mock("@/lib/runStore", () => ({ saveStrategy: vi.fn(), saveTranscript: vi.fn(), appendLog: vi.fn(async () => {}) }));
vi.mock("@/orchestrator/eventBus", () => ({ eventBus: { emit: vi.fn() } }));
beforeEach(() => vi.clearAllMocks());
it("carries the owner's explanation into the saved and displayed synthesis gate document", async () => {
  vi.mocked(getRun).mockReturnValue({ brief: "## הרעיון הגדול שלך\nדרך חדשה" } as ReturnType<typeof getRun>);
  const document = "## ההחלטה על הרעיון שלך\nשמרנו על הרעיון כי הוא מתאים לקהל.";
  vi.mocked(spawnAgent).mockImplementation(async ({ prompt }) => ({
    fullText: prompt.includes("המועמד הראשון") ? document : "עמדה",
  }) as Awaited<ReturnType<typeof spawnAgent>>);
  await runDiscussion("owner", "/tmp/owner");
  expect(saveStrategy).toHaveBeenCalledWith("/tmp/owner", document);
  expect(updateRun).toHaveBeenCalledWith("owner", expect.objectContaining({ strategyDoc: document, status: "awaiting-decision" }));
  expect(eventBus.emit).toHaveBeenCalledWith("owner", { type: "synthesis-completed", runId: "owner", content: document });
});

it.each([true, false])("reports missing explanation only when owner has idea: %s", async (hasIdea) => {
  vi.mocked(getRun).mockReturnValue({ brief: hasIdea ? "## הרעיון הגדול שלך\nדרך חדשה" : "עובדות בלבד" } as ReturnType<typeof getRun>);
  vi.mocked(spawnAgent).mockResolvedValue({ fullText: "אסטרטגיה" } as Awaited<ReturnType<typeof spawnAgent>>);
  await runDiscussion("owner", "/tmp/owner");
  const expected = hasIdea ? "אסטרטגיה\n\nהמועצה לא הסבירה את ההחלטה על הרעיון שלך." : "אסטרטגיה";
  expect(saveStrategy).toHaveBeenLastCalledWith("/tmp/owner", expected);
  expect(eventBus.emit).toHaveBeenCalledWith("owner", { type: "synthesis-completed", runId: "owner", content: expected });
});
it.each([true, false])("feedback detects only the original owner brief: %s", async (hasIdea) => {
  vi.mocked(getRun).mockReturnValue({ brief: hasIdea ? "## הרעיון הגדול שלך\nרעיון שלי" : "עובדות בלבד", strategyDoc: "## הרעיון הגדול שלך\nרעיון של המודל", messages: [] } as unknown as ReturnType<typeof getRun>);
  vi.mocked(spawnAgent).mockClear().mockResolvedValue({ fullText: "אסטרטגיה" } as Awaited<ReturnType<typeof spawnAgent>>);
  await runFeedbackCycle("owner", "/tmp/owner", "## הרעיון הגדול שלך\nציטוט במשוב");
  const prompt = vi.mocked(spawnAgent).mock.calls.at(-1)![0].prompt;
  expect(prompt.includes("המועמד הראשון")).toBe(hasIdea);
});

it.each(["discussion", "feedback"])("finalizes owner notices in %s", async (execute) => {
  for (const hasIdea of [true, false]) {
    for (const heading of ["", "## ההחלטה על הרעיון שלך:", "### ההחלטה על הרעיון שלך", "## **ההחלטה על הרעיון שלך**\r"]) {
      vi.clearAllMocks();
      vi.mocked(getRun).mockReturnValue({ brief: hasIdea ? "## הרעיון הגדול שלך \t\r\nרעיון שלי" : "עובדות בלבד", strategyDoc: "## הרעיון הגדול שלך\nרעיון של המודל", messages: [] } as unknown as ReturnType<typeof getRun>);
      const document = heading ? `${heading}\nשמרנו על הרעיון כי הוא מתאים לקהל.` : "אסטרטגיה";
      vi.mocked(spawnAgent).mockResolvedValue({ fullText: document } as Awaited<ReturnType<typeof spawnAgent>>);
      if (execute === "discussion") await runDiscussion("owner", "/tmp/owner");
      else await runFeedbackCycle("owner", "/tmp/owner", "## הרעיון הגדול שלך\nציטוט במשוב");
      const expected = hasIdea && !heading ? `${document}\n\nהמועצה לא הסבירה את ההחלטה על הרעיון שלך.` : document;
      expect(saveStrategy).toHaveBeenLastCalledWith("/tmp/owner", expected);
      expect(updateRun).toHaveBeenCalledWith("owner", expect.objectContaining({ strategyDoc: expected, status: "awaiting-decision" }));
      expect(eventBus.emit).toHaveBeenCalledWith("owner", { type: "synthesis-completed", runId: "owner", content: expected });
    }
  }
});
