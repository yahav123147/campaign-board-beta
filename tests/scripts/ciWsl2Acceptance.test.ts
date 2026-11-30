import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assessEvidence,
  parseDriverArgs,
  authExpired,
  boardErrors,
  synthesisAction,
  main,
  browserProcessesSeen,
  criticBlockers,
  designReviewExcerpt,
  designReviewOutcome,
  errorActions,
  failedSubTasks,
  feedbackLockFailure,
  forgetsApproval,
  isStalled,
  latestStages,
  MAX_FEEDBACK_LOCK_RETRIES,
  MAX_FEEDBACK_ROUNDS,
  parseSseFrames,
  qaFeedbackFromOutput,
  reviewerActions,
  runIsComplete,
  sandboxProfileNetwork,
  STALL_LIMIT_MS,
} from "../../scripts/ci-wsl2-acceptance.mjs";

const stage = (number: number, status: string, subTasks: { id: string; status: string; errorMessage?: string; criticRounds?: unknown[] }[]) => ({ number, status, subTasks });

describe("parseSseFrames", () => {
  it("reads data frames, skips heartbeats and a frame cut mid-JSON", () => {
    const text = 'data: {"type":"stages-initialized","runId":"r","stages":[]}\n\n: heartbeat\n\ndata: {"type":"run-comp';
    expect(parseSseFrames(text)).toEqual([{ type: "stages-initialized", runId: "r", stages: [] }]);
  });
});

describe("latestStages", () => {
  it("returns the last stage tree carried by the events", () => {
    const events = [
      { type: "stages-initialized", stages: [stage(1, "running", [])] },
      { type: "subtask-token" },
      { type: "stages-initialized", stages: [stage(1, "approved", [])] },
    ];
    expect(latestStages(events)?.[0].status).toBe("approved");
    expect(latestStages([{ type: "subtask-token" }])).toBeUndefined();
  });
});

describe("reviewerActions", () => {
  const blocked = { round: 2, verdict: "block", reason: "requiredMockups ריק", fixes: [{ quote: "[]", rule: "רשימת מוקאפים", fix: "מוקאפ לכל מודול" }], at: "t" };
  it("approves human gates on sight, and leaves an express gate alone inside its grace period", () => {
    const stages = [
      stage(1, "awaiting-decision", [{ id: "1", status: "awaiting-decision" }]),
      stage(3, "awaiting-decision", [{ id: "3", status: "awaiting-decision" }]),
      stage(5, "running", [{ id: "5.2", status: "running" }, { id: "5.3", status: "pending" }]),
    ];
    const seen = new Map<string, number>();
    expect(reviewerActions(stages, seen, new Map(), 1_000, 500)).toEqual([{ stage: 1, subTaskId: "1", action: "approve" }]);
    expect(reviewerActions(stages, seen, new Map(), 1_200, 500)).toEqual([{ stage: 1, subTaskId: "1", action: "approve" }]);
  });
  it("approves an express gate the critic did not block once the grace period passes", () => {
    const stages = [stage(3, "awaiting-decision", [{ id: "3", status: "awaiting-decision", criticRounds: [{ round: 1, verdict: "approve", at: "t" }] }])];
    const seen = new Map<string, number>([["3:3", 0]]);
    expect(reviewerActions(stages, seen, new Map(), 600, 500)).toEqual([{ stage: 3, subTaskId: "3", action: "approve" }]);
  });
  it("sends the critic's blockers back as feedback instead of approving a blocked express gate", () => {
    // Run 35749912557: the design critic scored the brief 1/10 for an empty
    // requiredMockups list, express rightly refused, and the driver approved
    // it anyway; 5.2 then stopped the run. A reviewer sends it back.
    const stages = [stage(3, "awaiting-decision", [{ id: "3", status: "awaiting-decision", criticRounds: [blocked] }])];
    const seen = new Map<string, number>([["3:3", 0]]);
    const actions = reviewerActions(stages, seen, new Map(), 600, 500);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ stage: 3, subTaskId: "3", action: "feedback" });
    const feedback = (actions[0] as { feedback?: string }).feedback ?? "";
    expect(feedback).toContain("requiredMockups ריק");
    expect(feedback).toContain("רשימת מוקאפים: מוקאפ לכל מודול");
  });
  it("stops, naming the blocker, after the feedback budget is spent", () => {
    const stages = [stage(3, "awaiting-decision", [{ id: "3", status: "awaiting-decision", criticRounds: [blocked] }])];
    const seen = new Map<string, number>([["3:3", 0]]);
    const actions = reviewerActions(stages, seen, new Map([["3:3", MAX_FEEDBACK_ROUNDS]]), 600, 500);
    expect(actions[0]).toMatchObject({ stage: 3, subTaskId: "3", action: "stop" });
    expect((actions[0] as { reason?: string }).reason).toContain("requiredMockups ריק");
  });
  it("after the budget, a blocked design review becomes a recorded reviewer approval, never a silent one", () => {
    // Runs 35977713894 and 35995878939 stopped here; the board hands a
    // blocked review to the human, and the reviewer's choice to see the page
    // is recorded with the blockers instead of ending the run.
    const review = { schemaVersion: 1, passed: false, failing: ["רוני אבישר"], silent: [], checkedAt: "t" };
    const stages = [stage(5, "awaiting-decision", [{ id: "5.3", status: "awaiting-decision", designReview: review, output: "" } as never])];
    const seen = new Map<string, number>([["5:5.3", 0]]);
    const actions = reviewerActions(stages, seen, new Map([["5:5.3", MAX_FEEDBACK_ROUNDS]]), 600, 500);
    expect(actions[0]).toMatchObject({ stage: 5, subTaskId: "5.3", action: "approve-with-blockers" });
    expect((actions[0] as { blockers?: string }).blockers).toContain("רוני אבישר");
  });
  it("names 5.2 and 5.4 as human gates, never a running or approved task", () => {
    const stages = [stage(5, "running", [{ id: "5.2", status: "awaiting-decision" }, { id: "5.3", status: "approved" }, { id: "5.4", status: "awaiting-decision" }])];
    expect(reviewerActions(stages, new Map(), new Map(), 0)).toEqual([
      { stage: 5, subTaskId: "5.2", action: "approve" },
      { stage: 5, subTaskId: "5.4", action: "approve" },
    ]);
  });
});

describe("criticBlockers reads stage 5.3's design review", () => {
  // Run 35927734880: three design critics failed the last round, the stage
  // said a human decision was required, express refused, and this driver
  // approved because it read criticRounds only.
  const review = { schemaVersion: 1, passed: false, failing: ["רוני אבישר", "אבישי דרור", "אורי שגב"], silent: [], checkedAt: "t" };
  it("names the failing critics as blockers, and none when the review passed", () => {
    expect(criticBlockers({ designReview: review })).toContain("רוני אבישר, אבישי דרור, אורי שגב");
    expect(criticBlockers({ designReview: { ...review, passed: true, failing: [] } })).toBeNull();
    expect(criticBlockers({ designReview: { ...review, failing: [], silent: ["אורי שגב"] } })).toContain("לא הצביע");
  });
  it("sends a blocked 5.3 back as feedback with the critics' lines instead of approving it", () => {
    const output = "## סבב עיצוב 2 מתוך 2\n🔎 רוני אבישר מסתכל...\n❌ רוני אבישר: לא עובר\n⚠️ נגמרו הסבבים ועדיין יש חוסמים.\n- **פסק דין סופי:** ⚠️ נשארו חוסמים\n";
    const stages = [stage(5, "awaiting-decision", [{ id: "5.3", status: "awaiting-decision", designReview: review, output } as never])];
    const seen = new Map<string, number>([["5:5.3", 0]]);
    const actions = reviewerActions(stages, seen, new Map(), 600, 500);
    expect(actions[0]).toMatchObject({ stage: 5, subTaskId: "5.3", action: "feedback" });
    const feedback = (actions[0] as { feedback?: string }).feedback ?? "";
    expect(feedback).toContain("רוני אבישר");
    expect(feedback).toContain("❌ רוני אבישר: לא עובר");
    expect(feedback).not.toContain("מסתכל");
  });
  it("still approves a 5.3 whose design review passed", () => {
    const stages = [stage(5, "awaiting-decision", [{ id: "5.3", status: "awaiting-decision", designReview: { ...review, passed: true, failing: [] } } as never])];
    const seen = new Map<string, number>([["5:5.3", 0]]);
    expect(reviewerActions(stages, seen, new Map(), 600, 500)).toEqual([{ stage: 5, subTaskId: "5.3", action: "approve" }]);
  });
  it("excerpts only the verdict and summary lines of the last design round", () => {
    expect(designReviewExcerpt("no rounds here")).toBe("");
    const excerpt = designReviewExcerpt("## סבב עיצוב 1\n❌ א: לא עובר\n## סבב עיצוב 2\nnoise\n✅ ב: עובר\n  - סבב 2: 1/3 עברו\n");
    expect(excerpt).toBe("✅ ב: עובר\n  - סבב 2: 1/3 עברו");
    const withReasoning = designReviewExcerpt("## סבב עיצוב 2\n❌ א: לא עובר\n### 📦 סיכום\n### ⚠️ חוסמים שנשארו\n## א\nפסק דין: לא עובר\n1. [CTA] הכפתור נשבר לשתי שורות.\n");
    expect(withReasoning).toContain("❌ א: לא עובר");
    expect(withReasoning).toContain("הכפתור נשבר לשתי שורות");
    expect(withReasoning).not.toContain("### ");
  });
});

describe("criticBlockers", () => {
  it("quotes the newest round only, and nothing for an approving or absent critic", () => {
    expect(criticBlockers({ criticRounds: [] })).toBeNull();
    expect(criticBlockers({ criticRounds: [{ round: 1, verdict: "approve", at: "t" }] })).toBeNull();
    expect(criticBlockers({ criticRounds: [{ round: 1, verdict: "block", reason: "old", at: "t" }, { round: 2, verdict: "revise", reason: "new", at: "t" }] })).toBe("new");
    expect(criticBlockers({ criticRounds: [{ round: 1, verdict: "unreadable", at: "t" }] })).toContain("unreadable");
  });
});

describe("errorActions", () => {
  it("sends a failed sub-task's error back as feedback, then stops once the budget is spent", () => {
    // Run 35772211794: stage 5.3's build failed on a type error in the
    // generated page; the board's feedback route reruns an errored sub-task.
    const stages = [stage(5, "error", [{ id: "5.3", status: "error", errorMessage: "Landing build failed (exit 1): TS2322" }])];
    const first = errorActions(stages, new Map());
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ stage: 5, subTaskId: "5.3", action: "feedback" });
    expect((first[0] as { feedback?: string }).feedback).toContain("TS2322");
    const spent = errorActions(stages, new Map([["5:5.3", MAX_FEEDBACK_ROUNDS]]));
    expect(spent[0]).toMatchObject({ action: "stop" });
    expect((spent[0] as { reason?: string }).reason).toContain("TS2322");
    expect(errorActions([stage(5, "running", [{ id: "5.3", status: "running" }])], new Map())).toEqual([]);
  });
});

describe("isStalled", () => {
  it("flags a run only once nothing has changed for longer than the stall limit", () => {
    expect(isStalled(0, STALL_LIMIT_MS)).toBe(false);
    expect(isStalled(0, STALL_LIMIT_MS + 1)).toBe(true);
    expect(isStalled(1_000, 1_500, 400)).toBe(true);
    // Above the board's longest stage 5 budget (120 minutes for 5.3), so the
    // product's own agent timeout acts first.
    expect(STALL_LIMIT_MS).toBeGreaterThan(120 * 60_000);
  });
});

describe("qaFeedbackFromOutput", () => {
  it("quotes the QA report lines back as feedback, once each, and nothing without a report", () => {
    const output = [
      "🌐 פתחתי לך אותו בדפדפן.",
      "FAIL 320px overflow=28 clipped=4 orphans=0 nodims=7",
      "   clipped: DIV [-28..292] מה תקבל בשיחה",
      "FAIL 390px overflow=0 clipped=0 orphans=0 nodims=7",
      "RESULT: FAIL (6 widths)",
      "FAIL 320px overflow=28 clipped=4 orphans=0 nodims=7",
      "שער ה-QA חסם מסירה.",
    ].join("\n");
    const feedback = qaFeedbackFromOutput(output) ?? "";
    expect(feedback.startsWith("שער ה-QA נכשל.")).toBe(true);
    expect((feedback.match(/FAIL 320px/g) ?? []).length).toBe(1);
    expect(feedback).toContain("clipped: DIV");
    expect(feedback).toContain("RESULT: FAIL (6 widths)");
    expect(feedback).not.toContain("פתחתי לך");
    expect(qaFeedbackFromOutput("no report here")).toBeNull();
    expect(qaFeedbackFromOutput(undefined)).toBeNull();
  });
});

describe("forgetsApproval", () => {
  it("lets a sub-task that runs again be approved again, and keeps the record otherwise", () => {
    // Run 35912389730: 5.4's QA feedback rewound to 5.3; the rebuilt 5.3
    // waited 40 minutes because its first approval was still on record.
    expect(forgetsApproval("running")).toBe(true);
    expect(forgetsApproval("pending")).toBe(true);
    expect(forgetsApproval("awaiting-decision")).toBe(false);
    expect(forgetsApproval("approved")).toBe(false);
  });
});

describe("failedSubTasks and runIsComplete", () => {
  it("collects error sub-tasks with their message", () => {
    const stages = [stage(2, "error", [{ id: "2", status: "error", errorMessage: "claude -p exited 1" }])];
    expect(failedSubTasks(stages)).toEqual([{ stage: 2, subTaskId: "2", error: "claude -p exited 1" }]);
    expect(failedSubTasks(undefined)).toEqual([]);
  });
  it("is complete on a run-completed event or when every stage is approved, never on an empty tree", () => {
    expect(runIsComplete([], [{ type: "run-completed" }])).toBe(true);
    expect(runIsComplete([stage(1, "approved", []), stage(5, "approved", [])], [])).toBe(true);
    expect(runIsComplete([stage(1, "approved", []), stage(5, "running", [])], [])).toBe(false);
    expect(runIsComplete([], [])).toBe(false);
    expect(runIsComplete(undefined, [])).toBe(false);
  });
});

describe("sandboxProfileNetwork", () => {
  it("reads the network mode of the last profile block and tolerates a missing or broken one", () => {
    const log = 'x\n# sandbox profile\n{"network":"loopback-server"}\n# end profile\ny\n# sandbox profile\n{\n  "backend": "bubblewrap",\n  "network": "none"\n}\n# end profile\n';
    expect(sandboxProfileNetwork(log)).toBe("none");
    expect(sandboxProfileNetwork("no block")).toBeUndefined();
    expect(sandboxProfileNetwork("# sandbox profile\nnot json\n# end profile")).toBeUndefined();
  });
});

describe("designReviewOutcome", () => {
  it("reports passed, blocked, the recorded decision, or unknown", () => {
    const review = (passed: boolean) => ({ schemaVersion: 1, passed, failing: passed ? [] : ["א"], silent: [], checkedAt: "t" });
    const with53 = (r: unknown) => [stage(5, "approved", [{ id: "5.3", status: "approved", designReview: r } as never])];
    expect(designReviewOutcome(with53(review(true)), undefined).status).toBe("passed");
    expect(designReviewOutcome(with53(review(false)), undefined)).toMatchObject({ status: "blocked", detail: "blocked by א" });
    expect(designReviewOutcome(with53(review(false)), { key: "5:5.3", blockers: "x", rounds: 2 })).toMatchObject({ status: "approved-with-blockers" });
    expect(designReviewOutcome([], undefined).status).toBe("unknown");
  });
});

describe("assessEvidence", () => {
  const proven = {
    factsJsonExists: true,
    harvestImageCount: 7,
    buildLogHasSandboxedLine: true,
    buildProfileNetwork: "none",
    previewUp: true,
    previewUrl: "http://127.0.0.1:4322/p",
    previewHttpStatus: 200,
    previewOpenedLine: true,
    stripCount: 12,
    landingCommitSha: "abc123",
    runCompleted: true,
  };
  it("passes only when every checklist item is proven", () => {
    expect(assessEvidence(proven).ok).toBe(true);
    expect(assessEvidence({ ...proven, buildProfileNetwork: "https-egress" }).ok).toBe(false);
    expect(assessEvidence({ ...proven, stripCount: 0 }).ok).toBe(false);
    expect(assessEvidence({ ...proven, previewHttpStatus: 502 }).ok).toBe(false);
    expect(assessEvidence({ ...proven, landingCommitSha: undefined }).ok).toBe(false);
  });
  it("counts the Windows browser as evidence, so the item is not just an echo of the board's own line", () => {
    // The board printed "opened in the browser" for a launcher that was not
    // on PATH (run 35749912557), so the stage line alone proves nothing.
    // The tasklist capture is written after the driver exits, so an absent
    // file stays neutral here and the workflow step enforces it instead.
    const item = (facts: Record<string, unknown>) =>
      assessEvidence(facts).items.find((candidate) => candidate.id === "preview-opened-in-windows");
    expect(item(proven)?.ok).toBe(true);
    expect(item({ ...proven, windowsBrowserProcesses: 2 })?.ok).toBe(true);
    expect(item({ ...proven, windowsBrowserProcesses: 0 })?.ok).toBe(false);
    expect(item({ ...proven, previewOpenedLine: false })?.ok).toBe(false);
    expect(item({ ...proven, windowsBrowserProcesses: 0 })?.detail).toContain("0");
  });

  it("fails the final verdict when design review was approved with blockers", () => {
    const withReview = { ...proven, designReview: { status: "approved-with-blockers", detail: "after 2 feedback rounds: x" } };
    const result = assessEvidence(withReview);
    expect(result.ok).toBe(false);
    const line = result.items.find((item) => item.id === "design-review");
    expect(line).toMatchObject({ ok: false, informational: false });
    expect(line?.detail).toContain("approved-with-blockers");
  });
  it("names the failing item so the report reads without the log", () => {
    const { items } = assessEvidence({ ...proven, buildProfileNetwork: undefined });
    const item = items.find((candidate) => candidate.id === "build-network-none");
    expect(item?.ok).toBe(false);
    expect(item?.detail).toContain("(not logged)");
  });
});

describe("browserProcessesSeen", () => {
  it("counts the msedge.exe lines a tasklist capture holds", () => {
    expect(browserProcessesSeen("msedge.exe 1234 Console 1 50,000 K\nmsedge.exe 1240 Console 1 9,000 K\n")).toBe(2);
    // What tasklist.exe prints when nothing matched.
    expect(browserProcessesSeen("INFO: No tasks are running which match the specified criteria.\n")).toBe(0);
    expect(browserProcessesSeen("")).toBe(0);
  });
});

describe("feedbackLockFailure", () => {
  it("bounds the 409 retries on an errored sub-task instead of leaning on the stall clock", () => {
    // An execution lock held by a dead attempt answers 409 for ever. Nothing
    // changes, so lastChangeAt never moves and the run burned the full
    // 130-minute stall limit on a runner billed at 2x before reporting.
    expect(feedbackLockFailure("5:5.3", 1)).toBeUndefined();
    expect(feedbackLockFailure("5:5.3", MAX_FEEDBACK_LOCK_RETRIES - 1)).toBeUndefined();
    const reason = feedbackLockFailure("5:5.3", MAX_FEEDBACK_LOCK_RETRIES);
    expect(reason).toContain("5:5.3");
    expect(reason).toContain("409");
    expect(MAX_FEEDBACK_LOCK_RETRIES).toBe(6);
  });
});


describe("token driver guards", () => {
  afterEach(() => vi.restoreAllMocks());
  it("validates fixed flow and asset choices with the existing defaults", () => {
    expect(parseDriverArgs([])).toEqual({ flow: "direct", assetType: "squeeze-page" });
    expect(parseDriverArgs(["--flow", "direct", "--asset-type", "webinar-page"])).toEqual({ flow: "direct", assetType: "webinar-page" });
    expect(() => parseDriverArgs(["--flow", "council"])).toThrow("council flow needs the C2 driver (stage 9 start, flow-aware evidence)");
    for (const args of [["--flow", "bad"], ["--asset-type", "bad"], ["--flow"], ["--other", "x"]]) {
      expect(() => parseDriverArgs(args)).toThrow();
    }
  });
  it("stops after expiry without progress since expiry, but accepts progress after it", () => {
    expect(authExpired({ expiresAt: "1000", now: 1000, lastProgressAt: 900 })).toBe(false);
    expect(authExpired({ expiresAt: "1000", now: 1001, lastProgressAt: 900 })).toBe(true);
    expect(authExpired({ expiresAt: "1000", now: 1200, lastProgressAt: 1100 })).toBe(false);
    expect(authExpired({ now: 1200, lastProgressAt: 0 })).toBe(false);
  });
  it.each(["Not logged in · Please run /login", "Failed to authenticate. API Error: 401", "authentication_error", "OAuth access token is invalid.", "authentication failed"])("recognizes captured CLI auth failure: %s", (error) => {
    expect(authExpired({ now: 0, lastProgressAt: 0, errors: [error] })).toBe(true);
  });
  it("does not classify compiler or network errors as authentication", () => {
    expect(authExpired({ now: 0, lastProgressAt: 0, errors: ["TS2322", "Connection refused"] })).toBe(false);
  });
});

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
it("sends chosen flow and asset, fails fast on auth errors, and keeps details in evidence", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "driver-guards-"));
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const requests: { url: string; body?: string }[] = [];
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
    requests.push({ url: String(url), body: options?.body as string });
    if (String(url).endsWith("/api/config")) return Response.json({ pipelineDefault: "direct" });
    if (String(url).endsWith("/api/runs")) return Response.json({ id: "test-run", slug: "private-slug" }, { status: 202 });
    if (String(url).endsWith("/stream")) return new Response('data: {"type":"agent-completed","runId":"test-run","agentSlug":"strategist","round":1,"content":"","errorMessage":"Not logged in · Please run /login PRIVATE-DETAIL"}\n\n');
    return Response.json({}, { status: 404 });
  });
  try {
    const code = await main({ COUNCIL_ACCEPTANCE_SITE_URL: "https://example.test", COUNCIL_ACCEPTANCE_RUNS_DIR: root, COUNCIL_ACCEPTANCE_EVIDENCE_DIR: path.join(root, "evidence") }, ["--flow", "direct", "--asset-type", "sales-page"]);
    expect(code).toBe(1);
    expect(JSON.parse(requests.find(r => r.url.endsWith("/api/runs"))!.body!)).toMatchObject({ pipeline: "direct", assetType: "sales-page" });
    expect(requests.some(r => /feedback|decide/.test(r.url))).toBe(false);
    const logged = [...output.mock.calls, ...errors.mock.calls].flat().join("\n");
    expect(logged).toContain("AUTH_EXPIRED");
    expect(logged).not.toMatch(/PRIVATE-DETAIL|private-slug|Not logged in/);
    expect(logged.split("\n").every(line => /^(?:@@board |ACCEPTANCE:)/.test(line))).toBe(true);
    const evidence = await fs.readFile(path.join(root, "evidence", "driver.log"), "utf8");
    expect(evidence).toContain("private-slug");
    expect(evidence).toContain("PRIVATE-DETAIL");
  } finally {
    fetchMock.mockRestore(); output.mockRestore(); errors.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each([false, true])("observes agent progress before the expiry decision (progress=%s)", async (progress) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "driver-expiry-"));
  let now = 900;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url).endsWith("/api/config")) return Response.json({});
    if (String(url).endsWith("/api/runs")) {
      // Expiry while creation is in flight is not itself agent progress.
      now = 1100;
      return Response.json({ id: "r" }, { status: 202 });
    }
    if (String(url).endsWith("/stream")) {
      now = 1100;
      return new Response([
        { type: "stages-initialized", stages: [{ number: 1, status: "running", subTasks: [{ id: "1", status: "running", output: progress ? "new agent output" : "" }] }] },
        ...(progress ? [{ type: "run-completed" }] : []),
      ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
    }
    return Response.json({}, { status: 404 });
  });
  try {
    await main({ COUNCIL_ACCEPTANCE_TOKEN_EXPIRES_AT: "1000", COUNCIL_ACCEPTANCE_SITE_URL: "https://example.test", COUNCIL_ACCEPTANCE_RUNS_DIR: root, COUNCIL_ACCEPTANCE_EVIDENCE_DIR: path.join(root, "evidence") });
    const logged = output.mock.calls.flat().join("\n");
    expect(logged.includes("AUTH_EXPIRED")).toBe(!progress);
    if (!progress) expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/preview"))).toBe(false);
  } finally {
    clock.mockRestore(); fetchMock.mockRestore(); output.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});


describe("council synthesis and authentication", () => {
  it("reads real live and replayed council failures and error fields on every event type", () => {
    const event = { type: "agent-completed", runId: "r", agentSlug: "strategist", round: 1, content: "", errorMessage: "Failed to authenticate. API Error: 401" };
    for (const events of [[event], [event, { type: "synthesis-completed", content: "plan" }]]) {
      expect(authExpired({ errors: boardErrors([], events) })).toBe(true);
    }
    expect(authExpired({ errors: boardErrors([], [{ type: "unknown", error: { message: "authentication_error" } }]) })).toBe(true);
  });
  it("bounds inactivity after one late progress event", () => {
    expect(authExpired({ expiresAt: "1000", now: 1101, lastProgressAt: 1100 })).toBe(false);
    expect(authExpired({ expiresAt: "1000", now: 1100 + 10 * 60_000, lastProgressAt: 1100 })).toBe(true);
  });
  it("approves completed synthesis, blocks failed or empty synthesis, and ignores replay after stages exist", () => {
    const ready = { type: "synthesis-completed", content: "Strategy ready" };
    expect(synthesisAction([], [ready])).toBe("approve");
    expect(synthesisAction([], [{ ...ready, errorMessage: "synthesis blocked" }])).toBe("stop");
    expect(synthesisAction([], [{ ...ready, content: "" }])).toBe("stop");
    expect(synthesisAction([stage(1, "running", [])], [ready])).toBeUndefined();
    expect(synthesisAction([], [{ type: "synthesis-started" }])).toBeUndefined();
  });
  it("requires council pipeline completion after the discussion completes", () => {
    const events = [{ type: "run-completed" }];
    expect(runIsComplete([], events, "council")).toBe(false);
    expect(runIsComplete([stage(1, "running", [])], events, "council")).toBe(false);
    expect(runIsComplete([stage(1, "approved", [])], events, "council")).toBe(true);
  });
  it("finds design review for both registered flows", () => {
    const stages = [stage(5, "approved", [{ id: "5.3", status: "approved", designReview: { passed: true } } as never])];
    for (const flow of ["direct", "council"]) expect(designReviewOutcome(stages, undefined, flow).status).toBe("passed");
  });
});

it.each([false, true])("refuses council before any HTTP call or run creation (configured=%s)", async (configured) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "council-refused-"));
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not contact board"));
  try {
    const env = configured ? {
      COUNCIL_ACCEPTANCE_SITE_URL: "https://example.test",
      COUNCIL_ACCEPTANCE_RUNS_DIR: root,
      COUNCIL_ACCEPTANCE_EVIDENCE_DIR: path.join(root, "evidence"),
    } : {};
    expect(await main(env, ["--flow", "council"])).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(errors).toHaveBeenCalledWith("council flow needs the C2 driver (stage 9 start, flow-aware evidence)");
  } finally {
    fetchMock.mockRestore(); output.mockRestore(); errors.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each([
  { type: "agent-token", token: "late progress" },
  { type: "stage-token", token: "late progress" },
  { type: "critique-token", token: "late progress" },
  { type: "critic-completed" },
  { type: "future-event-completed" },
])("expires after late $type progress followed by replayed silence", async (progressEvent) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "late-progress-"));
  let now = 900;
  let snapshots = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const realTimeout = globalThis.setTimeout;
  const sleep = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms?: number) => realTimeout(callback, ms === 10_000 ? 0 : ms)) as typeof setTimeout);
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url).endsWith("/api/config")) return Response.json({});
    if (String(url).endsWith("/api/runs")) return Response.json({ id: "r" }, { status: 202 });
    if (String(url).endsWith("/stream")) {
      snapshots++;
      now = snapshots === 1 ? 1100 : 1100 + 10 * 60_000;
      if (snapshots > 2) throw new Error("expiry did not stop the driver");
      return new Response([
        { ...progressEvent, runId: "r" },
        { type: "stages-initialized", stages: [stage(1, "running", [{ id: "1", status: "running" }])] },
      ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
    }
    return Response.json({}, { status: 404 });
  });
  try {
    await main({ COUNCIL_ACCEPTANCE_TOKEN_EXPIRES_AT: "1000", COUNCIL_ACCEPTANCE_SITE_URL: "https://example.test", COUNCIL_ACCEPTANCE_RUNS_DIR: root, COUNCIL_ACCEPTANCE_EVIDENCE_DIR: path.join(root, "evidence") });
    expect(snapshots).toBe(2);
    expect(output.mock.calls.flat().join("\n")).toContain("AUTH_EXPIRED");
  } finally {
    clock.mockRestore(); sleep.mockRestore(); fetchMock.mockRestore(); output.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});
