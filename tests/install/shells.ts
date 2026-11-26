import { spawnSync } from "node:child_process";

const requested = process.env.CAMPAIGN_BOARD_POWERSHELL;
const candidates = requested ? [requested] : ["pwsh", "powershell"];
export const powershells = candidates.filter(shell => {
  const result = spawnSync(shell, ["-NoProfile", "-Command", "exit 0"], { timeout: 15000 });
  return !result.error && result.status === 0;
});
if (process.env.CAMPAIGN_BOARD_REQUIRE_POWERSHELL === "1" && powershells.length !== (requested ? 1 : process.platform === "win32" ? 2 : 1)) {
  throw new Error("Required PowerShell fixture cases cannot be skipped: install the requested PowerShell(s)");
}
