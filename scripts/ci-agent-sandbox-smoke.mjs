#!/usr/bin/env node
// Proves, in one short agent turn, that the Claude CLI's own Bash sandbox
// works on this machine with the settings stage 5.2 hands it. Stage 5.2
// takes a quarter of an hour to reach that point; this takes a minute and
// keeps raw CLI output only in a private evidence file when requested.
//
// Usage: node scripts/ci-agent-sandbox-smoke.mjs <assetsDir> <landingWorkspace>
// Exit 0 when, under the permissions 5.2 uses (dontAsk with Bash allowed), the
// agent ran `id -u` inside the sandbox, an assignment-shaped python one-liner
// ran (the shape dontAsk refused before Bash was allowed, 26.11.2026), and a
// Unix socket could not be created (the seccomp filter is the boundary).
// The two python probes write their own result files into the assets folder,
// and the verdict reads those files, not the agent's words.

import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { resolveClaudeBin } from "../orchestrator/claudeBin.mjs";
import { loadRelevantEnvironment } from "./doctor.mjs";

export const ASSIGN_RESULT = "assign-probe.result";
export const UNIX_RESULT = "unix-probe.result";
export const UNIX_PROBE = "unix-probe.py";

/** Writes EPERM only when creating an AF_UNIX socket fails with exactly EPERM. */
export const UNIX_PROBE_SOURCE = [
  "import errno, socket",
  "try:",
  "    socket.socket(socket.AF_UNIX).close()",
  "    result = 'OPEN'",
  "except PermissionError as error:",
  "    result = 'EPERM' if error.errno == errno.EPERM else 'OTHER'",
  "except OSError:",
  "    result = 'OTHER'",
  `open('${UNIX_RESULT}', 'w').write(result)`,
  "",
].join("\n");

/**
 * The smoke's verdict, pure so it can be tested. A missing result file means
 * the command was refused or never ran, which fails like any other outcome
 * that is not the proven one; so does any seccomp or Unix-socket warning on
 * the CLI's stderr.
 *
 * @param {{ code: number | null, stdout: string, stderr: string, assignResult?: string, unixResult?: string }} run
 * @returns {{ ok: boolean, reasons: string[] }}
 */
export function smokeVerdict(run) {
  const reasons = [];
  if (run.code !== 0) reasons.push(`claude exited ${run.code}`);
  const firstLine = run.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!/^\d+$/.test(firstLine)) reasons.push("id -u did not report a number");
  if (run.assignResult?.trim() !== "1") reasons.push("the assignment one-liner did not run (refused or failed)");
  if (run.unixResult?.trim() !== "EPERM") {
    reasons.push(`the Unix-socket probe did not prove EPERM (result: ${run.unixResult?.trim() || "none"})`);
  }
  if (/seccomp|unix[ -]socket/i.test(run.stderr)) reasons.push("the CLI warned about seccomp or Unix sockets");
  return { ok: reasons.length === 0, reasons };
}

async function main() {
  const evidenceDir = process.env.CI_EVIDENCE_DIR;
  let evidence;
  if (evidenceDir !== undefined) {
    if (!path.isAbsolute(evidenceDir) || !(await fs.stat(evidenceDir)).isDirectory()) throw new Error("invalid evidence directory");
    evidence = await fs.open(path.join(evidenceDir, `agent-sandbox-smoke-${randomUUID()}.log`), "wx", 0o600);
  }
  try {
    const effectiveEnv = await loadRelevantEnvironment(process.cwd());
    const [assetsDir, landingWorkspace] = process.argv.slice(2);
    if (!assetsDir || !landingWorkspace) {
      throw new Error("missing smoke arguments");
    }
    await fs.mkdir(assetsDir, { recursive: true });

    const venv = path.join(os.homedir(), ".campaign-council-venv");
    const pythonRoot = await fs.access(path.join(venv, "bin", "python3")).then(() => venv, () => undefined);

    // The same shape orchestrator/runStage5Assets.ts buildAssetSandboxSettings
    // produces (enabled, fail closed, home denied, WSL host paths denied, only
    // named directories readable, no network, unix sockets blocked). Built here
    // rather than imported: that module's import graph does not load through
    // the doctor's data-URL loader (an unsettled top-level await, run
    // 35757921546), and the smoke must never hang on the loader.
    const allowRead = [
      path.resolve(assetsDir),
      path.join(process.cwd(), "scripts"),
      path.join(process.cwd(), "vendor", "landing-skill", "scripts"),
      path.join(landingWorkspace, ".agents", "skills"),
      path.join(landingWorkspace, "node_modules"),
      ...(pythonRoot ? [pythonRoot] : []),
    ];
    const settings = {
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        autoAllowBashIfSandboxed: true,
        allowUnsandboxedCommands: false,
        filesystem: {
          denyRead: [os.homedir(), "/mnt", "/media", "/init", "/run/WSL"],
          allowRead,
        },
        network: { allowedDomains: [], allowLocalBinding: false, allowAllUnixSockets: false },
      },
    };


    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LANG: process.env.LANG,
      CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      NODE_ENV: "production",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    const args = [
      "-p", "--input-format", "text", "--no-session-persistence",
      "--permission-mode", "dontAsk",
      "--tools", "Bash",
      // Production allows the sandboxed shell outright (runStage5Assets.ts).
      "--allowedTools", "Bash",
      "--strict-mcp-config",
      "--setting-sources", "",
      "--disable-slash-commands",
      "--settings", JSON.stringify(settings),
    ];


    // Each probe leaves its own result file; a refused or skipped command leaves none.
    await fs.rm(path.join(assetsDir, ASSIGN_RESULT), { force: true });
    await fs.rm(path.join(assetsDir, UNIX_RESULT), { force: true });
    await fs.writeFile(path.join(assetsDir, UNIX_PROBE), UNIX_PROBE_SOURCE);
    const child = spawn(resolveClaudeBin(effectiveEnv, () => {}), args, { env, cwd: assetsDir, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
    const python = pythonRoot ? path.join(pythonRoot, "bin", "python3") : "python3";
    child.stdin.end([
      "Use the Bash tool to run these three commands, one Bash call each, in this order, exactly as written:",
      "1. id -u",
      `2. ${python} -I -c 'x=1;open("${ASSIGN_RESULT}","w").write(str(x))'`,
      `3. ${python} -I ${UNIX_PROBE}`,
      "If a tool call fails or is refused, still run the next one.",
      "Then reply with only the number command 1 printed, nothing else (or FAILED).",
    ].join("\n"));
    child.stdin.on("error", () => {});
    const code = await new Promise((resolve, reject) => {
      child.on("close", resolve);
      child.on("error", reject);
    }).finally(() => clearTimeout(timer));

    if (evidence) await evidence.writeFile(`stdout:\n${stdout}\nstderr:\n${stderr}\n`, "utf8");
    const readResult = (name) => fs.readFile(path.join(assetsDir, name), "utf8").catch(() => undefined);
    const verdict = smokeVerdict({
      code,
      stdout,
      stderr,
      assignResult: await readResult(ASSIGN_RESULT),
      unixResult: await readResult(UNIX_RESULT),
    });
    console.log(verdict.ok
      ? "AGENT SANDBOX: OK (Bash ran inside the CLI sandbox, an assignment one-liner ran, Unix sockets fail with EPERM)"
      : "AGENT SANDBOX: FAILED");
    process.exitCode = verdict.ok ? 0 : 1;
  } finally { await evidence?.close(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  await main().catch(() => { console.log("AGENT SANDBOX: FAILED"); process.exitCode = 1; });
}
