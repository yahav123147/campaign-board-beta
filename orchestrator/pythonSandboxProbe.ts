import fs from "node:fs";
import path from "node:path";
import type { AssetFilesystemPolicy } from "./assetFilesystemPolicy";

function canonical(value: string): string {
  if (!path.isAbsolute(value) || /[\0\r\n]/.test(value)) throw new Error("Invalid sandbox path");
  try { return fs.realpathSync(value); } catch { return path.resolve(value); }
}

/** Stage 5 permits exec/fork, including python.org's framework re-exec. */
export function buildPythonSandboxProfile(policy: AssetFilesystemPolicy, folder: string, allowed: string): string {
  const rule = (operation: string, value: string) => `(${operation} (subpath ${JSON.stringify(value)}))`;
  // uv's minor-version alias is part of the interpreter chain. Seatbelt needs
  // both lexical and real paths, as does Claude Code's filesystem policy.
  const reads = [...new Set([...policy.allowRead, folder].flatMap(value => [canonical(value), path.resolve(value)]))];
  // realpath(3) on an allowed path stats every ancestor; the Bash sandbox lets
  // those ancestors' metadata (not their contents) be read. Literal entries only.
  const ancestors = new Set<string>();
  for (const value of reads) {
    for (let dir = path.dirname(value); dir !== path.dirname(dir); dir = path.dirname(dir)) ancestors.add(dir);
  }
  return [
    "(version 1)",
    // Non-file operations use allow default: this proves file visibility and
    // imports, not Claude Code's curated sysctl and mach-service allowlists.
    "(allow default)",
    "(deny network*)",
    // Seatbelt's later matching rules override earlier rules: hide home first,
    // then reopen precisely the same read exceptions as the Bash sandbox.
    ...policy.denyRead.map(value => rule("deny file-read*", canonical(value))),
    ...[...ancestors].sort().map(value => `(allow file-read-metadata (literal ${JSON.stringify(value)}))`),
    ...reads.map(value => rule("allow file-read*", value)),
    // The probe needs no writes elsewhere (including elsewhere in home).
    "(deny file-write*)",
    rule("allow file-write*", canonical(allowed)),
  ].join("\n");
}

/**
 * The landing-page launcher starts with an empty root and a different read
 * policy. This probe instead preserves system reads, masks denied paths, and
 * mounts the stage-5 exceptions back read-only. argv is never a shell string.
 */
export function buildPythonSandboxArgv(
  policy: AssetFilesystemPolicy, folder: string, allowed: string,
  python: string, pythonArgs: readonly string[],
): string[] {
  const args = ["--die-with-parent", "--new-session", "--unshare-all", "--ro-bind", "/", "/"];
  const maskedDirectories: string[] = [];
  const denies = [...new Set(policy.denyRead.map(canonical))].sort((a, b) => a.length - b.length);
  for (const target of denies) {
    if (!fs.existsSync(target)) continue;
    if (fs.statSync(target).isDirectory()) {
      args.push("--tmpfs", target);
      maskedDirectories.push(target);
    } else {
      args.push("--ro-bind", "/dev/null", target);
    }
  }
  // Mount parents before their children, and retain aliases used by pyvenv.cfg.
  const reads = new Map<string, string>();
  for (const value of [...policy.allowRead, folder]) {
    const source = canonical(value);
    if (!fs.existsSync(source)) continue;
    reads.set(source, source);
    reads.set(path.resolve(value), source);
  }
  for (const [target, source] of [...reads].sort(([a], [b]) => a.length - b.length)) {
    args.push("--ro-bind", source, target);
  }
  // Freeze the empty masks after bwrap has created nested mount points.
  for (const target of maskedDirectories) args.push("--remount-ro", target);
  const writable = canonical(allowed);
  args.push("--bind", writable, writable,
    // Replace host proc/dev after all binds so host PID roots cannot expose home.
    "--dev", "/dev", "--proc", "/proc", "--remount-ro", "/proc",
    "--chdir", writable, "--", python, ...pythonArgs);
  return args;
}
