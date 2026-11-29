"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { apiFetch } from "@/lib/clientApi";
import { useBoardName } from "@/lib/useBoardName";
import { MAX_BRIEF_CHARS } from "@/lib/inputLimits";
import { isPipeline, type AssetType, type Pipeline } from "@/types";

const ASSET_CHOICES: { value: AssetType; label: string; hint: string }[] = [
  { value: "sales-page", label: "דף מכירה", hint: "יש מחיר. כולל stack, ערבות ו-FAQ" },
  { value: "premium-lead-page", label: "דף ליד פרימיום", hint: "מועמדות ושיחת התאמה. בלי מחיר" },
  { value: "webinar-page", label: "דף וובינר", hint: "הרשמה לשידור חי במועד ידוע" },
  { value: "squeeze-page", label: "דף סקוויז", hint: "ההצעה היא צפייה או הרשמה. בלי מחיר" },
  { value: "upsell-page", label: "דף אפסייל", hint: "מוצג אחרי רכישה. הריצה נעצרת אחרי בניית הדף" },
];

const PIPELINE_CHOICES: { value: Pipeline; label: string; hint: string }[] = [
  { value: "council", label: "המועצה שעוזרת לך להשחיז רעיון גדול", hint: "דיון של 8 סוכנים וסינתזה, 9 שלבים" },
  { value: "direct", label: "דף נחיתה בלחיצת כפתור", hint: "סוכן ומבקר עם ציון לכל שלב, 4 שלבים. הבריף חייב לכלול כתובת אתר" },
];

const WORKSHOP_FIELDS: { label: string; optional?: boolean; placeholder?: string }[] = [
  { label: "למי זה מיועד" },
  { label: "הבעיה הכואבת, במילים שלהם" },
  { label: "החלום: מה הם רוצים שיקרה" },
  { label: "הדרך החדשה, ואיך קוראים לה" },
  { label: "סיפור השיווק" },
  { label: "הוכחות, ולכל אחת מקור", placeholder: 'אם אין הוכחות, כתוב "אין עדיין"' },
  { label: "ההצעה, ולאן הכפתור מוביל" },
  { label: "מי מדבר בדף ולמה מקשיבים לו" },
  { label: "הרעיון הגדול שלך", optional: true },
  { label: "הכותרת שלך", optional: true },
  { label: "קישורים" },
  { label: "טענות שאסור לכתוב" },
];

function parseWorkshopBrief(text: string) {
  const fields: Record<string, string> = {};
  const labels = WORKSHOP_FIELDS.map(({ label }) => label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const headingPattern = new RegExp(`^## (${labels.join("|")})[ \\t]*\\r?$`, "gm");
  const headings = [...text.matchAll(headingPattern)];
  const additionalText = text.slice(0, headings[0]?.index ?? text.length).trim();
  for (let i = 0; i < headings.length; i++) {
    const heading = headings[i];
    const value = text.slice(heading.index! + heading[0].length, headings[i + 1]?.index ?? text.length).trim();
    fields[heading[1]] = [fields[heading[1]], value].filter(Boolean).join("\n\n");
  }
  return { fields, additionalText };
}

export function BriefInput({ initialBrief = "", initialAssetType = "sales-page", initialPipeline }: { initialBrief?: string; initialAssetType?: AssetType; initialPipeline?: Pipeline } = {}) {
  const [freeBrief, setBrief] = useState(initialBrief);
  const [workshop, setWorkshop] = useState(false);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [additionalText, setAdditionalText] = useState("");
  const lastComposedBrief = useRef<string | null>(null);
  const composedBrief = [
    additionalText.trim(),
    ...WORKSHOP_FIELDS.flatMap(({ label }) => fields[label]?.trim() ? [`## ${label}\n${fields[label].trim()}`] : []),
  ].filter(Boolean).join("\n\n");
  const brief = workshop ? composedBrief : freeBrief;
  const switchMode = (next: boolean) => {
    if (next === workshop) return;
    if (next && freeBrief !== lastComposedBrief.current) {
      const parsed = parseWorkshopBrief(freeBrief);
      setFields(parsed.fields);
      setAdditionalText(parsed.additionalText);
    }
    if (!next) {
      lastComposedBrief.current = composedBrief;
      setBrief(composedBrief);
    }
    setWorkshop(next);
  };
  const [assetType, setAssetType] = useState<AssetType>(initialAssetType);
  const [pipeline, setPipeline] = useState<Pipeline>(initialPipeline ?? "council");
  // A click is the human's decision and the profile default never overrides it,
  // not even when the request answers late.
  const pipelineChosen = useRef(initialPipeline !== undefined);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const boardName = useBoardName();
  const router = useRouter();

  // The installation's default pipeline lives in the client profile, which is
  // a server file. Read once on mount; "council" stays the selection whenever
  // the profile is unavailable or names nothing.
  useEffect(() => {
    let cancelled = false;
    apiFetch("/api/config")
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { pipelineDefault?: unknown } | null) => {
        if (cancelled || pipelineChosen.current || !body) return;
        if (isPipeline(body.pipelineDefault)) setPipeline(body.pipelineDefault);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const submit = async () => {
    if (brief.trim().length < 10) { setError("הבריף חייב להיות לפחות 10 תווים."); return; }
    if (brief.trim().length > MAX_BRIEF_CHARS) { setError(`הבריף מוגבל ל-${MAX_BRIEF_CHARS.toLocaleString()} תווים.`); return; }
    setSubmitting(true); setError(null);
    try {
      const res = await apiFetch("/api/runs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ brief: brief.trim(), assetType, pipeline }) });
      if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error ?? "שגיאה לא ידועה"); }
      const { id } = await res.json();
      router.push(`/runs/${id}`);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); setSubmitting(false); }
  };

  return (
    <div className="max-w-2xl mx-auto px-6 py-24">
      <header className="text-center mb-12">
        <h1 className="font-display text-4xl font-medium tracking-tight mb-3" style={{ color: "var(--color-ink)" }}>{boardName}</h1>
        <p className="text-sm" style={{ color: "var(--color-ink-muted)" }}>מועצת מומחים · דיון מובנה · שלבים עם אישור אנושי</p>
      </header>

      <fieldset className="mb-6">
        <legend className="mb-3 text-sm" style={{ color: "var(--color-ink-muted)" }}>איזה דף בונים?</legend>
        <div className="flex flex-wrap gap-3">
          {ASSET_CHOICES.map((choice) => {
            const selected = assetType === choice.value;
            return (
              <button
                key={choice.value}
                type="button"
                onClick={() => setAssetType(choice.value)}
                aria-pressed={selected}
                className="flex-1 rounded-md p-3 text-right transition-colors"
                style={{
                  background: selected ? "var(--color-ink)" : "var(--color-surface)",
                  color: selected ? "var(--color-paper)" : "var(--color-ink)",
                  border: `1px solid ${selected ? "var(--color-ink)" : "var(--color-rule)"}`,
                  minWidth: "180px",
                }}
              >
                <span className="block text-[15px]">{choice.label}</span>
                <span className="block mt-1 text-xs" style={{ opacity: 0.75 }}>{choice.hint}</span>
              </button>
            );
          })}
        </div>
      </fieldset>

      <fieldset className="mb-6">
        <legend className="mb-3 text-sm" style={{ color: "var(--color-ink-muted)" }}>אופן העבודה</legend>
        <div className="flex flex-wrap gap-3">
          {PIPELINE_CHOICES.map((choice) => {
            const selected = pipeline === choice.value;
            return (
              <button
                key={choice.value}
                type="button"
                onClick={() => { pipelineChosen.current = true; setPipeline(choice.value); }}
                aria-pressed={selected}
                className="flex-1 rounded-md p-3 text-right transition-colors"
                style={{
                  background: selected ? "var(--color-ink)" : "var(--color-surface)",
                  color: selected ? "var(--color-paper)" : "var(--color-ink)",
                  border: `1px solid ${selected ? "var(--color-ink)" : "var(--color-rule)"}`,
                  minWidth: "180px",
                }}
              >
                <span className="block text-[15px]">{choice.label}</span>
                <span className="block mt-1 text-xs" style={{ opacity: 0.75 }}>{choice.hint}</span>
              </button>
            );
          })}
        </div>
      </fieldset>

      <p className="mb-6 text-sm" style={{ color: "var(--color-ink-muted)" }}>אין לך אתר? בחר במועצה. קישור לאינסטגרם בלבד נותן לבורד מעט חומר.</p>
      <div className="flex gap-3 mb-4" role="group" aria-label="איך למלא את הפרטים">
        {[{ label: "כתיבה חופשית", value: false }, { label: "מתוך הסדנה", value: true }].map(mode => (
          <button key={mode.label} type="button" aria-pressed={workshop === mode.value} onClick={() => switchMode(mode.value)} className="rounded-md border px-3 py-2" style={{ fontWeight: workshop === mode.value ? 700 : 400 }}>{mode.label}</button>
        ))}
      </div>
      {workshop ? <div className="space-y-4">
        {WORKSHOP_FIELDS.map(({ label, optional, placeholder }, index) => (
          <div key={label}>
            <label htmlFor={`workshop-${index}`} className="block mb-2 text-sm">{label}{optional ? (label === "הרעיון הגדול שלך" && pipeline === "direct" ? " (רשות, נבחן רק במועצה)" : " (רשות)") : ""}</label>
            <textarea id={`workshop-${index}`} value={fields[label] ?? ""} onChange={e => setFields({ ...fields, [label]: e.target.value })} rows={3} maxLength={MAX_BRIEF_CHARS} placeholder={placeholder} className="w-full rounded-md border p-3" />
          </div>
        ))}
        {additionalText && <div>
          <label htmlFor="additional-brief" className="block mb-2 text-sm">הטקסט שכתבת בכתיבה חופשית</label>
          <textarea id="additional-brief" value={additionalText} onChange={e => setAdditionalText(e.target.value)} rows={6} className="w-full rounded-md border p-3" />
        </div>}
      </div> : <>
      <label className="block mb-3 text-sm" style={{ color: "var(--color-ink-muted)" }}>{pipeline === "direct" ? "מה צריך לדעת כדי לבנות את הדף?" : "על איזה קמפיין מתייעצים?"}</label>
      <textarea
        value={brief}
        onChange={(e) => setBrief(e.target.value)}
        rows={14}
        maxLength={MAX_BRIEF_CHARS}
        placeholder={`העובדות הן מה שחשוב. אפשר להביא רעיון גדול משלך, והסוכנים יכולים גם להציע רעיון גדול.

חובה לדף נחיתה בלחיצת כפתור: כתובת האתר של הלקוח, ואם יש אינסטגרם גם הידית. מהאתר נאספות התמונות, הפלטה והעובדות עם המקור שלהן, ואותן אתה לא צריך להביא.

• ההצעה: מה זה, מחיר, מטבע, מבנה תשלום, אחריות, תנאי גישה ומה נכלל
• הפרזנטור: מי מדבר בגוף ראשון בדף, מה הסמכות שלו ולמה דווקא להקשיב לו
• מה המוצר עושה, שלב אחרי שלב. איך הוא לוקח את הלקוח מ-A ל-B
• הבעיה, במילים של הלקוחות עצמם. ציטוטים עדיפים על תיאור
• התועלת: מה יוצא ללקוח מזה, כפי שהוא היה מנסח את זה
• מה השתנה לאחרונה ויוצר סיבה אמיתית לעכשיו. אם אין, כתוב "אין"
• עדויות כצילומי מסך אמיתיים, ולכל אחת: האם היא על המוצר הזה או על משהו אחר
• הוכחות סמכות: עיתונות, טלוויזיה, פודקאסט, ותק. לכל אחת הטענה שהיא מוכיחה
• נכסים שקיימים פיזית: תמונות של הפרזנטור, צילומים, לוגו, מסגרות מוקאפ
• מה אסור לומר: מגבלות רגולציה, טענות שנדחו, שפה אסורה

כל טענה צריכה מקור. מספר בלי מקור הופך להנחה מסומנת בכוכבית שמחכה לאישור שלך, ודף עם עשר כוכביות הוא דף חלש.

הסוכנים רואים רק את הבריף, את פרופיל הלקוח ואת התוצרים שנשמרו בריצה. חוץ מהחוקר, אין להם גישה לרשת. אין גישה אוטומטית לקבצים, לזיכרון אישי או לחשבונות חיצוניים, וקובץ, URL או שירות זמינים רק אם ההתקנה נתנה אליהם גישה מפורשת.`}
        className="w-full rounded-md p-4 text-[15px] leading-[1.75] focus:outline-none transition-colors"
        style={{ background: "var(--color-surface)", border: "1px solid var(--color-rule)", color: "var(--color-ink)" }}
      />
      </>}
      <p className="mt-2 text-xs text-left" style={{ color: "var(--color-ink-muted)" }}>
        {brief.length.toLocaleString()} / {MAX_BRIEF_CHARS.toLocaleString()}
      </p>
      {error && <p className="mt-3 text-sm" style={{ color: "var(--color-danger)" }}>{error}</p>}

      <button
        onClick={submit}
        disabled={submitting}
        className="mt-6 w-full font-medium py-3.5 rounded-md transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
        style={{ background: "var(--color-accent)", color: "white" }}
      >
        {pipeline === "direct"
          ? (submitting ? "מתחיל לבנות את הדף…" : "צור דף נחיתה")
          : (submitting ? "מתחיל דיון…" : "התחל דיון")}
      </button>

      <p className="mt-6 text-center text-sm">
        <Link href="/archive" className="hover:underline" style={{ color: "var(--color-ink-muted)" }}>
          ארכיון הריצות הקודמות →
        </Link>
      </p>
    </div>
  );
}
