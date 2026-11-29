import { assertValidRunId, loadRunState } from "@/lib/runStore";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try { assertValidRunId(id); } catch {
    return Response.json({ error: "מזהה הריצה אינו תקין" }, { status: 400 });
  }
  const run = await loadRunState(id);
  if (!run) return Response.json({ error: "הריצה לא נמצאה" }, { status: 404 });
  return Response.json({ brief: run.brief, assetType: run.assetType ?? "sales-page", pipeline: run.pipeline ?? "council" }, { headers: { "Cache-Control": "no-store" } });
}
