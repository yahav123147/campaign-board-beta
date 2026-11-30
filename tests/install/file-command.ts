import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

// Hooked PowerShell children can inherit every inheritable handle on Windows.
// Give the foreground process files, so a surviving worker cannot keep Node's
// output pipes open. Leave files in the fixture until its workers are stopped.
export async function fileCommand(file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number }) {
  const base = path.join(options.cwd, `command-${randomUUID()}`);
  const stdout = await fs.open(base + ".out", "wx");
  try {
    const stderr = await fs.open(base + ".err", "wx");
    try {
      const code = await new Promise<number>((resolve, reject) => {
        const child = spawn(file, args, { ...options, stdio: ["ignore", stdout.fd, stderr.fd] });
        child.once("error", reject);
        child.once("exit", (code, signal) => {
          if (code === null) reject(new Error(`Fixture command terminated: ${signal}`));
          else resolve(code);
        });
      });
      return { code, stdout: await fs.readFile(base + ".out", "utf8"), stderr: await fs.readFile(base + ".err", "utf8") };
    } finally { await stderr.close(); }
  } finally { await stdout.close(); }
}
