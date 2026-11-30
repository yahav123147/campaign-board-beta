import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { spawn } from "node:child_process";
import { prepareLinuxSandboxFiles, sandboxedNodeLaunch } from "./processSandbox";
import {
  signalTrackedChildProcess,
  supervisedProcessTreeLaunch,
  trackChildProcess,
} from "./childProcessRegistry";

/**
 * Resolve the Next.js CLI entry as a JavaScript file. `node_modules/.bin/next`
 * is a symlink under npm but a POSIX shell shim under bun, and running a shell
 * shim with `node` fails with a SyntaxError (landing-pages is bun-managed,
 * found 30.08.2026). The package entry is the same file under both managers.
 */
export async function resolveNextCli(nodeModules: string): Promise<string> {
  const packageEntry = path.join(nodeModules, "next", "dist", "bin", "next");
  const entryStat = await fs.stat(packageEntry).catch(() => undefined);
  if (entryStat?.isFile()) return fs.realpath(packageEntry);
  const shim = await fs.realpath(path.join(nodeModules, ".bin", "next"));
  const head = await fs.readFile(shim, { encoding: "utf8", flag: "r" }).then((text) => text.slice(0, 64));
  if (head.startsWith("#!/bin/sh") || head.startsWith("#!/usr/bin/env sh")) {
    throw new Error("node_modules/.bin/next is a shell shim and next/dist/bin/next is missing; reinstall the landing workspace dependencies");
  }
  return shim;
}

/**
 * The message a failed build hands the agent and the operator. The compiler's
 * "file(line,col): error TSxxxx" lines come first, so a rerun knows where to
 * look; the raw tail alone began mid-sentence (WSL2 acceptance run
 * 35877627654 reran three times on the same widened-string easing without
 * ever being told the file and line).
 */
export function landingBuildFailureMessage(code: number | null, output: string, hint = ""): string {
  const located = [...output.matchAll(/^(.+\.\w+\(\d+,\d+\): error TS\d+: .+)$/gm)].map((match) => match[1]).slice(0, 5);
  const where = located.length ? `${located.join("\n")}\n---\n` : "";
  return `Landing build failed (exit ${code}): ${where}${output.slice(-4_000)}${hint}`;
}

export async function runLandingBuild(
  workspaceDir: string,
  dependencyWorkspace: string,
  signal?: AbortSignal,
  /**
   * The run log to record the exact sandbox profile in (the same
   * "# sandbox profile" block the preview server writes), so a reviewer can
   * read from the run's own logs that the build ran with network "none" on
   * Linux instead of reproducing the launch by hand.
   */
  profileLogFile?: string,
): Promise<string> {
  if (signal?.aborted) return Promise.reject(new Error("Landing build was aborted"));
  const sandboxHome = await fs.mkdtemp(path.join(os.tmpdir(), "campaign-council-build-"));
  await fs.chmod(sandboxHome, 0o700);
  const nodeModules = await fs.realpath(path.join(dependencyWorkspace, "node_modules"));
  const nextScript = await resolveNextCli(nodeModules);
  const nextRelative = path.relative(nodeModules, nextScript);
  if (
    nextRelative === ".." ||
    nextRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(nextRelative)
  ) {
    await fs.rm(sandboxHome, { recursive: true, force: true });
    throw new Error("The configured Next.js executable escaped node_modules");
  }
  await fs.mkdir(path.join(workspaceDir, ".next"), { recursive: true, mode: 0o700 });
  await prepareLinuxSandboxFiles([path.join(workspaceDir, "next-env.d.ts")]).catch(async (error) => {
    await fs.rm(sandboxHome, { recursive: true, force: true });
    throw error;
  });
  const launch = await sandboxedNodeLaunch(
    process.execPath,
    ["--max-old-space-size=1536", nextScript, "build", "--webpack"],
    {
      readPaths: [workspaceDir, nodeModules, sandboxHome],
      // `next build` refreshes next-env.d.ts (gitignored) exactly like `next dev`.
      writePaths: [path.join(workspaceDir, ".next"), sandboxHome, path.join(workspaceDir, "next-env.d.ts")],
      // Linux intentionally builds the local-font starter offline. The backend
      // rejects HTTPS requests rather than silently weakening that contract.
      network: process.platform === "linux" ? "none" : "https-egress",
      workingDirectory: workspaceDir,
    },
  ).catch(async (error) => {
    await fs.rm(sandboxHome, { recursive: true, force: true });
    throw error;
  });
  if (profileLogFile) {
    await fs.appendFile(profileLogFile, `\n# sandbox profile\n${launch.profile}\n# end profile\n`, "utf8").catch(async (error) => {
      await fs.rm(sandboxHome, { recursive: true, force: true });
      throw error;
    });
  }
  const processTreeLaunch = supervisedProcessTreeLaunch(launch.command, launch.args);

  try {
    return await new Promise((resolve, reject) => {
      const proc = spawn(processTreeLaunch.command, [...processTreeLaunch.args], {
        cwd: workspaceDir,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        shell: false,
        detached: process.platform !== "win32",
        env: {
          PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
          HOME: sandboxHome,
          LANG: process.env.LANG,
          LC_ALL: process.env.LC_ALL,
          TMPDIR: sandboxHome,
          NODE_ENV: "production",
          NODE_PATH: nodeModules,
          NEXT_TELEMETRY_DISABLED: "1",
        },
      });
      trackChildProcess(proc, "landing-build", { supervisedProcessTree: true });
      let output = Buffer.alloc(0);
      let settled = false;
      let closed = false;
      let forceKill: NodeJS.Timeout | undefined;
      let terminationError: Error | undefined;
      const maxOutput = 4 * 1024 * 1024;

      const killTree = (name: NodeJS.Signals) => {
        signalTrackedChildProcess(proc, name);
      };
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (closed && forceKill) clearTimeout(forceKill);
        signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve(output.toString("utf8"));
      };
      const terminate = (error: Error) => {
        if (terminationError) return;
        terminationError = error;
        killTree("SIGTERM");
        forceKill = setTimeout(() => killTree("SIGKILL"), 2_000);
        forceKill.unref();
      };
      const timeout = setTimeout(
        () => terminate(new Error("Landing build timed out after 10 minutes")),
        10 * 60_000,
      );
      timeout.unref();
      const onAbort = () => terminate(new Error("Landing build was aborted"));
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();

      const capture = (chunk: Buffer | string) => {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (output.length + bytes.length > maxOutput) {
          terminate(new Error("Landing build output exceeded the 4MB safety limit"));
          return;
        }
        output = Buffer.concat([output, bytes]);
      };
      proc.stdout!.on("data", capture);
      proc.stderr!.on("data", capture);
      // A failed spawn also emits close; release host launch state only then.
      proc.on("error", (error) => {
        terminationError ??= error;
        // Node normally still emits "close" after an "error" (onErrorNT ->
        // maybeClose), and the finally block needs that to release the host
        // launch state. But setting terminationError makes terminate() a
        // no-op, so the 10-minute timeout has stopped being a backstop: if
        // "close" never arrives the stage hangs until the agent budget runs
        // out. This unref'd second settles the promise in that case and is
        // harmless when "close" wins, because finish() is idempotent.
        setTimeout(() => finish(terminationError), 1_000).unref();
      });
      proc.on("close", (code) => {
        closed = true;
        if (forceKill) clearTimeout(forceKill);
        if (settled) return;
        if (terminationError) {
          finish(terminationError);
        } else if (code !== 0) {
          const offlineHint = process.platform === "linux"
            ? " Linux builds run offline; use the included local-font starter and remove next/font/google or other build-time downloads."
            : "";
          finish(new Error(landingBuildFailureMessage(code, output.toString("utf8"), offlineHint)));
        } else {
          finish();
        }
      });
    });
  } finally {
    if (launch.cleanupPath) await fs.rm(launch.cleanupPath, { recursive: true, force: true });
    await fs.rm(sandboxHome, { recursive: true, force: true });
  }
}
