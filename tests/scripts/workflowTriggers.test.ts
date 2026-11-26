import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Private-repo Actions minutes are paid (macOS and Windows runners above all).
// Install plan v6 9.3: every workflow in this private repository runs only on
// manual dispatch, so a push or a pull request never spends money by itself.

const workflowsDir = path.resolve(__dirname, "../../.github/workflows");
const yaml = createRequire(import.meta.url)("js-yaml") as { load(source: string): unknown };

const TOP_LEVEL_ON = /^(?:on|"on"|'on'|true|"true"|'true')\s*:/;
const COMMENT_OR_BLANK = /^\s*(?:#.*)?$/;
const DISPATCH_KEY = /^ {2}workflow_dispatch:\s*(?:#.*)?$/;
const INPUTS_LINE = /^ {4,}\S/;

/**
 * Fail closed, without a YAML parser: the only accepted trigger shape is a
 * single top-level `on:` block whose one key is `workflow_dispatch` (its
 * inputs, indented four spaces or more, may follow). Anything else, including
 * quoted keys, a tab, a flow mapping or an anchor, is reported, because each
 * of those can hide another event from a simple reader.
 */
function manualOnlyViolation(source: string): string | undefined {
  const lines = source.replace(/^\uFEFF/, "").split(/\r?\n/);
  const starts = lines.flatMap((line, index) => (TOP_LEVEL_ON.test(line) ? [index] : []));
  if (starts.length !== 1) return `expected one top-level on: key, found ${starts.length}`;
  const start = starts[0];
  if (!/^on:\s*(?:#.*)?$/.test(lines[start])) return `on: must be a plain block key: ${lines[start]}`;

  let dispatchSeen = false;
  for (const line of lines.slice(start + 1)) {
    if (COMMENT_OR_BLANK.test(line)) continue;
    if (/^\S/.test(line)) break;
    if (DISPATCH_KEY.test(line)) {
      if (dispatchSeen) return "workflow_dispatch appears twice";
      dispatchSeen = true;
      continue;
    }
    if (dispatchSeen && INPUTS_LINE.test(line) && !line.includes("\t")) continue;
    return `unexpected line in the on: block: ${line}`;
  }
  return dispatchSeen ? undefined : "no workflow_dispatch key";
}

/** The same rule on the parsed document, so text tricks cannot hide an event. */
function parsedViolation(source: string): string | undefined {
  if (/\r(?!\n)|[\u0085\u2028\u2029]/.test(source)) return "unsupported line break character";
  let document: unknown;
  try {
    document = yaml.load(source);
  } catch (error) {
    return `not valid YAML: ${(error as Error).message.split("\n")[0]}`;
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) return "root is not a mapping";
  const record = document as Record<string, unknown>;
  const triggerKeys = Object.keys(record).filter((key) => key === "on" || key === "true");
  if (triggerKeys.length !== 1 || triggerKeys[0] !== "on") return "expected exactly one on key";
  const on = record.on;
  if (!on || typeof on !== "object" || Array.isArray(on)) return "on is not a mapping";
  const events = Object.keys(on);
  if (events.length !== 1 || events[0] !== "workflow_dispatch") return `events: ${events.join(", ")}`;
  return undefined;
}

function workflowViolation(source: string): string | undefined {
  return manualOnlyViolation(source) ?? parsedViolation(source);
}

const workflowFiles = fs
  .readdirSync(workflowsDir)
  .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"));

describe("private repository workflow triggers", () => {
  it("finds the workflows", () => {
    expect(workflowFiles.length).toBeGreaterThan(0);
  });

  it.each(workflowFiles)("%s runs only on manual dispatch", (name) => {
    expect(workflowViolation(fs.readFileSync(path.join(workflowsDir, name), "utf8"))).toBeUndefined();
  });

  it("accepts manual dispatch with inputs and comments", () => {
    expect(
      workflowViolation(
        "name: x\n# note\non:\n  workflow_dispatch:\n    inputs:\n# column zero\n      a:\n        required: false\n\njobs:\n",
      ),
    ).toBeUndefined();
  });

  it.each([
    ["inline list", "on: [push, workflow_dispatch]\njobs:\n"],
    ["inline scalar", "on: push\njobs:\n"],
    ["flow mapping", "on: {workflow_dispatch: {}, push: {}}\njobs:\n"],
    ["anchor", "on: &t\n  workflow_dispatch:\njobs:\n"],
    ["block push", "on:\n  push:\n    paths:\n      - a\n  workflow_dispatch:\njobs:\n"],
    ["push after a column-zero comment", "on:\n  workflow_dispatch:\n# note\n  push:\njobs:\n"],
    ["double-quoted key", 'on:\n  workflow_dispatch:\n  "push":\njobs:\n'],
    ["single-quoted key", "on:\n  workflow_dispatch:\n  'schedule':\njobs:\n"],
    ["space before the colon", "on:\n  workflow_dispatch:\n  push :\njobs:\n"],
    ["tab before the colon", "on:\n  workflow_dispatch:\n  push\t:\njobs:\n"],
    ["tab indent", "on:\n  workflow_dispatch:\n\tpush:\njobs:\n"],
    ["merge key", "on:\n  workflow_dispatch:\n  <<: *events\njobs:\n"],
    ["quoted on", '"on":\n  push:\njobs:\n'],
    ["second on", "on:\n  workflow_dispatch:\njobs:\n  a:\non:\n  push:\n"],
    ["true as on", "true:\n  push:\njobs:\n"],
    ["no dispatch", "on:\njobs:\n"],
    ["lone carriage return", "on:\n  workflow_dispatch:\n    inputs: {}\r  push:\njobs:\n  a:\n    runs-on: x\n"],
    ["line separator", "on:\n  workflow_dispatch:\n    inputs: {}\u2028  push:\njobs:\n"],
    [
      "trigger block inside a quoted string",
      '{on: push, name: "\non:\n  workflow_dispatch:\n",\njobs: {test: {runs-on: x, steps: [{run: echo}]}}}\n',
    ],
    ["duplicate on key", "on:\n  workflow_dispatch:\njobs:\n  a:\n    runs-on: x\n\"on\": push\n"],
  ])("refuses %s", (_label, source) => {
    expect(workflowViolation(source)).toBeTypeOf("string");
  });
});
