import { PrefilledBriefInput } from "@/components/PrefilledBriefInput";

export default async function HomePage({ searchParams }: {
  searchParams: Promise<{ fromRun?: string | string[] }>;
}) {
  const { fromRun } = await searchParams;
  return <PrefilledBriefInput key={typeof fromRun === "string" ? fromRun : "new"} fromRun={typeof fromRun === "string" ? fromRun : undefined} />;
}
