"use client";

import { useEffect, useState } from "react";
import { BriefInput } from "@/components/BriefInput";
import { apiFetch } from "@/lib/clientApi";
import type { AssetType, Pipeline } from "@/types";

type Prefill = { brief: string; assetType: AssetType; pipeline: Pipeline };

export function PrefilledBriefInput({ fromRun }: { fromRun?: string }) {
  const [result, setResult] = useState<{ prefill: Prefill | null } | null>(null);
  useEffect(() => {
    if (!fromRun) return;
    let cancelled = false;
    apiFetch(`/api/runs/${encodeURIComponent(fromRun)}/prefill`)
      .then(response => response.ok ? response.json() : null)
      .then((prefill: Prefill | null) => { if (!cancelled) setResult({ prefill }); })
      .catch(() => { if (!cancelled) setResult({ prefill: null }); });
    return () => { cancelled = true; };
  }, [fromRun]);
  if (fromRun && !result) return <p role="status">טוען את הבריף…</p>;
  return <BriefInput initialBrief={result?.prefill?.brief} initialAssetType={result?.prefill?.assetType} initialPipeline={result?.prefill?.pipeline} />;
}
