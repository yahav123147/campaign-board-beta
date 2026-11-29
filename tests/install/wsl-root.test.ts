import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { validateClientArchiveContents } from "../../scripts/package-client.mjs";

it("accepts the real provisioner and package list in the release scanner", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "board-root-scan-"));
  try {
    for (const file of ["install/wsl/root-provision.sh", "install/linux-apt-packages.txt"]) {
      await fs.copyFile(path.resolve(file), path.join(directory, path.basename(file)));
    }
    await expect(validateClientArchiveContents(directory)).resolves.toBeUndefined();
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

// The provisioner requires POSIX filesystem APIs and runs inside Ubuntu, not Windows.
it.skipIf(process.platform === "win32")("checks the standalone root provisioner and opt-in Linux integration", () => {
  const result = spawnSync("python3", ["-m", "unittest", "discover", "-s", "tests/install", "-p", "test_root_provision.py", "-v"], {
    encoding: "utf8", timeout: 300000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 305000);
