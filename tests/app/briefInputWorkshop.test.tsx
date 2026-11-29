// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BriefInput } from "@/components/BriefInput";
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ id: "test" }) }))));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const toggle = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
it("composes fields in order, omits empty fields and submits through the existing route", async () => {
  render(<BriefInput />);
  toggle("מתוך הסדנה");
  fireEvent.change(screen.getByLabelText("למי זה מיועד"), { target: { value: "בעלי עסקים" } });
  fireEvent.change(screen.getByLabelText("הרעיון הגדול שלך (רשות)"), { target: { value: "דרך חדשה" } });
  toggle("התחל דיון");
  await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/runs", expect.objectContaining({ body: JSON.stringify({ brief: "## למי זה מיועד\nבעלי עסקים\n\n## הרעיון הגדול שלך\nדרך חדשה", assetType: "sales-page", pipeline: "council" }) })));
});
it("keeps fields and free text across repeated switches", () => {
  render(<BriefInput initialBrief="טקסט מקורי שצריך לשמור" />);
  toggle("מתוך הסדנה");
  fireEvent.change(screen.getByLabelText("למי זה מיועד"), { target: { value: "בעלי עסקים" } });
  toggle("כתיבה חופשית");
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toContain("טקסט מקורי שצריך לשמור");
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toContain("## למי זה מיועד\nבעלי עסקים");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "עריכה חופשית שצריך לשמור" } });
  toggle("מתוך הסדנה");
  expect((screen.getByLabelText("למי זה מיועד") as HTMLTextAreaElement).value).toBe("");
  toggle("כתיבה חופשית");
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toContain("עריכה חופשית שצריך לשמור");
});
it("enforces the total composed limit including headings", async () => {
  render(<BriefInput />);
  toggle("מתוך הסדנה");
  fireEvent.change(screen.getByLabelText("למי זה מיועד"), { target: { value: "א".repeat(50000) } });
  toggle("התחל דיון");
  expect(await screen.findByText(/הבריף מוגבל/)).toBeTruthy();
  expect(vi.mocked(fetch).mock.calls.some(([url]) => url === "/api/runs")).toBe(false);
});

it("reconciles edited sections once and keeps repeated switches stable", async () => {
  const edited = "## למי זה מיועד\nבעלי עסקים\n\n## הרעיון הגדול שלך\nרעיון מתוקן";
  render(<BriefInput initialBrief={edited.replace("מתוקן", "מקורי")} />);
  toggle("מתוך הסדנה");
  toggle("כתיבה חופשית");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: edited } });
  for (let i = 0; i < 3; i++) {
    toggle("מתוך הסדנה");
    expect((screen.getByLabelText("הרעיון הגדול שלך (רשות)") as HTMLTextAreaElement).value).toBe("רעיון מתוקן");
    toggle("כתיבה חופשית");
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(edited);
  }
  toggle("מתוך הסדנה");
  toggle("התחל דיון");
  await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/runs", expect.objectContaining({ body: JSON.stringify({ brief: edited, assetType: "sales-page", pipeline: "council" }) })));
});
it("clears fields when free text is cleared", () => {
  render(<BriefInput initialBrief="## למי זה מיועד\nבעלי עסקים" />);
  toggle("מתוך הסדנה");
  toggle("כתיבה חופשית");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "" } });
  toggle("מתוך הסדנה");
  expect((screen.getByLabelText("למי זה מיועד") as HTMLTextAreaElement).value).toBe("");
  toggle("כתיבה חופשית");
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
});
it.each(["direct", "council"] as const)("explains the owner idea in %s mode", (pipeline) => {
  render(<BriefInput initialPipeline={pipeline} />);
  expect(screen.getByText("אין לך אתר? בחר במועצה. קישור לאינסטגרם בלבד נותן לבורד מעט חומר.")).toBeTruthy();
  expect(screen.getByPlaceholderText(/העובדות הן מה שחשוב.*והסוכנים יכולים גם להציע רעיון גדול/)).toBeTruthy();
  toggle("מתוך הסדנה");
  expect(screen.getByLabelText(pipeline === "direct" ? "הרעיון הגדול שלך (רשות, נבחן רק במועצה)" : "הרעיון הגדול שלך (רשות)")).toBeTruthy();
});

it("keeps unmatched text separate and merges repeated exact headings once", () => {
  const extra = "פתיחה חופשית";
  render(<BriefInput initialBrief={"פתיחה חופשית\n\n## למי זה מיועד\nקהל ראשון\n\n## סעיף אחר\nמידע נוסף\n\n## למי זה מיועד\nקהל שני"} />);
  toggle("מתוך הסדנה");
  expect((screen.getByLabelText("למי זה מיועד") as HTMLTextAreaElement).value).toBe("קהל ראשון\n\n## סעיף אחר\nמידע נוסף\n\nקהל שני");
  expect((screen.getByLabelText("הטקסט שכתבת בכתיבה חופשית") as HTMLTextAreaElement).value).toBe(extra);
  for (let i = 0; i < 3; i++) {
    toggle("כתיבה חופשית");
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(extra + "\n\n## למי זה מיועד\nקהל ראשון\n\n## סעיף אחר\nמידע נוסף\n\nקהל שני");
    toggle("מתוך הסדנה");
    expect((screen.getByLabelText("הטקסט שכתבת בכתיבה חופשית") as HTMLTextAreaElement).value).toBe(extra);
  }
});

// Textareas normalize typed CRLF to LF; initial briefs also exercise raw CRLF parsing.
it.each(["\n", "\r\n"])("preserves embedded headings through two round trips (%j)", async (newline) => {
  render(<BriefInput />);
  toggle("מתוך הסדנה");
  const value = ["פתיחה", "## סיפור השיווק", "המשך", "## כותרת לא מוכרת", "סיום"].join(newline);
  fireEvent.change(screen.getByLabelText("הרעיון הגדול שלך (רשות)"), { target: { value } });
  const originalValue = (screen.getByLabelText("הרעיון הגדול שלך (רשות)") as HTMLTextAreaElement).value;
  const expected = `## הרעיון הגדול שלך\n${originalValue}`;
  for (let i = 0; i < 2; i++) {
    toggle("כתיבה חופשית");
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(expected);
    toggle("מתוך הסדנה");
    expect((screen.getByLabelText("הרעיון הגדול שלך (רשות)") as HTMLTextAreaElement).value).toBe(originalValue);
    expect((screen.getByLabelText("סיפור השיווק") as HTMLTextAreaElement).value).toBe("");
  }
  toggle("התחל דיון");
  await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/runs", expect.objectContaining({ body: JSON.stringify({ brief: expected, assetType: "sales-page", pipeline: "council" }) })));
});
it.each(["\n", "\r\n"])("parses only known headings with trailing whitespace (%j)", (newline) => {
  render(<BriefInput initialBrief={["פתיחה", "## הרעיון הגדול שלך \t", "רעיון", "## לא מוכר", "פירוט", "## קישורים", "מקור"].join(newline)} />);
  toggle("מתוך הסדנה");
  expect((screen.getByLabelText("הרעיון הגדול שלך (רשות)") as HTMLTextAreaElement).value).toBe("רעיון\n## לא מוכר\nפירוט");
  expect((screen.getByLabelText("הטקסט שכתבת בכתיבה חופשית") as HTMLTextAreaElement).value).toBe("פתיחה");
  expect((screen.getByLabelText("קישורים") as HTMLTextAreaElement).value).toBe("מקור");
});
