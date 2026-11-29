import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
vi.mock("@/lib/runStore", async (original) => ({ ...await original<typeof import("@/lib/runStore")>(), loadRunState: vi.fn() }));
import { loadRunState } from "@/lib/runStore";
import { GET } from "@/app/api/runs/[id]/prefill/route";
beforeEach(() => vi.clearAllMocks());
it("rejects invalid ids before reading storage", async () => {
  const response = await GET(new Request("http://localhost/api/runs/bad/prefill"), { params: Promise.resolve({ id: "../secret" }) });
  expect(response.status).toBe(400);
  expect(loadRunState).not.toHaveBeenCalled();
});
it("returns only prefill fields", async () => {
  vi.mocked(loadRunState).mockResolvedValue({ brief: "brief", assetType: "webinar-page", pipeline: "direct", messages: ["private"], clientProfile: { private: true } } as never);
  const response = await GET(new Request("http://localhost"), { params: Promise.resolve({ id: "2026-11-27-test" }) });
  expect(await response.json()).toEqual({ brief: "brief", assetType: "webinar-page", pipeline: "direct" });
});
it.each([{ host: "evil.example" }, { host: "localhost", "sec-fetch-site": "cross-site" }])("guards prefill before storage access %j", (headers) => {
  expect(proxy(new NextRequest("http://localhost/api/runs/2026-11-27-test/prefill", { headers: headers as Record<string, string> })).status).toBe(403);
  expect(loadRunState).not.toHaveBeenCalled();
});
