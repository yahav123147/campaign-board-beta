import { describe, expect, it } from "vitest";
import { tokenLife } from "../../scripts/ci-token-life.mjs";

describe("token lifetime", () => {
  const now = Date.UTC(2026, 10, 30);
  const check = (expiry: string | undefined, deadline = "300") => tokenLife({ COUNCIL_ACCEPTANCE_TOKEN_EXPIRES_AT: expiry }, [deadline], () => now);
  it("accepts UTC and epoch milliseconds with strictly more than 45 spare minutes", () => {
    const expiry = now + 346 * 60_000;
    for (const value of [String(expiry), new Date(expiry).toISOString(), new Date(expiry).toISOString().replace("Z", "+00:00")]) {
      expect(check(value)).toEqual({ line: "remaining_minutes=346", code: 0 });
    }
    expect(check(String(now + 345 * 60_000))).toEqual({ line: "remaining_minutes=345", code: 1 });
    expect(check(String(now + 345.5 * 60_000))).toEqual({ line: "remaining_minutes=345", code: 0 });
    expect(check(String(now - 60_000))).toEqual({ line: "remaining_minutes=-1", code: 1 });
  });
  it.each([undefined, "", "no", "2026-02-30T00:00:00Z", "2026-11-30", "2026-11-30T01:00:00+01:00", "Infinity", "1e12"])("rejects missing or malformed expiry %s", (expiry) => {
    expect(check(expiry)).toEqual({ line: "remaining_minutes=0", code: 1 });
  });
  it.each(["", "no", "-1", "Infinity"])("rejects invalid deadline %s", (deadline) => {
    expect(check(String(now + 400 * 60_000), deadline).code).toBe(1);
  });
  it("never reads a token", () => {
    const env = { COUNCIL_ACCEPTANCE_TOKEN_EXPIRES_AT: String(now + 400 * 60_000), get CLAUDE_CODE_OAUTH_TOKEN(): string { throw new Error("secret accessed"); } };
    expect(tokenLife(env, ["300"], () => now).code).toBe(0);
  });
});
