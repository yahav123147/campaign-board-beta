import { afterEach, describe, it, expect, vi } from "vitest";

// הטסטים כאן מזניקים תהליך node אמיתי. תחת עומס של ריצת חבילה מלאה במקביל
// עליית תהליך יכולה לחצות 2 שניות, ואז טסט התנהגות נופל על timeout של הסוכן
// במקום על מה שהוא בודק. טסטי ה-timeout המפורשים (30ms) נשארים כמו שהם.
vi.setConfig({ testTimeout: 30_000 });
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sanitizeEnv, spawnAgent } from "@/orchestrator/spawnAgent";
import { assertAgentQuorum } from "@/orchestrator/agentPool";

// This file tests process lifecycle and argv shaping on every host; the
// release gate itself has its own platform-independent test in agentToolPlatform.test.ts.
vi.mock("@/orchestrator/platformAcceptance", () => ({ linuxLandingAccepted: () => true }));

const temporaryDirectories: string[] = [];

async function fakeClaude(source: string): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "fake-claude-"));
  temporaryDirectories.push(directory);
  const command = path.join(directory, "claude");
  await fs.writeFile(command, `#!/usr/bin/env node\n${source}\n`, { mode: 0o700 });
  return command;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {}),
    ),
  );
});

describe("sanitizeEnv", () => {
  it("passes the subprocess scrub flag only when supplied by the parent", () => {
    expect(sanitizeEnv({ NODE_ENV: "test" }).CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBeUndefined();
    expect(sanitizeEnv({ NODE_ENV: "test", CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" }).CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe("1");
  });
  it("removes ANTHROPIC_API_KEY from env", () => {
    const input = { ANTHROPIC_API_KEY: "sk-...", PATH: "/usr/bin", HOME: "/home/tester" } as unknown as NodeJS.ProcessEnv;
    const out = sanitizeEnv(input);
    expect(out.ANTHROPIC_API_KEY).toBeUndefined();
    expect(out.PATH).toBe("/usr/bin");
    expect(out.HOME).toBe("/home/tester");
  });

  it("removes ANTHROPIC_API_URL and other anthropic vars", () => {
    const input = {
      ANTHROPIC_API_KEY: "x",
      ANTHROPIC_API_URL: "y",
      ANTHROPIC_BASE_URL: "z",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_USE_VERTEX: "1",
      CLAUDE_CODE_USE_FOUNDRY: "1",
      AWS_SECRET_ACCESS_KEY: "secret",
      GITHUB_TOKEN: "secret",
      NODE_OPTIONS: "--require=/tmp/evil.js",
      PATH: "/usr/bin",
      CLAUDE_CODE_OAUTH_TOKEN: "subscription-oauth-token",
    } as unknown as NodeJS.ProcessEnv;
    const out = sanitizeEnv(input);
    expect(out.ANTHROPIC_API_KEY).toBeUndefined();
    expect(out.ANTHROPIC_API_URL).toBeUndefined();
    expect(out.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(out.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(out.CLAUDE_CODE_USE_VERTEX).toBeUndefined();
    expect(out.CLAUDE_CODE_USE_FOUNDRY).toBeUndefined();
    expect(out.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(out.GITHUB_TOKEN).toBeUndefined();
    expect(out.NODE_OPTIONS).toBeUndefined();
    expect(out.PATH).toBe("/usr/bin");
    expect(out.CLAUDE_CODE_OAUTH_TOKEN).toBe("subscription-oauth-token");
    expect(out.DISABLE_AUTOUPDATER).toBe("1");
    expect(out.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
  });
});

describe("spawnAgent process lifecycle", () => {
  it("uses the validated environment binary by default and preserves an explicit command", async () => {
    const installed = await fakeClaude('process.stdin.resume(); process.stdin.on("end", () => process.stdout.write("installed"));');
    const explicit = await fakeClaude('process.stdin.resume(); process.stdin.on("end", () => process.stdout.write("explicit"));');
    vi.stubEnv("CAMPAIGN_COUNCIL_CLAUDE_BIN", installed);
    expect((await spawnAgent({ prompt: "test", onToken: () => {}, timeoutMs: 20_000 })).fullText).toBe("installed");
    expect((await spawnAgent({ prompt: "test", command: explicit, onToken: () => {}, timeoutMs: 20_000 })).fullText).toBe("explicit");
  });
  it("sends the prompt over stdin instead of exposing it in argv", async () => {
    const command = await fakeClaude(`
let input = "";
process.stdin.on("data", chunk => input += chunk);
process.stdin.on("end", () => process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), input })));
`);
    const prompt = "private prompt with spaces";
    const result = await spawnAgent({ prompt, onToken: () => {}, command, timeoutMs: 20_000 });
    const received = JSON.parse(result.fullText);
    expect(received.input).toBe(prompt);
    expect(received.argv).not.toContain(prompt);
  });

  it("can create a text-only process isolated from inherited tools and settings", async () => {
    const command = await fakeClaude(`
process.stdin.resume();
process.stdin.on("end", () => process.stdout.write(JSON.stringify(process.argv.slice(2))));
`);
    const result = await spawnAgent({
      prompt: "plan only",
      onToken: () => {},
      command,
      timeoutMs: 20_000,
      tools: [],
      strictMcpConfig: true,
      settingSources: [],
      disableSlashCommands: true,
    });
    const argv = JSON.parse(result.fullText) as string[];
    expect(argv).toEqual(expect.arrayContaining([
      "--tools",
      "",
      "--strict-mcp-config",
      "--setting-sources",
      "",
      "--disable-slash-commands",
    ]));
  });

  it("passes bounded native sandbox settings without weakening the tool allowlist", async () => {
    const command = await fakeClaude(`
process.stdin.resume();
process.stdin.on("end", () => process.stdout.write(JSON.stringify(process.argv.slice(2))));
`);
    const settings = {
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        allowUnsandboxedCommands: false,
      },
    };
    const launch = spawnAgent({
      prompt: "assets",
      onToken: () => {},
      command,
      timeoutMs: 20_000,
      tools: ["Bash"],
      allowedTools: ["Bash"],
      disallowedTools: ["Task"],
      settings,
    });
    const result = await launch;
    const argv = JSON.parse(result.fullText) as string[];
    expect(argv).toEqual(expect.arrayContaining([
      "--tools",
      "Bash",
      "--allowedTools",
      "Bash",
      "--disallowedTools",
      "Task",
      "--settings",
      JSON.stringify(settings),
    ]));
  });

  it("rejects oversized inline settings before starting Claude", async () => {
    await expect(spawnAgent({
      prompt: "no",
      onToken: () => {},
      command: "/does/not/matter",
      settings: { value: "x".repeat(70 * 1024) },
    })).rejects.toThrow(/64KB/);
  });

  it("rejects empty and oversized prompts before starting Claude", async () => {
    await expect(spawnAgent({
      prompt: " ",
      onToken: () => {},
      command: "/does/not/matter",
    })).rejects.toThrow(/must not be empty/);
    await expect(spawnAgent({
      prompt: "x".repeat(2 * 1024 * 1024 + 1),
      onToken: () => {},
      command: "/does/not/matter",
    })).rejects.toThrow(/2MB/);
  });

  it.each([undefined, "stream-json"] as const)("keeps raw observer semantics with outputFormat=%s", async (outputFormat) => {
    const command = await fakeClaude(`
process.stdin.resume();
process.stdin.on("end", () => process.stdout.write(JSON.stringify(process.argv.slice(2))));
`);
    const chunks: string[] = [];
    const result = await spawnAgent({ prompt: "p", outputFormat, command, onToken: text => chunks.push(text), timeoutMs: 20_000 });
    expect(chunks.join("")).toBe(result.fullText);
    const args = JSON.parse(result.fullText);
    if (outputFormat) {
      expect(args.slice(args.indexOf("--output-format"), args.indexOf("--output-format") + 2)).toEqual(["--output-format", "stream-json"]);
      expect(args).toContain("--verbose");
    } else {
      expect(args).not.toContain("--output-format");
      expect(args).not.toContain("--verbose");
    }
    expect(sanitizeEnv({ NODE_ENV: "test", TMPDIR: "/tmp/control" }).TMPDIR).toBe("/tmp/control");
  });

  it.each(["", "CLI diagnostic"])("excludes raw stream-json tool results from failures with stderr=%s", async (stderr) => {
    const raw = JSON.stringify({ type: "tool_result", content: "private-tool-result" });
    const command = await fakeClaude(`
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write(${JSON.stringify(raw)});
  process.stderr.write(${JSON.stringify(stderr)});
  process.exitCode = 7;
});
`);
    const error = await spawnAgent({ prompt: "p", outputFormat: "stream-json", command, onToken: () => {}, timeoutMs: 20_000 })
      .catch((error: Error) => error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toMatch(/tool_result|private-tool-result/);
    expect((error as Error).message).toContain("7");
  });

  it("does not use stream-json stdout as a usage-limit failure reason", async () => {
    const command = await fakeClaude(`
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write("You've hit your limit · resets 3pm (tool_result private-tool-result)");
  process.exitCode = 7;
});
`);
    await expect(spawnAgent({ prompt: "p", outputFormat: "stream-json", command, onToken: () => {}, timeoutMs: 20_000 }))
      .rejects.toThrow("stream-json turn failed (exit 7)");
  });

  it("decodes UTF-8 correctly when a character is split across stdout chunks", async () => {
    const command = await fakeClaude(`
process.stdin.resume();
process.stdin.on("end", () => {
  const bytes = Buffer.from("שלום", "utf8");
  process.stdout.write(bytes.subarray(0, 1));
  setTimeout(() => process.stdout.end(bytes.subarray(1)), 5);
});
`);
    const tokens: string[] = [];
    const result = await spawnAgent({
      prompt: "utf8",
      onToken: (token) => tokens.push(token),
      command,
      timeoutMs: 20_000,
    });
    expect(result.fullText).toBe("שלום");
    expect(tokens.join("")).toBe("שלום");
  });

  // The Claude CLI prints why a turn could not run ("Not logged in", an
  // expired or invalid login, a refused connection) on stdout and leaves
  // stderr empty. The error used to end at "exited 1: ", so the board showed
  // seven failed agents and no reason (26.11.2026, Windows users on WSL2).
  it("names the CLI's own reason when it exits non-zero with nothing on stderr", async () => {
    const command = await fakeClaude(`
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write("Not logged in · Please run /login\\n");
  process.exitCode = 1;
});
`);
    await expect(
      spawnAgent({ prompt: "p", onToken: () => {}, command, timeoutMs: 20_000 }),
    ).rejects.toThrow("claude -p exited 1: Not logged in · Please run /login");
  });

  it("keeps stderr alone as the reason when stdout is a long answer", async () => {
    const command = await fakeClaude(`
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write("partial answer ".repeat(60));
  process.stderr.write("boom");
  process.exitCode = 1;
});
`);
    const error = await spawnAgent({ prompt: "p", onToken: () => {}, command, timeoutMs: 20_000 })
      .then(() => undefined, (failure: Error) => failure);
    expect(error?.message).toBe("claude -p exited 1: boom");
  });

  it("trims stderr when it is the whole reason", async () => {
    const command = await fakeClaude(`
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write("partial answer ".repeat(60));
  process.stderr.write("\\n  boom  \\n");
  process.exitCode = 1;
});
`);
    const error = await spawnAgent({ prompt: "p", onToken: () => {}, command, timeoutMs: 20_000 })
      .then(() => undefined, (failure: Error) => failure);
    expect(error?.message).toBe("claude -p exited 1: boom");
  });

  it("keeps both when stderr has a stray line and stdout is a short CLI message", async () => {
    const command = await fakeClaude(`
process.stdin.resume();
process.stdin.on("end", () => {
  process.stderr.write("warning: something minor\\n");
  process.stdout.write("Not logged in · Please run /login\\n");
  process.exitCode = 1;
});
`);
    await expect(
      spawnAgent({ prompt: "p", onToken: () => {}, command, timeoutMs: 20_000 }),
    ).rejects.toThrow("claude -p exited 1: warning: something minor | Not logged in · Please run /login");
  });

  it("treats a stderr of only whitespace as empty", async () => {
    const command = await fakeClaude(`
process.stdin.resume();
process.stdin.on("end", () => {
  process.stderr.write("\\n");
  process.stdout.write("Failed to authenticate. API Error: 401 OAuth access token is invalid.");
  process.exitCode = 1;
});
`);
    const error = await spawnAgent({ prompt: "p", onToken: () => {}, command, timeoutMs: 20_000 })
      .then(() => undefined, (failure: Error) => failure);
    expect(error?.message).toBe("claude -p exited 1: Failed to authenticate. API Error: 401 OAuth access token is invalid.");
  });

  // Codex review round 1: the quorum message used to keep the head of the
  // error, so a reason at the end of a long stdout never reached the banner.
  it("carries a reason printed after long output all the way into the quorum message", async () => {
    const command = await fakeClaude(`
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write("x".repeat(2000) + "\\nAPI Error: Connection refused");
  process.exitCode = 1;
});
`);
    const error = await spawnAgent({ prompt: "p", onToken: () => {}, command, timeoutMs: 20_000 })
      .then(() => undefined, (failure: Error) => failure);
    expect(error).toBeInstanceOf(Error);
    expect(() => assertAgentQuorum([{ ok: false, error, attempts: 1, classification: "permanent" }], 1))
      .toThrow(/First failure: [\s\S]*API Error: Connection refused$/);
  });

  it("bounds the stdout reason to its last 500 characters", async () => {
    const command = await fakeClaude(`
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write("x".repeat(2000) + "END");
  process.exitCode = 1;
});
`);
    const error = await spawnAgent({ prompt: "p", onToken: () => {}, command, timeoutMs: 20_000 })
      .then(() => undefined, (failure: Error) => failure);
    expect(error?.message.endsWith("END")).toBe(true);
    expect(error!.message.length).toBeLessThanOrEqual("claude -p exited 1: ".length + 500);
  });

  it("terminates and rejects a timed-out process", async () => {
    const command = await fakeClaude(`setInterval(() => {}, 1000);`);
    await expect(
      spawnAgent({ prompt: "hang", onToken: () => {}, command, timeoutMs: 30 }),
    ).rejects.toThrow(/timed out/i);
  });

  it("terminates descendants in the same process group on timeout", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "agent-tree-"));
    temporaryDirectories.push(directory);
    const canary = path.join(directory, "grandchild-was-alive");
    const command = await fakeClaude(`
const { spawn } = require("node:child_process");
spawn(process.execPath, ["-e", ${JSON.stringify(
      `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(canary)}, "alive"), 250); setInterval(() => {}, 1000);`,
    )}], { stdio: "ignore" });
setInterval(() => {}, 1000);
`);
    await expect(
      spawnAgent({ prompt: "hang tree", onToken: () => {}, command, timeoutMs: 30 }),
    ).rejects.toThrow(/timed out/i);
    await new Promise((resolve) => setTimeout(resolve, 350));
    await expect(fs.access(canary)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("subscription usage limits", () => {
  const phrases = ["You've hit your session limit", "You've reached your weekly limit", "You're out of usage credits", "Usage limit reached", "Claude AI usage limit reached", "Goal paused · usage limit reached"];
  for (const phrase of phrases) for (const stream of ["stdout", "stderr"]) for (const code of [0, 1]) {
    it(`${phrase} on ${stream}, exit ${code}`, async () => {
      const command = await fakeClaude(`process.stdin.resume(); process.stdin.on("end", () => { process.${stream}.write(${JSON.stringify(phrase)}); process.exitCode = ${code}; });`);
      await expect(spawnAgent({ command, prompt: "test", onToken() {}, timeoutMs: 20000 })).rejects.toMatchObject({ name: "UsageLimitError" });
    });
  }
});

it.each(["Usage limit reached · resets 17:00", "Claude AI usage limit reached|1700000000"])("carries CLI output to the rendered card: %s", async (line) => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { CanvasStage } = await import("@/components/CanvasStage");
  const { createNewRunDir, saveRunState, loadRunState } = await import("@/lib/runStore");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "usage-stage-"));
  temporaryDirectories.push(root);
  vi.stubEnv("RUNS_DIR_OVERRIDE", root);
  const command = await fakeClaude(`process.stdin.resume(); process.stdin.on("end", () => process.stdout.write(${JSON.stringify(line)}));`);
  const error = await spawnAgent({ prompt: "test", command, onToken() {}, timeoutMs: 20000 }).catch((error: Error) => error);
  expect(error).toBeInstanceOf(Error);
  const id = "2026-11-27-usage-stage";
  const run: import("@/types").Run = {
    id, slug: "usage-stage", brief: "בריף בדיקה", createdAt: new Date().toISOString(), status: "approved", currentRound: null, messages: [],
    stages: [{ number: 1, title: "מחקר", ownerSlug: "rafael-researcher", status: "error", output: "", feedbackHistory: [], subTasks: [{ id: "1.1", title: "מחקר", status: "error", output: "", feedbackHistory: [], errorMessage: (error as Error).message }] }],
  };
  await saveRunState(await createNewRunDir(id), run);
  const saved = await loadRunState(id);
  expect(saved).not.toBeNull();
  const markup = renderToStaticMarkup(createElement(CanvasStage, { stage: saved!.stages![0], stages: saved!.stages!, agents: [], isStreaming: false, runId: id }));
  const date = new Date(1700000000 * 1000);
  const time = line.includes("|") ? `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}` : "17:00";
  expect(markup).toContain(`המנוי שלך הגיע למגבלת השימוש. אפשר להמשיך אחרי ${time}:`);
  expect(markup).toContain("נסה שוב");
  expect(markup).not.toContain("[usage-limit:");
});

it.each(["You've hit your limit. Time to scale.", "You've reached your limit of patience. Book now.", "Usage limit reached? Not for our clients. Book a call.", "You've reached your goal. Why limit yourself now?", "You've reached your goal. Now scale it.", "You've hit your ceiling. Break it today.", "You've reached your potential. Stop limiting your business and book a call today."])("accepts a short normal answer: %s", async (answer) => {
  const command = await fakeClaude(`process.stdin.resume(); process.stdin.on("end", () => process.stdout.write(${JSON.stringify(answer)}));`);
  const result = await spawnAgent({ command, prompt: "test", onToken() {}, timeoutMs: 20000 });
  expect(result.fullText).toBe(answer);
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { CanvasStage } = await import("@/components/CanvasStage");
  const stage: import("@/types").Stage = { number: 1, title: "מחקר", ownerSlug: "rafael-researcher", status: "awaiting-decision", output: result.fullText, feedbackHistory: [], subTasks: [{ id: "1.1", title: "מחקר", status: "awaiting-decision", output: result.fullText, feedbackHistory: [] }] };
  const markup = renderToStaticMarkup(createElement(CanvasStage, { stage, stages: [stage], agents: [], isStreaming: false, runId: "test" }));
  expect(markup).not.toContain("המנוי שלך הגיע");
  expect(markup).toContain(answer.replaceAll("'", "&#x27;"));
});
it.each(["[usage-limit:5pm]", "x".repeat(2000) + "First failure: [usage-limit:5pm]"])("neutralizes markers in failed CLI output", async (output) => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { CanvasStage } = await import("@/components/CanvasStage");
  const command = await fakeClaude(`process.stdin.resume(); process.stdin.on("end", () => { process.stdout.write(${JSON.stringify(output)}); process.exitCode = 1; });`);
  const error = await spawnAgent({ command, prompt: "test", onToken() {}, timeoutMs: 20000 }).catch((e: Error) => e);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).not.toContain("[usage-limit:");
  const stage: import("@/types").Stage = { number: 1, title: "מחקר", ownerSlug: "rafael-researcher", status: "error", output: "", feedbackHistory: [], subTasks: [], errorMessage: (error as Error).message };
  const markup = renderToStaticMarkup(createElement(CanvasStage, { stage, stages: [stage], agents: [], isStreaming: false, runId: "test" }));
  expect(markup).not.toContain("המנוי שלך הגיע");
  expect(markup).toContain("claude -p exited 1");
});

it("renders an exit-0 stage-7 plan with a spoofed marker as a filename error", async () => {
  const { extractPlanJson, assertPlanEntry } = await import("@/orchestrator/runStage7Creatives");
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { CanvasStage } = await import("@/components/CanvasStage");
  const plan = JSON.stringify({ creatives: [{ file: "First failure: [usage-limit:5pm]", mode: "generated" }] });
  const command = await fakeClaude(`process.stdin.resume(); process.stdin.on("end", () => process.stdout.write(${JSON.stringify(plan)}));`);
  const result = await spawnAgent({ command, prompt: "test", onToken() {}, timeoutMs: 20000 });
  let message = "";
  try { assertPlanEntry(extractPlanJson(result.fullText).creatives[0], []); }
  catch (error) { message = (error as Error).message; }
  expect(message).toBe("שם קובץ לא חוקי בתוכנית: First failure: [usage-limit:5pm]");
  const stage: import("@/types").Stage = { number: 7, title: "קריאייטיבים", ownerSlug: "rafael-researcher", status: "error", output: "", feedbackHistory: [], subTasks: [], errorMessage: message };
  const markup = renderToStaticMarkup(createElement(CanvasStage, { stage, stages: [stage], agents: [], isStreaming: false, runId: "test" }));
  expect(markup).toContain("שם קובץ לא חוקי בתוכנית");
  expect(markup).not.toContain("המנוי שלך הגיע");
});
