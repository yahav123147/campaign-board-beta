import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { ClientProfile } from "@/config/clientProfile";

const mocks = vi.hoisted(() => ({ createDir: vi.fn(async () => "/safe/run"), save: vi.fn(), create: vi.fn(), discussion: vi.fn(async () => ({ ok: true })), stage: vi.fn(async () => ({ ok: true })) }));
vi.mock("@/lib/runStore", () => ({ createNewRunDir: mocks.createDir, saveBrief: mocks.save }));
vi.mock("@/orchestrator/runRegistry", () => ({ createRun: mocks.create, updateRun: vi.fn(), flushPersistence: vi.fn(), listRunSummaries: vi.fn() }));
vi.mock("@/orchestrator/runDiscussion", () => ({ startDiscussionExecution: mocks.discussion }));
vi.mock("@/orchestrator/runStage", () => ({ startStageExecution: mocks.stage }));
vi.mock("@/config/clientProfile", async (original) => ({ ...await original<typeof import("@/config/clientProfile")>(), loadClientProfile: vi.fn() }));
vi.mock("@/orchestrator/stageRegistry", async (original) => {
  const mod = await original<typeof import("@/orchestrator/stageRegistry")>();
  return { ...mod, stageRegistryFor: vi.fn(mod.stageRegistryFor) };
});
import { POST } from "@/app/api/runs/route";
import { loadClientProfile, validateClientProfile } from "@/config/clientProfile";
import { stageRegistryFor } from "@/orchestrator/stageRegistry";

let profile: ClientProfile;
beforeEach(() => {
  vi.clearAllMocks();
  profile = validateClientProfile({
    schemaVersion: 1,
    tenant: { id: "acme", displayName: "Acme", locale: "he-IL", timezone: "Asia/Jerusalem" },
    brand: { publicName: "Acme", facts: ["עובדה מאומתת"] },
    policies: { contentRules: [], advertisingRules: [], operationalRules: [], capabilities: { landingPageBuild: true, metaPixelRead: false, metaCampaignCreatePaused: false } },
    landing: { workspacePath: "/safe/landing", designStandardPath: "design.md", qaScriptPath: "qa.mjs" },
  });
  vi.mocked(loadClientProfile).mockImplementation(async () => profile);
});
function post(pipeline?: string) {
  return POST(new NextRequest("http://localhost/api/runs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ brief: "דף מכירה לדוגמה https://example.com", pipeline }) }));
}

it.each(["direct", "council", undefined])("refuses %s before allocating files or starting work when landing is disabled", async (pipeline) => {
  profile = { ...profile, policies: { ...profile.policies, capabilities: { ...profile.policies.capabilities, landingPageBuild: false } } };
  const response = await post(pipeline);
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ code: "STAGE5_NOT_READY", error: "בניית הדפים לא הופעלה בהתקנה הזאת. צריך להפעיל אותה מחדש בעזרת Claude Code ולנסות שוב." });
  for (const fn of Object.values(mocks)) expect(fn).not.toHaveBeenCalled();
});
it.each(["workspacePath", "designStandardPath", "qaScriptPath"] as const)("refuses missing %s even with the policy enabled", async (key) => {
  profile = { ...profile, landing: { ...profile.landing, [key]: undefined } };
  expect((await post("council")).status).toBe(409);
  expect(mocks.createDir).not.toHaveBeenCalled();
});
it.each(["direct", "council"])("allows a ready %s run", async (pipeline) => {
  expect((await post(pipeline)).status).toBe(202);
  expect(mocks.createDir).toHaveBeenCalledOnce();
});
it("honors the active profile's default pipeline", async () => {
  profile = { ...profile, pipeline: { default: "direct" } };
  profile = { ...profile, policies: { ...profile.policies, capabilities: { ...profile.policies.capabilities, landingPageBuild: false } } };
  expect((await post()).status).toBe(409);
  expect(stageRegistryFor).toHaveBeenCalledWith("sales-page", "direct");
});
it("allows a pipeline whose registry never reaches stage 5", async () => {
  profile = { ...profile, policies: { ...profile.policies, capabilities: { ...profile.policies.capabilities, landingPageBuild: false } } };
  vi.mocked(stageRegistryFor).mockReturnValueOnce([]);
  expect((await post("council")).status).toBe(202);
  expect(mocks.discussion).toHaveBeenCalledOnce();
});
