import fs from "node:fs";
import path from "node:path";
import type { AssetFilesystemPolicy } from "./assetFilesystemPolicy";

function canonical(value: string): string {
  if (!path.isAbsolute(value) || /[\0\r\n]/.test(value)) throw new Error("Invalid sandbox path");
  try { return fs.realpathSync(value); } catch { return path.resolve(value); }
}

/** Stage 5 permits exec/fork, including python.org's framework re-exec. */
export function buildPythonSandboxProfile(policy: AssetFilesystemPolicy, folder: string, allowed: string): string {
  const rule = (operation: string, value: string) => `(${operation} (subpath ${JSON.stringify(canonical(value))}))`;
  // realpath(3) on an allowed path stats every ancestor; the Bash sandbox lets
  // those ancestors' metadata (not their contents) be read. Literal entries only.
  const ancestors = new Set<string>();
  for (const value of [...policy.allowRead, folder]) {
    for (let dir = path.dirname(canonical(value)); dir !== path.dirname(dir); dir = path.dirname(dir)) ancestors.add(dir);
  }
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    // Seatbelt's later matching rules override earlier rules: hide home first,
    // then reopen precisely the same read exceptions as the Bash sandbox.
    ...policy.denyRead.map(value => rule("deny file-read*", value)),
    ...[...ancestors].sort().map(value => `(allow file-read-metadata (literal ${JSON.stringify(value)}))`),
    ...[...policy.allowRead, folder].map(value => rule("allow file-read*", value)),
    // The probe needs no writes elsewhere (including elsewhere in home).
    "(deny file-write*)",
    rule("allow file-write*", allowed),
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
  args.push("--bind", writable, writable, "--chdir", writable, "--", python, ...pythonArgs);
  return args;
}
