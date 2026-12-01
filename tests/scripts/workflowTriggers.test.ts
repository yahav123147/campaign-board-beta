import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import childProcess from "node:child_process";
import { tokenLife } from "../../scripts/ci-token-life.mjs";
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

function workflowViolation(source: string, filename = ""): string | undefined {
  if (filename === "token-log-cleanup.yml") {
    try {
      const doc = yaml.load(source) as Record<string, any>;
      if (JSON.stringify(doc.on) !== JSON.stringify({ workflow_run: { workflows: ["WSL2 acceptance (criterion 5, real agents)"], types: ["completed"] } })) return "unexpected cleanup trigger";
      const jobs = Object.values(doc.jobs) as Record<string, any>[];
      if (jobs.length !== 1 || jobs[0].if !== "github.event.repository.private == true") return "cleanup must be private only";
      if (JSON.stringify(doc.permissions) !== JSON.stringify({ actions: "write" })) return "cleanup permissions";
      return undefined;
    } catch { return "invalid cleanup YAML"; }
  }
  return manualOnlyViolation(source) ?? parsedViolation(source);
}

const workflowFiles = fs
  .readdirSync(workflowsDir)
  .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"));

describe("private repository workflow triggers", () => {
  it("finds the workflows", () => {
    expect(workflowFiles.length).toBeGreaterThan(0);
  });

  it.each(workflowFiles)("%s stays manual-only except the private token log cleanup", (name) => {
    expect(workflowViolation(fs.readFileSync(path.join(workflowsDir, name), "utf8"), name)).toBeUndefined();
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


it("limits the workflow_run exception to the named private cleanup file", () => {
  const source = fs.readFileSync(path.join(workflowsDir, "token-log-cleanup.yml"), "utf8");
  expect(workflowViolation(source, "other.yml")).toBeTypeOf("string");
  expect(workflowViolation(source.replace("[completed]", "[requested]"), "token-log-cleanup.yml")).toBeTypeOf("string");
  expect(workflowViolation(source.replace("private == true", "private == false"), "token-log-cleanup.yml")).toBeTypeOf("string");
});

it("guards token lifetime before WSL and exports scrub in every token step", () => {
  const source = fs.readFileSync(path.join(workflowsDir, "wsl2-acceptance.yml"), "utf8");
  const doc = yaml.load(source) as Record<string, any>;
  expect(doc.concurrency).toEqual({ group: "token-jobs", "cancel-in-progress": false });
  const job = doc.jobs["wsl2-acceptance"];
  expect(job.if).toBe("github.event.repository.private == true");
  const steps = job.steps as Record<string, any>[];
  expect(steps.some(step => step.uses?.includes("upload-artifact"))).toBe(false);
  const cli = steps.find(step => step.run?.includes("npm install -g @anthropic-ai/claude-code"))!;
  expect(cli.run).toContain('@anthropic-ai/claude-code@"$COUNCIL_ACCEPTANCE_CLAUDE_VERSION"');
  for (const step of steps) {
    expect(step.run ?? "").not.toMatch(/\$(?:\{CLAUDE_CODE_OAUTH_TOKEN\}|CLAUDE_CODE_OAUTH_TOKEN)/);
    expect(step.run ?? "").not.toContain('$TESTER_KEEP');
  }
  const guard = steps.findIndex(step => step.run?.includes("ci-token-life.mjs"));
  expect(guard).toBeGreaterThanOrEqual(0);
  expect(guard).toBeLessThan(steps.findIndex(step => step.uses?.startsWith("Vampire/setup-wsl")));
  expect(steps[guard].run).toContain("ci-token-life.mjs 300");
  expect(job["timeout-minutes"]).toBe(300);
  expect(steps[guard].env.COUNCIL_ACCEPTANCE_TOKEN_EXPIRES_AT).toBe("${{ vars.COUNCIL_ACCEPTANCE_TOKEN_EXPIRES_AT }}");
  const tokenSteps = steps.filter(step => step.env?.CLAUDE_CODE_OAUTH_TOKEN);
  expect(tokenSteps[0].run).toContain("node scripts/ci-token-env-check.mjs");
  for (const step of tokenSteps) expect(step.run).toContain("export CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1");
  expect(doc.on.workflow_dispatch.inputs.flow).toMatchObject({ type: "choice", options: ["direct", "council"], default: "direct" });
  const flow = steps.find(step => step.run?.includes("node scripts/ci-wsl2-acceptance.mjs"))!;
  expect(flow.env.COUNCIL_ACCEPTANCE_FLOW).toBe("${{ inputs.flow || 'direct' }}");
  expect(flow.run).toContain('--flow "$COUNCIL_ACCEPTANCE_FLOW"');
  expect(flow.run).not.toContain("${{");
  const smoke = steps.find(step => step.run?.includes("node scripts/ci-agent-sandbox-smoke.mjs"))!;
  expect(smoke.run).not.toMatch(/tail -30|tee/);
  expect(smoke.run.match(/CI_EVIDENCE_DIR=/g)).toHaveLength(2);
});

it("deletes only triggering run logs with bounded retries and no response output", () => {
  const doc = yaml.load(fs.readFileSync(path.join(workflowsDir, "token-log-cleanup.yml"), "utf8")) as Record<string, any>;
  const job = Object.values(doc.jobs)[0] as Record<string, any>;
  expect(job["runs-on"]).toBe("ubuntu-24.04");
  expect(job["timeout-minutes"]).toBe(5);
  const step = job.steps[0];
  expect(step.env).toEqual({ REPO: "${{ github.repository }}", RUN_ID: "${{ github.event.workflow_run.id }}", GH_TOKEN: "${{ github.token }}" });
  expect(step.run).toContain('gh api -X DELETE "repos/$REPO/actions/runs/$RUN_ID/logs"');
  expect(step.run).toContain(">/dev/null 2>&1");
  expect(step.run).toContain("30 60 120");
  expect(step.run).toContain("::warning::token run logs were not deleted; delete them by hand");
  expect(step.run).toContain("sleep");
});


it("keeps council synthesis human and limits logged inputs to fixture values", () => {
  const doc = yaml.load(fs.readFileSync(path.join(workflowsDir, "wsl2-acceptance.yml"), "utf8")) as Record<string, any>;
  expect(doc.on.workflow_dispatch.inputs.brief).toBeUndefined();
  for (const key of ["site_url", "client_name", "client_fact"]) {
    expect(doc.on.workflow_dispatch.inputs[key].description).toContain("fixture values only, printed in the log");
  }
  expect(JSON.stringify(doc)).not.toContain("COUNCIL_ACCEPTANCE_BRIEF");
  const steps = doc.jobs["wsl2-acceptance"].steps as Record<string, any>[];
  const setup = steps.find(step => step.run?.includes("./setup.sh"))!;
  expect(setup.env.COUNCIL_ACCEPTANCE_FLOW).toBe("${{ inputs.flow || 'direct' }}");
  expect(setup.run).toContain('strategyByHuman: process.env.COUNCIL_ACCEPTANCE_FLOW === "council"');
  const flow = steps.find(step => step.run?.includes("node scripts/ci-wsl2-acceptance.mjs"))!;
  expect(flow.env.COUNCIL_ACCEPTANCE_SITE_URL).toBe("${{ inputs.site_url || vars.COUNCIL_ACCEPTANCE_SITE_URL }}");
  expect(flow.run).toContain('"$COUNCIL_ACCEPTANCE_FLOW" = council');
  expect(flow.run).toContain("COUNCIL_ACCEPTANCE_TIMEOUT_MINUTES=250");
  expect(flow.run).toContain("COUNCIL_ACCEPTANCE_TIMEOUT_MINUTES=240");
});


it.each(["direct", "council"])("reserves setup/cleanup and token headroom for %s", flow => {
  const doc = yaml.load(fs.readFileSync(path.join(workflowsDir, "wsl2-acceptance.yml"), "utf8")) as Record<string, any>;
  const job = doc.jobs["wsl2-acceptance"];
  const steps = job.steps as Record<string, any>[];
  const run = steps.find(step => step.run?.includes("node scripts/ci-wsl2-acceptance.mjs"))!.run;
  const assignments = run.match(/export COUNCIL_ACCEPTANCE_TIMEOUT_MINUTES=\d+[\s\S]*?\bfi\b/)![0];
  const driverMinutes = Number(childProcess.execFileSync("bash", ["-c", `${assignments}\nprintf '%s' "$COUNCIL_ACCEPTANCE_TIMEOUT_MINUTES"`], {
    env: { ...process.env, COUNCIL_ACCEPTANCE_FLOW: flow }, encoding: "utf8",
  }));
  expect(driverMinutes).toBe(flow === "council" ? 250 : 240);
  expect(driverMinutes + 45).toBeLessThanOrEqual(job["timeout-minutes"]);
  const guard = steps.find(step => step.run?.includes("ci-token-life.mjs"))!;
  const guardMinutes = guard.run.match(/ci-token-life\.mjs (\d+)/)![1];
  const threshold = job["timeout-minutes"] + 45;
  expect(threshold).toBe(345);
  expect(tokenLife({ COUNCIL_ACCEPTANCE_TOKEN_EXPIRES_AT: String(threshold * 60_000) }, [guardMinutes], () => 0).code).toBe(1);
  expect(tokenLife({ COUNCIL_ACCEPTANCE_TOKEN_EXPIRES_AT: String(threshold * 60_000 + 1) }, [guardMinutes], () => 0).code).toBe(0);
});


it.each([[0, 0], [15, 3], [15, 15]])("bounds board and Claude shutdown (board=%s, Claude=%s)", (polls, claudePolls) => {
  const doc = yaml.load(fs.readFileSync(path.join(workflowsDir, "wsl2-acceptance.yml"), "utf8")) as Record<string, any>;
  const run = doc.jobs["wsl2-acceptance"].steps.find((step: any) => step.run?.includes("node scripts/ci-wsl2-acceptance.mjs")).run;
  const cleanup = run.match(/stop_board\(\) \{[\s\S]*?^\s*\}/m)![0];
  expect(run).toContain("trap stop_board EXIT");
  // Execute the real cleanup body with inert process commands. No real process
  // is killed, and a board that never exits exercises the bounded wait.
  const script = `set -u
BOARD=12345
poll_count=0
claude_polls=0
kill() {
  if [ "$1" = -0 ]; then
    poll_count=$((poll_count + 1))
    [ "$poll_count" -le ${polls} ]
  else
    printf 'kill %s\\n' "$*"
  fi
}
sleep() { printf 'sleep %s\\n' "$*"; }
wait() { printf 'wait %s\\n' "$*"; }
pgrep() {
  if [ "$3" = -fc ]; then
    if [ "$claude_polls" -eq 0 ] || [ "$claude_polls" -le ${claudePolls} ]; then printf '2\\n'; else printf '0\\n'; fi
  else
    claude_polls=$((claude_polls + 1))
    [ "$claude_polls" -le ${claudePolls} ]
  fi
}
pkill() { printf 'pkill %s\\n' "$*"; }
${cleanup}
stop_board
printf 'polls %s\\n' "$poll_count"
printf 'claude polls %s\\n' "$claude_polls"
`;
  const output = childProcess.execFileSync("bash", ["-c", script], { encoding: "utf8" });
  const next = output.indexOf("pkill -u tester -f next dev");
  const waited = output.indexOf("wait 12345");
  const claude = output.indexOf("pkill -u tester -f (^|/)claude( |$)");
  expect(next).toBeGreaterThanOrEqual(0);
  expect(waited).toBeGreaterThan(next);
  expect(claude).toBeGreaterThan(waited);
  const killed = output.indexOf("pkill -KILL -u tester -f (^|/)claude( |$)");
  const afterTerm = output.slice(claude);
  expect(afterTerm.match(/sleep 1\n/g) ?? []).toHaveLength(claudePolls);
  expect(output).toContain(`claude polls ${Math.min(claudePolls + 1, 15)}`);
  if (claudePolls === 15) {
    expect(killed).toBeGreaterThan(output.lastIndexOf("sleep 1"));
    expect(output).toContain("sent TERM: 2; killed: 2");
  } else {
    expect(killed).toBe(-1);
    expect(output).toContain("sent TERM: 2; killed: 0");
  }
  expect(output).toContain(`polls ${polls || 1}`);
});


it('keeps the filter variant dispatch-only, public, pinned and always cleaned up', () => {
  const source = fs.readFileSync(path.join(workflowsDir, 'windows-install-filter.yml'), 'utf8');
  expect(workflowViolation(source)).toBeUndefined();
  type Step = { uses?: string; run?: string; if?: string };
  const doc = yaml.load(source) as { permissions: object; jobs: Record<string, { if: string; 'runs-on': string; 'timeout-minutes': number; steps: Step[] }> };
  const job = doc.jobs['windows-install-filter'];
  expect(job.if).toBe('github.event.repository.private == false');
  expect(job['runs-on']).toBe('windows-2025');
  expect(job['timeout-minutes']).toBe(75);
  expect(doc.permissions).toEqual({ contents: 'read' });
  for (const step of job.steps.filter((s) => s.uses)) expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
  expect(job.steps.some((s) => s.run === 'node scripts/ci-windows-install.mjs --filter')).toBe(true);
  const cleanup = job.steps.find((s) => s.if === 'always()');
  expect(cleanup?.run).toContain('node scripts/ci-windows-filter.mjs --cleanup');
  expect(cleanup?.run).toContain('finally');
});
