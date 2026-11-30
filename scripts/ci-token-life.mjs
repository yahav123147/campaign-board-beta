#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Accept only an explicit UTC instant or integer epoch milliseconds. */
export function parseTokenExpiry(value) {
  if (typeof value !== "string" || !value) return undefined;
  if (/^\d+$/.test(value)) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number <= 8.64e15 ? number : undefined;
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|\+00:00)$/.test(value)) return undefined;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return undefined;
  // Date.parse normalizes invalid calendar days, so require a round trip.
  const normalized = value.replace(/(?:\.(\d{1,3}))?(?:Z|\+00:00)$/, (_, fraction) => `.${(fraction ?? "").padEnd(3, "0")}Z`);
  return new Date(time).toISOString() === normalized ? time : undefined;
}

/** Clock injection is for offline tests; the command always uses the real clock. */
export function tokenLife(env, argv, now = Date.now) {
  const expiry = parseTokenExpiry(env.COUNCIL_ACCEPTANCE_TOKEN_EXPIRES_AT);
  const deadline = argv.length === 1 && /^\d+(?:\.\d+)?$/.test(argv[0]) ? Number(argv[0]) : NaN;
  const remaining = expiry === undefined ? NaN : (expiry - now()) / 60_000;
  return {
    line: `remaining_minutes=${Number.isFinite(remaining) ? Math.floor(remaining) : 0}`,
    code: Number.isFinite(deadline) && deadline > 0 && remaining > deadline + 45 ? 0 : 1,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = tokenLife(process.env, process.argv.slice(2));
  console.log(result.line);
  process.exitCode = result.code;
}
