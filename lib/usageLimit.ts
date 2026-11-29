// Seeded from CLI 2.1.328; replace with the real captured line at the first real hit.
export const USAGE_LIMIT_PHRASES = [
  "You've hit your", "You've reached your", "You're out of usage credits",
  "Usage limit reached", "Claude AI usage limit reached", "Goal paused · usage limit reached",
] as const;

const MARKER = "[usage-limit:";

export class UsageLimitError extends Error {
  readonly name = "UsageLimitError";
  constructor(readonly resetText?: string, readonly resetsAt?: string) {
    // A bounded marker survives existing error persistence and quorum wrappers.
    const date = resetsAt && /^\d{4}-/.test(resetsAt) ? new Date(resetsAt) : undefined;
    const displayTime = date && !Number.isNaN(date.getTime())
      ? `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
      : resetText;
    super(`${MARKER}${encodeURIComponent(displayTime ?? "").replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}]`);
  }
}

export function detectUsageLimit(stdout: string, stderr: string): UsageLimitError | undefined {
  const output = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
  if (output.length > 400) return;
  const line = output.split(/\r?\n/).find(line =>
    USAGE_LIMIT_PHRASES.some(phrase => {
      if (!line.toLowerCase().startsWith(phrase.toLowerCase())) return false;
      let suffix = line.slice(phrase.length);
      if (/^You've (?:hit|reached) your$/i.test(phrase)) {
        const wording = suffix.match(/^ (?:[A-Za-z0-9-]+ )?limit\b/i)?.[0];
        if (!wording || /\b(?:spend|budget) limit\b/i.test(wording)) return false;
        suffix = suffix.slice(wording.length);
      }
      return /^(?:| · .*| ?resets\b.*|\. resets\b.*|\|\d{9,11})$/i.test(suffix);
    }));
  if (!line) return;
  const epoch = line.match(/\|(\d{9,11})\s*$/)?.[1];
  if (epoch) return new UsageLimitError(epoch, new Date(Number(epoch) * 1000).toISOString());
  const reset = line.match(/\bresets\s+(?:at\s+)?(\d{1,2}(?::\d{2})?(?:\s*[ap]m)?(?:\s*\([^\r\n)]+\))?|[A-Za-z]{3,9}\s+\d{1,2}(?:,?\s+\d{4}\b)?(?:,?\s+\d{1,2}(?::\d{2})?(?:\s*[ap]m)?(?:\s*\([^\r\n)]+\))?)?)/i)?.[1];
  return new UsageLimitError(reset, reset);
}

export function usageLimitMessage(errorMessage: string, context: "stage" | "discussion" = "stage"): string | undefined {
  const encoded = errorMessage.match(/^(?:Agent quorum not met: \d+\/\d+ succeeded; at least \d+ required\. First failure: )?\[usage-limit:([A-Za-z0-9%._~-]{0,120})\](?:\r?\n\r?\n[\s\S]*)?$(?![\s\S])/)?.[1];
  if (encoded === undefined) return;
  let time = "";
  try { time = decodeURIComponent(encoded); } catch { /* Use the no-time message. */ }
  if (!/^[A-Za-z0-9_ :,/.()+-]{0,40}$/.test(time)) time = "";
  if (context === "discussion") {
    return time
      ? `המנוי שלך הגיע למגבלת השימוש. אחרי ${time} לחץ 'פתח ריצה חדשה עם אותו בריף'.`
      : "המנוי שלך הגיע למגבלת השימוש. כשהמגבלה תתאפס, לחץ 'פתח ריצה חדשה עם אותו בריף'.";
  }
  return time
    ? `המנוי שלך הגיע למגבלת השימוש. אפשר להמשיך אחרי ${time}: לחץ 'נסה שוב'.`
    : "המנוי שלך הגיע למגבלת השימוש. כשהמגבלה תתאפס, לחץ 'נסה שוב'.";
}
