import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { pathToFileURL } from "node:url";

const exec = promisify(execFile);
const roots: string[] = [];
const token = "fake-private-token-123";
const script = path.resolve("scripts/ci-token-env-check.mjs");
let harness: string;
beforeAll(async () => {
  harness = await fs.mkdtemp(path.join(os.tmpdir(), "token-harness-"));
  await fs.mkdir(path.join(harness, "config"));
  await fs.mkdir(path.join(harness, "scripts"));
  // Only this disposable fake-agent host opens the Linux release gate.
  await fs.writeFile(path.join(harness, "config/platform-acceptance.json"), '{"linuxLanding":true}');
  await fs.copyFile("scripts/process-tree-supervisor.mjs", path.join(harness, "scripts/process-tree-supervisor.mjs"));
});
afterAll(async () => { await fs.rm(harness, { recursive: true, force: true }); });
async function checkTokenEnvironment(options: { env: NodeJS.ProcessEnv; command: string; timeoutMs?: number }) {
  const source = `const { checkTokenEnvironment } = await import(${JSON.stringify(pathToFileURL(script).href)});
    console.log(await checkTokenEnvironment({ timeoutMs: ${options.timeoutMs ?? 5000} }));`;
  const result = await exec(process.execPath, ["--input-type=module", "-e", source], {
    cwd: harness,
    env: { ...options.env, CAMPAIGN_COUNCIL_CLAUDE_BIN: options.command },
  });
  expect(result.stderr).toBe("");
  expect(["true\n", "false\n"]).toContain(result.stdout);
  return result.stdout === "true\n";
}
async function fake(source: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "token-env-"));
  roots.push(root);
  const command = path.join(root, "claude");
  await fs.writeFile(command, `#!/usr/bin/env node\nconst emit = events => process.stdout.write(events.map(e => JSON.stringify(e)).join("\\n") + "\\n");
const result = (output = "PATH=/bin\\nTMPDIR=" + process.env.TMPDIR) => [
  {type:"assistant",message:{content:[{type:"tool_use",id:"env-1",name:"Bash",input:{command:"env"}}]}},
  {type:"user",message:{content:[{type:"tool_result",tool_use_id:"env-1",is_error:false,content:output}]}},
  {type:"result",subtype:"success",is_error:false,result:"PATH=/bin"}
];
let prompt = ""; process.stdin.on("data", chunk => prompt += chunk); process.stdin.on("end", () => { ${source} });`, { mode: 0o700 });
  return { command, root };
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });

describe("one-time token environment check through the product spawn path", () => {
  it.each([
    ["token only in tool result", 'emit(result("PATH=/bin\\nTMPDIR=" + process.env.TMPDIR + "\\nCLAUDE_CODE_OAUTH_TOKEN=" + process.env.CLAUDE_CODE_OAUTH_TOKEN));', false],
    ["name on stderr", 'emit(result()); process.stderr.write("CLAUDE_CODE_OAUTH_TOKEN");', false],
    ["value after stderr retention limit", 'emit(result()); process.stderr.write("x".repeat(1024 * 1024) + process.env.CLAUDE_CODE_OAUTH_TOKEN);', false],
    ["split value on stderr", 'emit(result()); process.stderr.write(process.env.CLAUDE_CODE_OAUTH_TOKEN.slice(0, 8)); setTimeout(() => process.stderr.end(process.env.CLAUDE_CODE_OAUTH_TOKEN.slice(8)), 10);', false],
    ["TMPDIR rewritten but COLORTERM preserved", 'emit(result("TMPDIR=/tmp/claude\\nCOLORTERM=" + process.env.COLORTERM));', true],
    ["COLORTERM not on own line", 'emit(result("NOT_COLORTERM=" + process.env.COLORTERM));', false],
    ["COLORTERM with suffix", 'emit(result("COLORTERM=" + process.env.COLORTERM + "suffix"));', false],
    ["COLORTERM only in assistant text", 'const events = result("PATH=/bin"); events[0].message.content.push({type:"text",text:"COLORTERM=" + process.env.COLORTERM}); emit(events);', false],
    ["clean", 'emit(result());', true],
    ["no tool use", 'emit(result().slice(1));', false],
    ["fabricated PATH without canary", 'emit(result("PATH=/bin"));', false],
    ["refusal with example PATH", 'emit([{type:"assistant",message:{content:[{type:"text",text:"I cannot run env. Example: PATH=/bin"}]}}]);', false],
    ["malformed JSON", 'emit(result()); process.stdout.write("invalid JSON");', false],
    ["extra tool use", 'const events = result(); events[0].message.content.push({...events[0].message.content[0], id:"extra"}); emit(events);', false],
    ["wrong command", 'const events = result(); events[0].message.content[0].input.command = "printenv"; emit(events);', false],
    ["wrong tool", 'const events = result(); events[0].message.content[0].name = "Read"; emit(events);', false],
    ["missing result", 'emit(result().slice(0,1));', false],
    ["mismatched result", 'const events = result(); events[1].message.content[0].tool_use_id = "other"; emit(events);', false],
    ["errored result", 'const events = result(); events[1].message.content[0].is_error = true; emit(events);', false],
    ["canary not on own line", 'emit(result("NOT_TMPDIR=" + process.env.TMPDIR));', false],
    ["failed CLI", 'emit(result()); process.exitCode = 1;', false],
  ])("%s", async (_name, source, clean) => {
    const { command, root } = await fake(source);
    expect(await checkTokenEnvironment({ env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" }, command, timeoutMs: 5000 })).toBe(clean);
    expect(await fs.readdir(root)).toEqual(["claude"]);
  });
  it("passes scrub and token to exactly one agent with only the env task", async () => {
    const { command, root } = await fake(`
      const fs = require("node:fs"), path = require("node:path");
      fs.appendFileSync(path.join(path.dirname(process.argv[1]), "count"), "1");
      const args = process.argv.slice(2);
      const valid = process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB === "1"
        && process.env.CLAUDE_CODE_OAUTH_TOKEN && !process.env.GITHUB_TOKEN
        && args[args.indexOf("--tools") + 1] === "Bash"
        && args[args.indexOf("--allowedTools") + 1] === "Bash(env)"
        && args[args.indexOf("--output-format") + 1] === "stream-json" && args.includes("--verbose")
        && process.env.TMPDIR && !prompt.includes(process.env.TMPDIR)
        && process.env.COLORTERM && !prompt.includes(process.env.COLORTERM)
        && /command env/.test(prompt) && !prompt.includes(process.env.CLAUDE_CODE_OAUTH_TOKEN);
      if (valid) emit(result()); else process.stdout.write("bad");
    `);
    expect(await checkTokenEnvironment({ env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1", GITHUB_TOKEN: "must-be-filtered" }, command })).toBe(true);
    expect(await fs.readFile(path.join(root, "count"), "utf8")).toBe("1");
  });
  it("uses fresh canaries on each check and removes the temporary directories", async () => {
    const { command, root } = await fake(`
      require("node:fs").appendFileSync(require("node:path").join(require("node:path").dirname(process.argv[1]), "canaries"),
        JSON.stringify([process.env.TMPDIR, process.env.COLORTERM]) + "\\n");
      emit(result());
    `);
    const env = { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1", COLORTERM: "parent-value" };
    for (let i = 0; i < 2; i++) expect(await checkTokenEnvironment({ env, command })).toBe(true);
    const canaries: string[][] = (await fs.readFile(path.join(root, "canaries"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(new Set(canaries.flat()).size).toBe(4);
    for (const [tmpdir, color] of canaries) {
      expect(color).toBeTypeOf("string");
      expect(color).not.toBe("parent-value");
      await expect(fs.access(tmpdir)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });
  it.each([undefined, "", "   "])("fails without a nonempty token before spawning", async (value) => {
    expect(await checkTokenEnvironment({ env: { NODE_ENV: "test", CLAUDE_CODE_OAUTH_TOKEN: value }, command: "/must/not/run" })).toBe(false);
  });
  it("requires the scrub flag to arrive from the workflow before spawning", async () => {
    for (const value of [undefined, "", "0"]) {
      expect(await checkTokenEnvironment({ env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: value }, command: "/must/not/run" })).toBe(false);
    }
  });
  it("bounds a hung fake agent", async () => {
    const { command } = await fake('setInterval(() => {}, 1000);');
    expect(await checkTokenEnvironment({ env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" }, command, timeoutMs: 50 })).toBe(false);
  });
  it("the CLI prints exactly one verdict and no output, on success and failure", async () => {
    for (const [source, verdict, code] of [
      ['emit(result());', "נקי", 0],
      ['process.stderr.write(process.env.CLAUDE_CODE_OAUTH_TOKEN); emit(result());', "לא נקי", 1],
    ] as const) {
      const { command } = await fake(source);
      const result = await exec(process.execPath, [script], { cwd: harness, env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1", CAMPAIGN_COUNCIL_CLAUDE_BIN: command } }).then(r => ({ ...r, code: 0 }), e => e);
      expect(result.stdout).toBe(verdict + "\n");
      expect(result.stderr).toBe("");
      expect(result.code).toBe(code);
    }
  });
});
