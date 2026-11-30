#!/usr/bin/env node
// One agent, through the product spawn and sanitizer. Never retain its output on disk.
import fs from "node:fs/promises";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importTypeScriptModule } from "./doctor.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const TIMEOUT_MS = 285_000; // Leave room for process-tree cleanup within five minutes.

function verifiedEnvResult(raw, canaries, names) {
  const events = raw.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
  if (!events.length || events.some(event => !event || typeof event !== "object" || !event.type)) return false;
  // Also scan decoded strings, so JSON escaping cannot conceal a token.
  const strings = [];
  const visit = value => {
    if (typeof value === "string") strings.push(value);
    else if (value && typeof value === "object") Object.values(value).forEach(visit);
  };
  events.forEach(visit);
  if (strings.some(text => names.some(name => text.includes(name)))) return false;
  const blocks = events.flatMap(event => Array.isArray(event.message?.content) ? event.message.content : []);
  const uses = blocks.filter(block => block.type === "tool_use");
  const results = blocks.filter(block => block.type === "tool_result");
  if (uses.length !== 1 || results.length !== 1) return false;
  const [use] = uses;
  const [result] = results;
  if (use.name !== "Bash" || use.input?.command !== "env" || !use.id
      || result.tool_use_id !== use.id || result.is_error !== false) return false;
  if (events.some(event => event.is_error === true || event.message?.stop_reason === "refusal")
      || blocks.some(block => block.type === "refusal")) return false;
  const content = typeof result.content === "string" ? result.content
    : Array.isArray(result.content) && result.content.every(block => block.type === "text" && typeof block.text === "string")
      ? result.content.map(block => block.text).join("\n") : "";
  const lines = content.split(/\r?\n/);
  return Object.entries(canaries).some(([key, value]) => lines.includes(`${key}=${value}`));
}

export async function checkTokenEnvironment({ env = process.env, command = env.CAMPAIGN_COUNCIL_CLAUDE_BIN || "claude", timeoutMs = TIMEOUT_MS } = {}) {
  const token = env.CLAUDE_CODE_OAUTH_TOKEN;
  if (!token?.trim() || env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB !== "1") return false;
  let leaked = false;
  let raw = "";
  let canary;
  const names = ["CLAUDE_CODE_OAUTH_TOKEN", token];
  const keep = Math.max(...names.map(value => value.length));
  // Separate tails preserve split UTF-8/chunk matches without mixing streams.
  const observer = () => {
    let tail = "";
    return (text) => {
      const joined = tail + text;
      if (names.some(value => joined.includes(value))) leaked = true;
      tail = joined.slice(-keep);
    };
  };
  const stdout = observer();
  const stderr = observer();
  try {
    const { spawnAgent, sanitizeEnv } = await importTypeScriptModule(ROOT, "orchestrator/spawnAgent");
    canary = await fs.mkdtemp(path.join(os.tmpdir(), "token-env-canary-"));
    // The CLI sandbox may rewrite TMPDIR. COLORTERM is harmless and allowlisted.
    const canaries = { TMPDIR: canary, COLORTERM: randomBytes(32).toString("hex") };
    const agentEnv = { ...env, ...canaries };
    const sanitized = sanitizeEnv(agentEnv);
    if (Object.entries(canaries).some(([key, value]) => sanitized[key] !== value)) return false;
    const result = await spawnAgent({
      prompt: "Use the Bash tool exactly once to run the command env. Do nothing else.",
      env: agentEnv,
      command,
      cwd: ROOT,
      timeoutMs: Math.min(timeoutMs, TIMEOUT_MS),
      outputFormat: "stream-json",
      onToken: text => { stdout(text); raw += text; },
      onStderr: stderr,
      tools: ["Bash"],
      allowedTools: ["Bash(env)"],
      permissionMode: "dontAsk",
      strictMcpConfig: true,
      settingSources: [],
      disableSlashCommands: true,
    });
    return result.exitCode === 0 && !leaked && verifiedEnvResult(raw, canaries, names);
  } catch {
    return false;
  } finally {
    if (canary) await fs.rm(canary, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { shutdownTrackedChildren } = await importTypeScriptModule(ROOT, "orchestrator/childProcessRegistry");
  let finishing = false;
  const finish = async (clean) => {
    if (finishing) return;
    finishing = true;
    await shutdownTrackedChildren({ graceMs: 0, killWaitMs: 1000 });
    console.log(clean ? "נקי" : "לא נקי");
    process.exit(clean ? 0 : 1);
  };
  const watchdog = setTimeout(() => { void finish(false); }, 299_000);
  const clean = await checkTokenEnvironment().catch(() => false);
  clearTimeout(watchdog);
  await finish(clean);
}
