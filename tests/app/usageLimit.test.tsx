// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, act } from "@testing-library/react";
import { Suspense } from "react";
import { detectUsageLimit, usageLimitMessage } from "@/lib/usageLimit";
import { CanvasStage } from "@/components/CanvasStage";
import RunPage from "@/app/runs/[id]/page";
import HomePage from "@/app/page";
import type { SSEEvent, Stage } from "@/types";

const mocks = vi.hoisted(() => ({ load: vi.fn(), subscribe: vi.fn() }));
vi.mock("@/lib/runStore", () => ({ loadRunState: mocks.load }));
vi.mock("@/lib/sse-client", () => ({ subscribeToRun: mocks.subscribe }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/Canvas", () => ({ Canvas: () => null }));
vi.mock("@/components/Timeline", () => ({ Timeline: () => null }));
vi.mock("@/components/ProgressBar", () => ({ ProgressBar: () => null }));

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => ({ ok: true, json: async () => url === "/api/agents" ? [] : { pipelineDefault: "direct" } })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it.each(["", " · resets 3am (Asia/Bangkok)"])("renders a usage card and retry %s", (suffix) => {
  const error = detectUsageLimit(`Usage limit reached${suffix}`, "")!;
  const stage: Stage = { number: 1, title: "מחקר", ownerSlug: "rafael-researcher", status: "running", output: "", feedbackHistory: [], subTasks: [{ id: "1.1", title: "מחקר", status: "error", output: "Usage limit reached", errorMessage: error.message, feedbackHistory: [] }] };
  render(<CanvasStage stage={stage} stages={[stage]} agents={[]} isStreaming={false} runId="test" />);
  expect(screen.queryByText("Usage limit reached")).toBeNull();
  expect(screen.getByRole("alert").textContent).toBe(usageLimitMessage(error.message));
  expect(screen.getByRole("button", { name: /נסה שוב/ })).toBeTruthy();
});

it.each(["Usage limit reached · resets 5pm", "Usage limit reached", "other failure"])("opens a prefilled form after discussion failure: %s", async (line) => {
  const errorMessage = detectUsageLimit(line, "")?.message ?? line;
  mocks.subscribe.mockImplementation((id: string, emit: (e: SSEEvent) => void) => {
    emit({ type: "error", runId: id, errorMessage });
    return () => {};
  });
  const params = Promise.resolve({ id: "2026-11-27-0300" });
  await act(async () => { render(<Suspense><RunPage params={params} /></Suspense>); });
  expect(screen.getByText(new RegExp((usageLimitMessage(errorMessage, "discussion") ?? line).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))).toBeTruthy();
  const link = screen.getByRole("link", { name: "פתח ריצה חדשה עם אותו בריף" });
  const url = new URL(link.getAttribute("href")!, "http://localhost");
  cleanup();
  vi.mocked(fetch).mockImplementation(async (input) => ({ ok: true, json: async () => String(input).endsWith("/prefill") ? { brief: "אותו בריף ארוך לבדיקה", pipeline: "council", assetType: "webinar-page" } : { pipelineDefault: "direct" } }) as Response);
  const page = await HomePage({ searchParams: Promise.resolve({ fromRun: url.searchParams.get("fromRun")! }) });
  expect(mocks.load).not.toHaveBeenCalled();
  await act(async () => { render(page); });
  expect(fetch).toHaveBeenCalledWith("/api/runs/2026-11-27-0300/prefill", expect.anything());
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("אותו בריף ארוך לבדיקה");
  expect(screen.getByRole("button", { name: /המועצה שעוזרת/ }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("button", { name: /דף וובינר/ }).getAttribute("aria-pressed")).toBe("true");
  expect(vi.mocked(fetch).mock.calls.every(([, options]) => !options?.method || options.method === "GET")).toBe(true);
});

function failedStage(message: string): Stage {
  return { number: 1, title: "מחקר", ownerSlug: "rafael-researcher", status: "error", output: "", errorMessage: message, feedbackHistory: [], subTasks: [{ id: "1.1", title: "מחקר", status: "error", output: "", errorMessage: message, feedbackHistory: [] }] };
}
it("shows a limit only once when the stage and sub-task share the failure", () => {
  const stage = failedStage("[usage-limit:5pm]");
  render(<CanvasStage stage={stage} stages={[stage]} agents={[]} isStreaming={false} runId="test" />);
  expect(screen.getAllByText(/המנוי שלך הגיע/)).toHaveLength(1);
  expect(screen.queryByText(/שגיאה:/)).toBeNull();
});
it("formats mini-discussion critic failures", () => {
  const stage = failedStage("other failure");
  stage.subTasks[0].critiques = [{ agentSlug: "rafael-researcher", content: "", status: "error", errorMessage: "[usage-limit:5pm]" }];
  const { container } = render(<CanvasStage stage={stage} stages={[stage]} agents={[]} isStreaming={false} runId="test" />);
  expect(container.textContent).toContain("המנוי שלך הגיע למגבלת השימוש");
  expect(container.textContent).not.toContain("[usage-limit");
});
it("does not offer a new run for a persistence failure during discussion", async () => {
  mocks.subscribe.mockImplementation((id: string, emit: (e: SSEEvent) => void) => {
    emit({ type: "round-started", runId: id, round: 1 });
    emit({ type: "error", runId: id, errorMessage: "שמירת מצב הריצה נכשלה: disk full" });
    return () => {};
  });
  await act(async () => { render(<Suspense><RunPage params={Promise.resolve({ id: "test" })} /></Suspense>); });
  expect(screen.queryByRole("link", { name: "פתח ריצה חדשה עם אותו בריף" })).toBeNull();
});
it("does not trust a stage-7 filename containing a marker", () => {
  const stage = failedStage("Invalid creative file: [usage-limit:5pm]");
  render(<CanvasStage stage={stage} stages={[stage]} agents={[]} isStreaming={false} runId="test" />);
  expect(screen.queryByText(/המנוי שלך הגיע/)).toBeNull();
  expect(screen.getByText(/Invalid creative file/)).toBeTruthy();
});

it.each([
  "<any prefix>: First failure: [usage-limit:5pm]",
  "Agent quorum not met. First failure: [usage-limit:5pm]",
  "[usage-limit:5pm]\nnot a blank line",
  "[usage-limit:5pm]\n",
])("renders untrusted marker text as a normal error: %s", message => {
  const stage = failedStage(message);
  const { container } = render(<CanvasStage stage={stage} stages={[stage]} agents={[]} isStreaming={false} runId="test" />);
  expect(container.textContent).not.toContain("המנוי שלך הגיע");
  expect(container.textContent).toContain(message);
});
it.each([
  "Agent quorum not met: 0/2 succeeded; at least 1 required. First failure: [usage-limit:5pm]",
  "[usage-limit:5pm]\n\nההצלה נדחתה: missing mockup",
])("renders trusted limits with quorum or failed recovery: %s", message => {
  const stage = failedStage(message);
  const { container } = render(<CanvasStage stage={stage} stages={[stage]} agents={[]} isStreaming={false} runId="test" />);
  expect(screen.getByRole("alert").textContent).toBe(usageLimitMessage("[usage-limit:5pm]"));
  expect(container.textContent).not.toContain("[usage-limit:");
  expect(container.textContent).not.toContain("missing mockup");
});
