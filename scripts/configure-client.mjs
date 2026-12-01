#!/usr/bin/env node
import fs from "node:fs/promises";
import { constants, realpathSync } from "node:fs";
import net from "node:net";
import { createHash, randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { linuxLandingAccepted } from "../lib/platformAcceptance.mjs";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const messages = JSON.parse(await fs.readFile(new URL("../install/messages-he.json", import.meta.url), "utf8"));
const outcomes = {
  CONFIGURE_BUSY: ["configure.busy", "Another configuration is running; wait for it to finish and retry."],
  CONFIGURE_OK: ["configure.ok", "Configuration completed."],
  CONFIGURE_ANSWERS_INVALID: ["configure.answers_invalid", "Answers file failed private-file or content validation."],
  CONFIGURE_EXISTS: ["configure.exists", "Existing configuration preserved."],
  CONFIGURE_MANY: ["configure.many", "Multiple accepted client profiles found; no configuration written."],
  CONFIGURE_NONE: ["configure.none", "No accepted client profile found; no configuration written."],
  CONFIGURE_PORTS_BUSY: ["configure.ports_busy", "No available loopback preview port in the configured range."],
  CONFIGURE_PLATFORM: ["configure.platform", "Platform does not support the requested configuration."],
  CONFIGURE_FAILED: ["configure.failed", "Configuration could not complete."],
};

function failure(code, message = outcomes[code][1]) {
  return Object.assign(new Error(message), { code });
}

function suggestedClientId(name) {
  const id = clientIdFromName(name);
  const now = new Date();
  const date = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
  return id === "client" ? `client-${date}-${randomBytes(2).toString("hex")}` : id;
}

export async function readAnswers(file) {
  let handle;
  try {
    if (typeof file !== "string" || !path.isAbsolute(file)) throw new Error();
    const link = await fs.lstat(file, { bigint: true });
    const privateFile = stat => stat.isFile() && stat.uid === BigInt(process.getuid())
      && (stat.mode & 0o022n) === 0n && stat.size <= 65536n;
    if (!privateFile(link)) throw new Error();
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await handle.stat({ bigint: true });
    if (!privateFile(before) || before.dev !== link.dev || before.ino !== link.ino) throw new Error();
    const bytes = Buffer.alloc(65537);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (size > 65536 || ["dev", "ino", "size", "mtimeNs", "ctimeNs"].some(key => before[key] !== after[key])) throw new Error();
    const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
    const answers = JSON.parse(source);
    if (!answers || Array.isArray(answers) || Object.keys(answers).length !== 2) throw new Error();
    // JSON.parse collapses repeated keys. Require exactly two string members
    // in the source as well, so duplicate fields cannot silently override input.
    const stringToken = String.raw`"(?:[^"\\]|\\.)*"`;
    const member = `${stringToken}\\s*:\\s*${stringToken}`;
    if (!new RegExp(`^\\s*\\{\\s*${member}\\s*,\\s*${member}\\s*\\}\\s*$`).test(source)) throw new Error();
    for (const [key, max] of [["name", 80], ["fact", 400]]) {
      if (typeof answers[key] !== "string" || !answers[key].trim() || [...answers[key]].length > max || /[\p{Cc}\p{Cs}\u2028-\u202e\u2066-\u2069]/u.test(answers[key])) throw new Error();
    }
    return answers;
  } catch {
    // Do not retain parser errors: they can contain the buyer's text.
    throw failure("CONFIGURE_ANSWERS_INVALID");
  } finally { await handle?.close(); }
}

async function portAvailable(port) {
  const bindable = await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", error => error.code === "EADDRINUSE" ? resolve(false) : reject(error));
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      server.close(error => error ? reject(error) : resolve(true));
    });
  });
  if (!bindable) return false;
  // macOS can accept a loopback bind while a wildcard listener is reachable.
  return new Promise(resolve => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const finish = available => { socket.destroy(); resolve(available); };
    socket.once("connect", () => finish(false));
    socket.once("error", () => finish(true));
    socket.once("timeout", () => finish(true));
    socket.setTimeout(500);
  });
}

async function freePreviewPort(alreadyBusy) {
  for (let port = 4322; port <= 4331; port++) {
    if (port !== alreadyBusy && await portAvailable(port)) return port;
  }
  throw failure("CONFIGURE_PORTS_BUSY");
}

async function previewPortFor(options) {
  if (options.previewPort === undefined) return freePreviewPort();
  const port = Number(options.previewPort);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Preview port must be between 1024 and 65535.");
  return port;
}

function sameIdentity(first, second) {
  return first.dev === second.dev && first.ino === second.ino;
}

async function unlinkIfSame(file, identity) {
  try {
    if (sameIdentity(await fs.lstat(file), identity)) await fs.unlink(file);
  } catch (error) { if (error.code !== "ENOENT") throw error; }
}

// The file stays in place: only the kernel owns lock lifetime. Never unlink it.
// It is opened without following a symlink and must be a regular, single-link
// file of the current user before its mode is touched (round 3 security finding).
const CONFIGURE_LOCK_PROGRAM = `
  umask 077;
  my $read_only = $ARGV[1] eq 'read-only';
  sysopen(my $lock, $ARGV[0], ($read_only ? O_RDONLY : O_WRONLY|O_APPEND|O_CREAT)|O_NOFOLLOW|O_NONBLOCK, 0600) or exit 2;
  my @info = stat($lock) or exit 2;
  exit 2 unless -f _ && $info[4] == $< && $info[3] == 1;
  if (!$read_only) { chmod(0600, $lock) or exit 2; }
  $SIG{ALRM} = sub { exit 30 };
  alarm(30);
  flock($lock, LOCK_EX) or exit 2;
  alarm(0);
  $| = 1;
  print "ready\\n";
  while (<STDIN>) {}
`;

export async function withConfigurationLock(projectRoot, operation, start = spawn, readOnly = false) {
  const child = start("/usr/bin/perl", ["-MFcntl=:DEFAULT,:flock", "-e", CONFIGURE_LOCK_PROGRAM,
    path.join(projectRoot, ".campaign-board-configure.lock"), readOnly ? "read-only" : "write"], { stdio: ["pipe", "pipe", "ignore"] });
  const closed = new Promise(resolve => child.once("close", resolve));
  // A failed spawn or early child exit can close this pipe before cleanup.
  child.stdin.on("error", () => {});
  let acquired = false;
  try {
    await new Promise((resolve, reject) => {
      let output = "";
      child.once("error", () => reject(failure("CONFIGURE_FAILED")));
      child.once("exit", code => reject(failure(code === 30 ? "CONFIGURE_BUSY" : "CONFIGURE_FAILED")));
      child.stdout.on("data", chunk => {
        output += chunk;
        if (output === "ready\n") { acquired = true; resolve(); }
      });
    });
    return await operation();
  } finally {
    child.stdin.end();
    if (!acquired) child.kill();
    await closed;
  }
}

async function cleanupTemporary(file, created) {
  if (!created) return;
  try { await fs.unlink(file); }
  catch { /* Cleanup, including non-ENOENT errors, cannot replace the main outcome. */ }
}

async function writeEnvironment(projectRoot, values) {
  const envPath = path.join(projectRoot, ".env.local");
  let published;
  try {
    let env = await fs.readFile(path.join(projectRoot, ".env.example"), "utf8");
    for (const [key, value] of Object.entries(values)) {
      // The existing path policy forbids dotenv expansion and line injection.
      if (/[\r\n\0$"\\]/.test(String(value))) throw new Error("Unsafe environment value.");
      env = env.replace(new RegExp(`^${key}=.*$`, "m"), () => `${key}=${JSON.stringify(String(value))}`);
    }
    const temporary = path.join(projectRoot, `.env.local.${randomBytes(16).toString("hex")}.tmp`);
    let handle;
    let identity;
    let created = false;
    try {
      handle = await fs.open(temporary, "wx", 0o600);
      created = true;
      identity = await handle.stat();
      await handle.writeFile(env);
      await handle.sync();
      await handle.close();
      handle = undefined;
      try { await fs.link(temporary, envPath); }
      catch (error) { if (error.code === "EEXIST") throw failure("CONFIGURE_EXISTS"); throw error; }
      published = identity;
    } finally {
      await handle?.close().catch(() => {});
      await cleanupTemporary(temporary, created);
    }
    return envPath;
  } catch (error) {
    // Roll back only the inode this invocation published if publication fails.
    if (published) await unlinkIfSame(envPath, published).catch(() => {});
    throw error;
  }
}

async function repairPort(projectRoot, options) {
  const envPath = path.join(projectRoot, ".env.local");
  const original = await fs.lstat(envPath);
  if (!original.isFile()) throw new Error("Existing environment must be a regular file.");
  const handle = await fs.open(envPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes;
  try {
    const opened = await handle.stat();
    if (opened.dev !== original.dev || opened.ino !== original.ino) throw new Error("Environment changed during repair.");
    bytes = await handle.readFile();
  } finally { await handle.close(); }
  // Latin-1 maps each byte to one character, including non-UTF-8 content.
  const matches = [...bytes.toString("latin1").matchAll(/^PREVIEW_PORT=[^\r\n]*/gm)];
  if (matches.length !== 1) throw new Error("Expected exactly one preview port line.");
  const match = matches[0];
  const currentValue = match[0].slice("PREVIEW_PORT=".length).trim();
  const parsed = /^(?:"([0-9]+)"|'([0-9]+)'|([0-9]+))$/.exec(currentValue);
  const currentPort = parsed ? Number(parsed[1] ?? parsed[2] ?? parsed[3]) : NaN;
  const inRange = currentPort >= 4322 && currentPort <= 4331;
  if (options.previewPort === undefined && inRange && await portAvailable(currentPort)) return { envPath };
  const port = options.previewPort === undefined ? await freePreviewPort(inRange ? currentPort : undefined) : await previewPortFor(options);
  const replacement = Buffer.concat([bytes.subarray(0, match.index), Buffer.from(`PREVIEW_PORT=${port}`), bytes.subarray(match.index + match[0].length)]);
  const temporary = path.join(projectRoot, `.env.local.${randomBytes(16).toString("hex")}.tmp`);
  let temporaryHandle;
  let created = false;
  try {
    temporaryHandle = await fs.open(temporary, "wx", original.mode & 0o777);
    created = true;
    await temporaryHandle.writeFile(replacement);
    await temporaryHandle.chmod(original.mode & 0o777);
    await temporaryHandle.sync();
    await temporaryHandle.close();
    temporaryHandle = undefined;
    const current = await fs.lstat(envPath);
    if (current.dev !== original.dev || current.ino !== original.ino || current.mtimeMs !== original.mtimeMs || current.ctimeMs !== original.ctimeMs) throw new Error("Environment changed during repair.");
    await fs.rename(temporary, envPath);
  } finally {
    await temporaryHandle?.close().catch(() => {});
    await cleanupTemporary(temporary, created);
  }
  return { envPath };
}

async function reuseClient(projectRoot, options, dependencies) {
  const envPath = path.join(projectRoot, ".env.local");
  if (await exists(envPath)) throw failure("CONFIGURE_EXISTS");
  const base = path.dirname(defaultClientDirectory("client", dependencies));
  const home = path.resolve(dependencies.home ?? os.homedir());
  const lstat = dependencies.lstat ?? fs.lstat;
  const ancestry = [];
  const directoryStat = async directory => {
    try {
      const stat = await lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw failure("CONFIGURE_NONE");
      return stat;
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(error.code)) throw failure("CONFIGURE_NONE");
      throw error;
    }
  };
  // XDG may live outside home. In that case inspect its entire ancestry too.
  for (let folder = base; folder !== home && folder !== path.dirname(folder); folder = path.dirname(folder)) {
    ancestry.push({ folder, stat: await directoryStat(folder) });
  }
  const entries = await fs.readdir(base, { withFileTypes: true });
  const { importTypeScriptModule } = await import("./doctor.mjs");
  const { loadClientProfile } = await importTypeScriptModule(projectRoot, "config/clientProfile");
  const accepted = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(base, entry.name);
    if (path.dirname(directory) !== base) throw failure("CONFIGURE_NONE");
    const profilePath = path.join(directory, "profile.json");
    let profile;
    let original;
    try {
      original = await directoryStat(directory);
      if (original.uid !== process.getuid()) continue;
      profile = await loadClientProfile({ env: { CAMPAIGN_COUNCIL_CLIENT_PROFILE: profilePath }, cwd: projectRoot });
      const current = await directoryStat(directory);
      if (!sameIdentity(original, current) || current.uid !== process.getuid()) continue;
    } catch (error) {
      // Invalid or replaced profiles are not candidates; infrastructure failures
      // are not a zero-match result.
      if (error.name === "ClientProfileError" || error.code === "CONFIGURE_NONE") continue;
      throw error;
    }
    accepted.push({ directory, profilePath, profile, original });
    if (accepted.length > 1) throw failure("CONFIGURE_MANY");
  }
  if (!accepted.length) throw failure("CONFIGURE_NONE");
  const { directory, profilePath, profile, original } = accepted[0];
  for (const { folder, stat } of ancestry) {
    if (!sameIdentity(stat, await directoryStat(folder))) throw failure("CONFIGURE_NONE");
  }
  const chosen = await directoryStat(directory);
  if (!sameIdentity(original, chosen) || chosen.uid !== process.getuid()) throw failure("CONFIGURE_NONE");
  const dataDirectory = path.join(directory, "data");
  const workspacePath = profile.landing?.workspacePath ?? path.join(directory, "landing");
  await writeEnvironment(projectRoot, {
    CAMPAIGN_COUNCIL_CLIENT_PROFILE: profilePath, CAMPAIGN_COUNCIL_DATA_DIR: dataDirectory,
    LANDING_PAGES_DIR: workspacePath, PREVIEW_PORT: await previewPortFor(options),
  });
  return { directory, profilePath, dataDirectory, workspacePath, envPath, landingEnabled: profile.policies.capabilities.landingPageBuild };
}

export function clientIdFromName(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 63).replace(/-$/, "") || "client";
}

export function defaultClientDirectory(id, { platform = process.platform, home = os.homedir(), xdgDataHome = process.env.XDG_DATA_HOME } = {}) {
  const base = platform === "darwin"
    ? path.join(home, "Library", "Application Support", "Campaign Council Clients")
    : path.join(xdgDataHome && path.isAbsolute(xdgDataHome) ? xdgDataHome : path.join(home, ".local", "share"), "campaign-council-clients");
  return path.join(base, id);
}

/**
 * Where landing builds may be switched on: macOS, or Linux/WSL2 once the
 * release switch is open. The interactive wizard and configureClient's own
 * refusal read the same rule, so the wizard never hides a question whose
 * answer would be accepted (a WSL2 install used to be created with the
 * capability off and no question asked).
 */
export function landingQuestionOffered(platform, linuxAccepted) {
  return platform === "darwin" || (platform === "linux" && linuxAccepted === true);
}

async function exists(file) {
  try { await fs.lstat(file); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

// Markers bind unfinished answers installs to this checkout and these answers.
// The digest avoids leaving business text in the marker itself.
async function incompleteDirectory(directory, marker) {
  if (!marker) return false;
  let handle;
  try {
    const dir = await fs.lstat(directory);
    if (!dir.isDirectory() || dir.uid !== process.getuid()) return false;
    handle = await fs.open(path.join(directory, ".incomplete"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size !== marker.length) return false;
    return await handle.readFile("utf8") === marker ? dir : false;
  } catch (error) {
    if (["ENOENT", "ELOOP", "ENOTDIR"].includes(error.code)) return false;
    throw error;
  } finally { await handle?.close(); }
}

function incompleteMarker(projectRoot, name, fact) {
  return createHash("sha256").update(JSON.stringify([projectRoot, name, fact])).digest("hex") + "\n";
}

// Claimed names survive partial recursive deletion, including loss of the marker.
// Call only while holding the configuration lock; never follow a claimed symlink.
async function removeClaimedDirectories(base) {
  let entries;
  try {
    const parent = await fs.lstat(base);
    if (!parent.isDirectory() || parent.uid !== process.getuid()) return;
    entries = await fs.readdir(base);
  } catch (error) { if (error.code === "ENOENT") return; throw error; }
  for (const entry of entries) {
    const match = /^\.([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.removing-[0-9a-f]{16}$/.exec(entry);
    if (!match || match[1].length > 63) continue;
    const claimed = path.join(base, entry);
    let stat;
    try { stat = await fs.lstat(claimed); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    // Delete only a claim this configure verified: its record, outside the tree,
    // names this exact directory. Anything else is preserved.
    if (!stat.isDirectory() || stat.uid !== process.getuid()) continue;
    const record = await readClaimRecord(claimed);
    if (record !== claimRecord(stat)) continue;
    // Move it to a fresh unpredictable name, then confirm it is still the recorded
    // directory before deleting; a mismatch is kept under the .purging- name,
    // which nothing ever sweeps.
    const purging = path.join(base, `.${match[1]}.purging-${randomBytes(8).toString("hex")}`);
    await fs.rename(claimed, purging);
    let moved;
    try { moved = await fs.lstat(purging); } catch { continue; }
    if (!moved.isDirectory() || moved.uid !== process.getuid() || claimRecord(moved) !== record) continue;
    await fs.rm(purging, { recursive: true });
    await fs.rm(`${claimed}.verified`, { force: true });
  }
}

function claimRecord(stat) {
  return `${stat.dev}:${stat.ino}\n`;
}

async function readClaimRecord(claimed) {
  let handle;
  try {
    handle = await fs.open(`${claimed}.verified`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || stat.size > 64) return null;
    return await handle.readFile("utf8");
  } catch (error) {
    if (["ENOENT", "ELOOP", "ENOTDIR"].includes(error.code)) return null;
    throw error;
  } finally { await handle?.close(); }
}

async function hasNoClientData(directory) {
  const data = path.join(directory, "data");
  try {
    const stat = await fs.lstat(data);
    return stat.isDirectory() && (await fs.readdir(data)).length === 0;
  } catch (error) { if (error.code === "ENOENT") return true; throw error; }
}

async function removeIncompleteDirectory(target, projectRoot, marker, id) {
  const identity = await incompleteDirectory(target, marker);
  if (!identity || await exists(path.join(projectRoot, ".env.local"))) return;
  // Two phases: an unverified claim is named .claiming- (never swept); only a
  // verified claim becomes .removing-, the only name the sweep deletes.
  const suffix = randomBytes(8).toString("hex");
  const claimed = path.join(path.dirname(target), `.${id}.claiming-${suffix}`);
  const removing = path.join(path.dirname(target), `.${id}.removing-${suffix}`);
  await fs.rename(target, claimed);
  let verified = false;
  try {
    const current = await incompleteDirectory(claimed, marker);
    verified = current && sameIdentity(identity, current) && await hasNoClientData(claimed)
      && !await exists(path.join(projectRoot, ".env.local"));
  } catch { /* Unverifiable claims must be preserved, including on I/O errors. */ }
  if (!verified) {
    try { if (!await exists(target)) await fs.rename(claimed, target); }
    catch { /* Keep the claimed tree if restoring its original name fails. */ }
    throw failure("CONFIGURE_EXISTS");
  }
  // The record lives beside the tree, so it survives an interrupted deletion.
  await fs.writeFile(`${removing}.verified`, claimRecord(identity), { flag: "wx", mode: 0o600 });
  await fs.rename(claimed, removing);
  const moved = await fs.lstat(removing);
  if (!moved.isDirectory() || !sameIdentity(identity, moved)) throw failure("CONFIGURE_EXISTS");
  await fs.rm(removing, { recursive: true });
  await fs.rm(`${removing}.verified`, { force: true });
}

// Call only under the configuration lock after the published profile is valid.
export async function clearIncompleteMarker(directory, projectRoot, name, fact) {
  if (await incompleteDirectory(directory, incompleteMarker(projectRoot, name, fact))) {
    await fs.unlink(path.join(directory, ".incomplete"));
  }
}

async function validateNewDirectory(directory, projectRoot, home, marker, id) {
  if (!path.isAbsolute(directory) || /[\r\n\0$"\\]/.test(directory)) {
    throw new Error("Use an absolute installation directory without quotes, $, backslashes or control characters.");
  }
  const target = path.normalize(directory);
  if ([path.parse(target).root, home, os.tmpdir(), path.dirname(home)].includes(target)
    || inside(projectRoot, target) || inside(target, projectRoot)) {
    throw new Error("Choose a dedicated client directory outside the application repository.");
  }
  for (let current = target; ; current = path.dirname(current)) {
    if (await exists(current)) {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Directory path contains a symlink or non-directory: ${current}`);
    }
    if (path.dirname(current) === current) break;
  }
  if (marker) {
    // Leftover claims are swept only in the default clients folder (at the start of
    // an answers run); never in the parent of an explicit destination.
    await removeIncompleteDirectory(target, projectRoot, marker, id);
  }
  if (await exists(target)) throw failure("CONFIGURE_EXISTS", `Installation directory already exists; nothing was overwritten: ${target}`);
  return target;
}

function run(command, args, cwd, quiet = false) {
  // Never inherit a caller's alternate Git directory, index or worktree.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  execFileSync(command, args, { cwd, env, stdio: quiet ? "ignore" : "inherit" });
}

/** Creates only new private paths. Existing profiles, repositories and .env.local are never replaced. */
export async function configureClient(options, dependencies = {}) {
  const projectRoot = await fs.realpath(dependencies.projectRoot ?? PROJECT_ROOT);
  const platform = dependencies.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux") throw failure("CONFIGURE_PLATFORM");
  return withConfigurationLock(projectRoot, () => configureClientLocked(options, dependencies), dependencies.spawn);
}

async function configureClientLocked(options, dependencies) {
  const projectRoot = await fs.realpath(dependencies.projectRoot ?? PROJECT_ROOT);
  const platform = dependencies.platform ?? process.platform;
  const home = dependencies.home ?? os.homedir();
  const execute = dependencies.run ?? ((command, args, cwd) => run(command, args, cwd, Boolean(options.answers)));
  if (platform !== "darwin" && platform !== "linux") throw failure("CONFIGURE_PLATFORM", "Use macOS or Ubuntu inside WSL2. Native Windows is not supported.");
  const linuxAccepted = dependencies.linuxAccepted ?? linuxLandingAccepted();
  if (options.answers !== undefined) {
    await removeClaimedDirectories(path.dirname(defaultClientDirectory("client", { ...dependencies, platform, home })));
    options = {
      ...options, ...await readAnswers(options.answers),
      locale: options.locale ?? "he-IL",
      timezone: options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "Asia/Jerusalem",
      pipeline: options.pipeline ?? "council",
      enableLanding: options.enableLanding ?? landingQuestionOffered(platform, linuxAccepted),
    };
  }
  const name = options.name?.trim();
  const fact = options.fact?.trim();
  let id = options.id ?? suggestedClientId(name ?? "");
  if (!name || name.length > 160) throw new Error("Provide a client name (1-160 characters).");
  if (!fact || fact.length > 1_000) throw new Error("Provide one verified business fact (1-1000 characters).");
  if (!ID_PATTERN.test(id) || id.length > 63) throw new Error("Client ID must use lowercase letters, digits and internal hyphens (maximum 63 characters).");
  if (options.enableLanding && !landingQuestionOffered(platform, linuxAccepted)) {
    throw failure("CONFIGURE_PLATFORM", "Landing builds on WSL2/Linux are awaiting acceptance. Omit --enable-landing, or run on macOS.");
  }
  const locale = options.locale ?? "he-IL";
  const timezone = options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  new Intl.Locale(locale);
  new Intl.DateTimeFormat(locale, { timeZone: timezone });
  const pipeline = options.pipeline ?? "direct";
  if (!["direct", "council"].includes(pipeline)) throw new Error("Pipeline must be direct or council.");
  const envPath = path.join(projectRoot, ".env.local");
  if (await exists(envPath)) throw failure("CONFIGURE_EXISTS", ".env.local already exists; existing installation preserved. Use a separate application clone for another client.");
  const previewPort = await previewPortFor(options);
  const marker = options.answers === undefined ? undefined
    : incompleteMarker(projectRoot, name, fact);
  // Non-Latin names get a random id. Reuse a matching interrupted attempt so
  // retrying cannot strand its directory when a new random id is generated.
  if (marker && options.directory === undefined && options.id === undefined && clientIdFromName(name) === "client") {
    const base = path.dirname(defaultClientDirectory(id, { ...dependencies, platform, home }));
    let entries = [];
    try { entries = await fs.readdir(base); } catch (error) { if (error.code !== "ENOENT") throw error; }
    for (const entry of entries) {
      if (/^client-[0-9]{8}-[a-f0-9]{4}$/.test(entry) && await incompleteDirectory(path.join(base, entry), marker)) { id = entry; break; }
    }
  }
  const directory = await validateNewDirectory(options.directory ?? defaultClientDirectory(id, { ...dependencies, platform, home }), projectRoot, home, marker, id);
  const workspacePath = path.join(directory, "landing");
  const profilePath = path.join(directory, "profile.json");
  const standards = path.join(directory, "standards");
  const dataDirectory = path.join(directory, "data");
  const gitConfig = ["-c", "core.hooksPath=/dev/null", "-c", "core.excludesFile=/dev/null", "-c", "commit.gpgSign=false", "-c", "user.name=Campaign Council Setup", "-c", "user.email=setup@localhost"];

  await fs.mkdir(path.dirname(directory), { recursive: true, mode: 0o700 });
  await fs.mkdir(directory, { mode: 0o700 });
  let published = false;
  try {
    if (marker) await fs.writeFile(path.join(directory, ".incomplete"), marker, { flag: "wx", mode: 0o600 });
    const privateDirectory = await fs.stat(directory);
    if ((privateDirectory.mode & 0o077) !== 0) {
      throw new Error("The destination does not support private directory permissions. In WSL2, choose a directory inside the Linux home filesystem.");
    }
    await fs.mkdir(dataDirectory, { mode: 0o700 });
    await fs.mkdir(standards, { mode: 0o700 });
    for (const name of ["copy-standard", "ads-standard", "creative-standard"]) {
      await fs.copyFile(path.join(projectRoot, "config", "standards", `${name}.default.md`), path.join(standards, `${name}.md`));
    }
    await fs.mkdir(path.join(standards, "page-types"));
    for (const name of ["premium-lead-page", "webinar-page", "squeeze-page", "upsell-page"]) {
      await fs.copyFile(path.join(projectRoot, "config", "standards", "page-types", `${name}.default.md`), path.join(standards, "page-types", `${name}.md`));
    }
    await fs.cp(path.join(projectRoot, "templates", "landing"), workspacePath, { recursive: true });
    await fs.cp(path.join(projectRoot, "vendor", "landing-skill"), path.join(workspacePath, ".agents", "skills", "landing-design-agent"), { recursive: true });
    // Under src/, not public/: globals.css imports it relatively so the bundler
    // serves it from /_next/static, inside the preview render policy.
    await fs.mkdir(path.join(workspacePath, "src", "fonts"), { recursive: true });
    await fs.copyFile(path.join(projectRoot, "assets", "fonts", "Heebo.ttf"), path.join(workspacePath, "src", "fonts", "Heebo.ttf"));
    await execute("git", [...gitConfig, "init", "-q", "-b", "main", "--template="], workspacePath);
    await execute("git", [...gitConfig, "add", "--all"], workspacePath);
    await execute("git", [...gitConfig, "commit", "-q", "-m", "Initialize neutral landing workspace"], workspacePath);
    await execute("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], workspacePath);

    const profile = JSON.parse(await fs.readFile(path.join(projectRoot, "config", "client-profile.example.json"), "utf8"));
    profile.tenant = { id, displayName: name, locale, timezone };
    profile.brand = { publicName: name, legalName: null, facts: [fact] };
    profile.pipeline = { default: pipeline, criticMaxRounds: 3 };
    profile.gates = { policy: "express", strategyByHuman: true };
    profile.copy = {
      standardPath: path.join(standards, "copy-standard.md"),
      adsStandardPath: path.join(standards, "ads-standard.md"),
      pageTypesDir: path.join(standards, "page-types"),
      voice: { firstPerson: "presenter" },
    };
    profile.creative.standardPath = path.join(standards, "creative-standard.md");
    profile.policies.capabilities.landingPageBuild = Boolean(options.enableLanding);
    profile.landing = {
      ...profile.landing,
      workspacePath,
      designStandardPath: ".agents/skills/landing-design-agent/SKILL.md",
      qaScriptPath: ".agents/skills/landing-design-agent/scripts/landing-qa.mjs",
    };
    await fs.writeFile(profilePath, `${JSON.stringify(profile, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await writeEnvironment(projectRoot, {
      CAMPAIGN_COUNCIL_CLIENT_PROFILE: profilePath,
      CAMPAIGN_COUNCIL_DATA_DIR: dataDirectory,
      LANDING_PAGES_DIR: workspacePath,
      PREVIEW_PORT: String(previewPort),
    });
    published = true;
    if (marker) await fs.unlink(path.join(directory, ".incomplete"));
    return { directory, workspacePath, profilePath, dataDirectory, envPath, landingEnabled: Boolean(options.enableLanding) };
  } catch (error) {
    // This directory was exclusively created by this invocation. Nothing in a
    // previously existing installation is removed, including a concurrent env.
    if (!published) await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

async function main(args, dependencies, machineMode) {
  const options = {};
  const names = { "--name": "name", "--id": "id", "--fact": "fact", "--directory": "directory", "--locale": "locale", "--timezone": "timezone", "--pipeline": "pipeline", "--preview-port": "previewPort", "--answers": "answers" };
  if (args.includes("--help") && !machineMode) {
    console.log("Usage: npm run configure -- [--name NAME --id client-id --fact VERIFIED_FACT --directory /absolute/new-directory] [--enable-landing] [--locale he-IL] [--timezone Asia/Jerusalem] [--pipeline direct|council] [--preview-port 4322] [--answers /absolute/answers.json | --reuse | --repair-port]\nWithout flags, prompts guide setup. Landing builds may be enabled on macOS or Ubuntu inside WSL2; other optional integrations remain disabled. Existing configuration is never overwritten.");
    return;
  }
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--reuse") options.reuse = true;
    else if (args[index] === "--repair-port") options.repairPort = true;
    else if (args[index] === "--enable-landing") options.enableLanding = true;
    else if (names[args[index]] && args[index + 1] && !args[index + 1].startsWith("--")) options[names[args[index]]] = args[++index];
    else throw new Error(`Unknown or incomplete option: ${args[index]}`);
  }
  if ([options.answers !== undefined, Boolean(options.reuse), Boolean(options.repairPort)].filter(Boolean).length > 1) throw failure("CONFIGURE_FAILED");
  if (machineMode) {
    if (options.name !== undefined || options.fact !== undefined) throw failure("CONFIGURE_FAILED");
    if ((options.reuse || options.repairPort) && Object.keys(options).some(key => !["reuse", "repairPort", "previewPort"].includes(key))) throw failure("CONFIGURE_FAILED");
  }
  if (options.repairPort || options.reuse) {
    const projectRoot = await fs.realpath(dependencies.projectRoot ?? PROJECT_ROOT);
    const platform = dependencies.platform ?? process.platform;
    if (platform !== "darwin" && platform !== "linux") throw failure("CONFIGURE_PLATFORM");
    await withConfigurationLock(projectRoot, async () => {
      if (options.repairPort) await repairPort(projectRoot, options);
      else await reuseClient(projectRoot, options, dependencies);
    }, dependencies.spawn);
    return;
  }
  if (!machineMode && process.stdin.isTTY) {
    const readline = createInterface({ input: process.stdin, output: process.stdout });
    try {
      options.name ??= await readline.question(`${messages["configure.prompt_name"]} / client name: `);
      const suggestedId = suggestedClientId(options.name);
      options.id ??= (await readline.question(`${messages["configure.prompt_id"]} / client ID [${suggestedId}]: `)).trim() || suggestedId;
      options.fact ??= await readline.question(`${messages["configure.prompt_fact"]} / verified business fact: `);
      const suggestedDirectory = defaultClientDirectory(options.id);
      options.directory ??= (await readline.question(`${messages["configure.prompt_directory"]} / new private directory [${suggestedDirectory}]: `)).trim() || suggestedDirectory;
      if (options.enableLanding === undefined && landingQuestionOffered(process.platform, linuxLandingAccepted())) {
        const answer = (await readline.question(`${messages["configure.prompt_landing"]} / enable local landing builds? [y/N]: `)).trim();
        options.enableLanding = /^(y|yes)$/i.test(answer) || answer === messages["configure.answer_yes"];
      }
    } finally { readline.close(); }
  }
  const result = await configureClient(options, dependencies);
  if (machineMode) return;
  console.log(`\nClient profile: ${result.profilePath}\nPrivate data: ${result.dataDirectory}\nLanding Git workspace: ${result.workspacePath}\nLanding builds: ${result.landingEnabled ? "enabled (doctor must pass before running)" : "disabled"}\n\nNext: npm run doctor\nThen: npm run dev\n`);
}

// Only fixed English events enter this log. Raw exceptions and child output may
// contain buyer text or unrelated directory paths, so they are never recorded.
async function openLog(home) {
  const root = path.join(home, ".campaign-board");
  const directory = path.join(root, "logs");
  const uid = process.getuid?.();
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  for (const folder of [root, directory]) {
    try { await fs.mkdir(folder, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    const stat = await fs.lstat(folder);
    if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) throw new Error("Unsafe log directory.");
    await fs.chmod(folder, 0o700);
  }
  const log = await fs.open(path.join(directory, "configure.log"), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = await log.stat();
    if (!stat.isFile() || (uid !== undefined && stat.uid !== uid) || stat.nlink !== 1) throw new Error("Unsafe log file.");
    await log.chmod(0o600);
    return log;
  } catch (error) { await log.close(); throw error; }
}

export async function runConfigure(args = process.argv.slice(2), dependencies = {}) {
  const machineMode = args.some(arg => ["--answers", "--reuse", "--repair-port"].includes(arg));
  if (!machineMode) {
    try { await main(args, dependencies, false); return 0; }
    catch (error) { console.error(`Setup stopped: ${error.message}`); return 1; }
  }
  let log;
  let code = "CONFIGURE_OK";
  try {
    log = await openLog(dependencies.home ?? os.homedir());
    await log.write("Configure started.\n");
    const execute = dependencies.run ?? ((command, commandArgs, cwd) => run(command, commandArgs, cwd, true));
    await main(args, {
      ...dependencies,
      run: async (command, commandArgs, cwd) => {
        await log.write(`${command === "npm" ? "Landing dependency installation" : "Landing repository preparation"} started.\n`);
        await execute(command, commandArgs, cwd);
        await log.write("Command completed successfully.\n");
      },
    }, true);
  } catch (error) {
    code = Object.hasOwn(outcomes, error.code) && error.code !== "CONFIGURE_OK" ? error.code : "CONFIGURE_FAILED";
  }
  try {
    if (code === "CONFIGURE_OK" && args.includes("--repair-port")) {
      await log?.write("Production build must be rebuilt after preview port repair.\n");
    }
    await log?.write(`${code}: ${outcomes[code][1]}\n`);
  }
  catch { /* Final logging cannot change the completed configuration outcome. */ }
  finally { await log?.close().catch(() => {}); }
  const status = code === "CONFIGURE_OK" ? "ok"
    : ["CONFIGURE_BUSY", "CONFIGURE_PORTS_BUSY", "CONFIGURE_MANY"].includes(code) ? "need-user" : "fail";
  console.log(messages[outcomes[code][0]]);
  console.log(`@@board step=configure status=${status} code=${code}`);
  return { ok: 0, fail: 20, "need-user": 10 }[status];
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await runConfigure();
}
