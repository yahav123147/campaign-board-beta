import { accessSync, constants, realpathSync, statSync } from "node:fs";
import path from "node:path";

const warnedValues = new Set();

/**
 * Shared by the server and plain Node scripts. Explicit spawnAgent commands
 * bypass this default resolver. Never interpolate the path into a shell.
 * @param {Record<string, string | undefined>} env
 * @returns {{ bin: string, reason?: string }}
 */
export function resolveClaudeBinDetailed(env = process.env, warn = console.warn) {
  const configured = env.CAMPAIGN_COUNCIL_CLAUDE_BIN;
  if (configured === undefined || configured.trim() === "") return { bin: "claude" };
  const fallback = (reason) => {
    if (!warnedValues.has(configured)) {
      warnedValues.add(configured);
      warn(`Ignoring CAMPAIGN_COUNCIL_CLAUDE_BIN: ${reason}; falling back to claude.`);
    }
    return { bin: "claude", reason };
  };
  // Check before logging or any filesystem operation, including DEL and C1.
  if (/[\x00-\x1f\x7f-\x9f]/.test(configured)) return fallback("path contains control characters");
  if (!path.isAbsolute(configured)) return fallback("path must be absolute");
  let resolved;
  try {
    resolved = realpathSync(configured);
    if (!statSync(resolved).isFile()) return fallback("path is not a regular file");
  } catch {
    return fallback("cannot resolve an existing regular file");
  }
  try {
    accessSync(resolved, constants.X_OK);
  } catch {
    return fallback("file is not executable by the current user");
  }
  // Return the configured path, not its target: the official installer links
  // ~/.local/bin/claude to a versioned file that a self-update replaces.
  return { bin: configured };
}

/** @param {Record<string, string | undefined>} env */
export function resolveClaudeBin(env = process.env, warn = console.warn) {
  return resolveClaudeBinDetailed(env, warn).bin;
}
