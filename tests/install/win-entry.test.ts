import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { powershells } from "./shells";
import { fileCommand } from "./file-command";
import { crc32, writeClientZip } from "../../scripts/client-zip.mjs";
import messages from "../../install/messages-he.json";

const exec = promisify(execFile);
const root = path.resolve("install/windows");
const commit = "a".repeat(40);
const url = "https://github.com/example/board/releases/download/v1/board.zip";
const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const temporary: string[] = [];
const files = ["bootstrap.ps1", "board.ps1", "elevated-wsl-install.ps1", "worker.ps1", "lib/worker.ps1"];
const codes = ["BOOT_OK", "BOOT_BUSY", "BOOT_UNCONFIGURED", "BOOT_URL", "BOOT_PATH", "BOOT_DOWNLOAD", "BOOT_CURL_OLD", "BOOT_TLS", "BOOT_HASH", "BOOT_ZIP", "BOOT_MANIFEST", "BOOT_STATE", "USAGE", "ENTRY_STATE", "WSL_PRESENT", "UAC_STARTED", "WSL_INSTALLING", "WSL_INSTALL_LOST", "ADMIN_REQUIRED", "UAC_CANCELLED", "UAC_PENDING", "UAC_WAITING", "RESTART_REQUIRED", "WSL_INSTALL_FAILED", "WSL_ENABLED", "ATTEMPT_MISMATCH", "WSL_MISSING", "DISTRO_REPAIR", "DISTRO_NOT_READY", "DISTRO_VERSION", "DISTRO_FIRST_RUN", "DISTRO_FAILED", "DISTRO_OK", "STATUS_EMPTY", "STATUS_READY", "STATUS_RUNNING", "STATUS_CANCELLED", "STATUS_FAILED", "STATUS_ENABLED"];

// Small stored ZIP writer for adversarial entry names and deliberately bad manifests.
function zip(entries: [string, Buffer][]) {
  const chunks: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const filename = Buffer.from(name), local = Buffer.alloc(30), directory = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x800, 6);
    local.writeUInt32LE(crc32(data), 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(filename.length, 26);
    directory.writeUInt32LE(0x02014b50); directory.writeUInt16LE(20, 4);
    local.copy(directory, 6, 4, 30); directory.writeUInt32LE(offset, 42);
    chunks.push(local, filename, data); central.push(directory, filename);
    offset += local.length + filename.length + data.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, directory, end]);
}
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "board-entry-")); temporary.push(dir);
  const local = path.join(dir, "\u05d3\u05e0\u05d4 \u05db\u05d4\u05df's folder");
  const state = path.join(local, "CampaignBoard"), release = path.join(state, "releases", commit);
  await fs.mkdir(path.join(state, "phases"), { recursive: true });
  await fs.mkdir(path.join(dir, "registry"));
  await fs.writeFile(path.join(dir, "registry/admin.json"), "true");
  await fs.writeFile(path.join(dir, "fake.cjs"), `const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.RECORD, JSON.stringify({args, cwd: process.cwd(), utf8: process.env.WSL_UTF8}) + '\\n');
if (args.includes('-o')) { if (!process.env.CURL_EXIT) fs.copyFileSync(process.env.ZIP, args[args.indexOf('-o') + 1]); process.exit(Number(process.env.CURL_EXIT || 0)); }
if (args.includes('--status')) process.exit(Number(process.env.WSL_EXIT || 0));
if (args.includes('/etc/os-release')) { process.stdout.write('VERSION_ID="' + (process.env.DISTRO_VERSION || '24.04') + '"\\n'); process.exit(0); }
if (args.includes('/bin/true') && process.env.PROBE_HANG === '1') setInterval(() => {}, 1000);
else { if (args.includes('--install')) process.stdout.write('x'.repeat(8000)); process.exit(Number((args.includes('/bin/true') ? process.env.PROBE_EXIT : process.env.INSTALL_EXIT) || 0)); }
`);
  const env = { ...process.env, LOCALAPPDATA: path.join(dir, "unhooked"), CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_LOCALAPPDATA: local,
    CAMPAIGN_BOARD_CURL_EXE: process.execPath, CAMPAIGN_BOARD_CURL_PREFIX: "fake.cjs",
    CAMPAIGN_BOARD_WSL_EXE: process.execPath, CAMPAIGN_BOARD_WSL_PREFIX: "fake.cjs",
    CAMPAIGN_BOARD_REG_ROOT: path.join(dir, "registry"), CAMPAIGN_BOARD_WAIT_MS: "50",
    TZ: "Asia/Jerusalem", CAMPAIGN_BOARD_PROBE_TIMEOUT_MS: "15000", RECORD: path.join(dir, "record.jsonl"), ZIP: path.join(dir, "source.zip") };
  // The curl prefix is relative to the API WorkingDirectory, never a user path argument.
  await fs.mkdir(path.join(state, "dl"), { recursive: true });
  await fs.copyFile(path.join(dir, "fake.cjs"), path.join(state, "dl", "fake.cjs"));
  return { dir, local, state, release, env };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function run(shell: string, f: Fixture, script: string, args: string[] = [], extra = {}, strict = false) {
  return fileCommand(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `${strict ? 'Set-StrictMode -Version 2; ' : ''}[Threading.Thread]::CurrentThread.CurrentCulture = [Globalization.CultureInfo]::GetCultureInfo('he-IL'); & (Join-Path $env:ENTRY_SCRIPT_DIR $env:ENTRY_SCRIPT_NAME) ${args.map(arg => arg === "-Attempt" ? arg : "'" + arg.replaceAll("'", "''") + "'").join(" ")}; exit $LASTEXITCODE`], { cwd: f.dir, env: { ...f.env, ENTRY_SCRIPT_DIR: path.dirname(script), ENTRY_SCRIPT_NAME: path.basename(script), ...extra }, timeout: 120000 });
}
function result(value: { code: number; stdout: string; stderr: string }, code: string, exit: number) {
  expect(value.stderr).toBe(""); expect(value.code, value.stdout).toBe(exit);
  expect(value.stdout).toMatch(new RegExp(`@@board step=[a-z-]+ status=[a-z-]+ code=${code}(?: attempt=[a-f0-9]{32})?(?: phase=distro-(?:install|version))?\\r?\\n?$`));
  expect(value.stdout.match(/@@board /g)).toHaveLength(1);
}
async function bootstrap(f: Fixture, data?: Buffer, overrides: Record<string, string> = {}) {
  if (data) await fs.writeFile(f.env.ZIP, data);
  else {
    const payload: Record<string, Buffer> = { "install/messages-he.json": Buffer.from(JSON.stringify(messages)), "hello.txt": Buffer.from("hello\n"), "app/[id]/x.ts": Buffer.from("export {};\n"), "\u05e9\u05dc\u05d5\u05dd.txt": Buffer.from("unicode name"), [`app/${"x".repeat(60)}/x.ts`]: Buffer.from("long path") };
    await writeClientZip(f.env.ZIP, async (name: string) => ({ size: payload[name].length, read: async () => payload[name] }),
      Object.keys(payload).map(name => `campaign-council/${name}`), Object.keys(payload).map(name => `100644 blob ${commit}\t${name}\0`).join(""), commit);
  }
  const values = { __BOARD_ZIP_URL__: url, __BOARD_ZIP_SHA256__: hash(await fs.readFile(f.env.ZIP)), __BOARD_COMMIT__: commit, ...overrides };
  let source = await fs.readFile(path.join(root, "bootstrap.ps1"), "utf8");
  for (const [key, value] of Object.entries(values)) source = source.replace(key, value);
  const script = path.join(f.dir, "bootstrap.ps1"); await fs.writeFile(script, source); return script;
}
async function board(f: Fixture) {
  await fs.cp(root, path.join(f.release, "install/windows"), { recursive: true });
  await fs.copyFile("install/messages-he.json", path.join(f.release, "install/messages-he.json"));
  await fs.writeFile(path.join(f.state, "current.json"), JSON.stringify({ commit, zipSha256: "b".repeat(64), manifestSha256: "c".repeat(64) }));
  return path.join(f.release, "install/windows/board.ps1");
}
async function registry(f: Fixture, value: unknown = [{ DistributionName: "Ubuntu-24.04", Version: 2, State: 1 }]) {
  await fs.writeFile(path.join(f.env.CAMPAIGN_BOARD_REG_ROOT, "lxss.json"), JSON.stringify(value));
}
async function elevation(f: Fixture, mode: "cancel" | "start" | "wrapper" | "pending" = "start") {
  const filename = path.join(f.dir, "elevate.ps1");
  const body = mode === "cancel" ? `Add-Type -TypeDefinition 'public static class CancelElevation { public static void Start() { throw new System.ComponentModel.Win32Exception(1223); } }'
try { [CancelElevation]::Start() } catch {
    [IO.File]::WriteAllText((Join-Path $env:CAMPAIGN_BOARD_REG_ROOT 'cancel-type.txt'), ($_.Exception.GetType().Name + ':' + $_.Exception.InnerException.GetType().Name + ':' + $_.Exception.InnerException.NativeErrorCode))
    throw
}` : mode === "wrapper" ? "Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList @('-NoProfile', '-EncodedCommand', $EncodedCommand) -RedirectStandardOutput (Join-Path $env:CAMPAIGN_BOARD_REG_ROOT 'elevated.out') -RedirectStandardError (Join-Path $env:CAMPAIGN_BOARD_REG_ROOT 'elevated.err') -PassThru" : mode === "pending" ? "$null = $EncodedCommand" : `@{ ProcessId = 4242; Name = 'powershell.exe'; CreationDate = [DateTime]::UtcNow.ToString('o'); CommandLine = $null } | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath (Join-Path $env:CAMPAIGN_BOARD_REG_ROOT 'elevated.json') -Encoding UTF8
[pscustomobject]@{ Id = 4242 }`;
  await fs.writeFile(filename, `param([string]$EncodedCommand)\n${body}\n`);
  f.env = { ...f.env, ...{ CAMPAIGN_BOARD_ELEVATE: filename } };
}
async function awaitCompletion(f: Fixture) {
  const deadline = Date.now() + 20000;
  do {
    let record: any;
    try { record = JSON.parse(await fs.readFile(path.join(f.state, "phases/enable-wsl.json"), "utf8")); }
    catch (error) {
      // The elevated fixture replaces the record atomically; on Windows the name can
      // be briefly absent, locked or empty mid-replace (seen on the beta 5.1 runner).
      const code = (error as NodeJS.ErrnoException).code;
      if (!(error instanceof SyntaxError) && !["ENOENT", "EBUSY", "EPERM", "EACCES"].includes(code ?? "")) throw error;
    }
    if (record && record.state !== "requested") return record;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  throw new Error("Elevated fixture did not publish completion");
}
async function completion(f: Fixture, state: string, extra = {}) {
  const filename = path.join(f.state, "phases/enable-wsl.json");
  const record = JSON.parse(await fs.readFile(filename, "utf8"));
  await fs.writeFile(filename, JSON.stringify({ ...record, state, ...extra })); return record;
}
afterEach(async () => { await Promise.all(temporary.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))); });

// Retain a visible skipped suite on hosts without either shell.
for (const shell of powershells.length ? powershells : ["unavailable"]) describe.skipIf(!powershells.length)(`Windows entry (${shell})`, { timeout: 120000 }, () => {
  it("reads empty registry fixture arrays under strict mode", async () => {
    const f = await fixture();
    await registry(f, []);
    await fs.writeFile(path.join(f.env.CAMPAIGN_BOARD_REG_ROOT, "elevated.json"), "[]");
    const script = path.join(f.dir, "empty-registry.ps1");
    await fs.writeFile(script, `$ErrorActionPreference = 'Stop'
. '${path.join(root, "lib/entry.ps1").replaceAll("'", "''")}'
$distributions = @(Get-EntryDistributions)
$null = @($distributions | Where-Object { $_.DistributionName -ceq 'Ubuntu-24.04' })
@{ count = $distributions.Count; elevatedAbsent = ($null -eq (Get-EntryElevatedProcess 4242)) } | ConvertTo-Json -Compress
exit 0
`);
    const value = await run(shell, f, script, [], {}, true);
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(value.stdout)).toEqual({ count: 0, elevatedAbsent: true });
  });
  it("downloads a real release zip, handles a Unicode/spaced/apostrophe home and reuses a verified release", async () => {
    const f = await fixture(), script = await bootstrap(f);
    result(await run(shell, f, script), "BOOT_OK", 0);
    expect(JSON.parse(await fs.readFile(path.join(f.state, "current.json"), "utf8"))).toEqual({ commit, zipSha256: hash(await fs.readFile(f.env.ZIP)), manifestSha256: hash(await fs.readFile(path.join(f.release, "MANIFEST.sha256"))) });
    expect(await fs.readFile(path.join(f.release, "hello.txt"), "utf8")).toBe("hello\n");
    expect(await fs.readFile(path.join(f.release, "app/[id]/x.ts"), "utf8")).toBe("export {};\n");
    expect(await fs.readFile(path.join(f.release, "\u05e9\u05dc\u05d5\u05dd.txt"), "utf8")).toBe("unicode name");
    expect(await fs.readFile(path.join(f.release, `app/${"x".repeat(60)}/x.ts`), "utf8")).toBe("long path");
    const before = await fs.stat(path.join(f.release, "hello.txt"));
    result(await run(shell, f, script), "BOOT_OK", 0);
    expect((await fs.stat(path.join(f.release, "hello.txt"))).mtimeMs).toBe(before.mtimeMs);
    for (const record of (await fs.readFile(f.env.RECORD, "utf8")).trim().split("\n").map(line => JSON.parse(line))) {
      expect(record.args).toEqual(["-q", "-fsSL", "--proto", "=https", "--proto-redir", "=https", "--max-filesize", "268435456", "--ssl-revoke-best-effort", "--retry", "3", "--speed-limit", "1024", "--speed-time", "60", "-o", expect.stringMatching(/^board-[a-f0-9]{32}\.zip\.part$/), url]);
      expect(record.args.join(" ")).not.toContain(f.local); expect(await fs.realpath(record.cwd)).toBe(await fs.realpath(path.join(f.state, "dl"))); // macOS reports temp folders under /private
    }
    await fs.writeFile(path.join(f.release, "hello.txt"), "broken");
    result(await run(shell, f, script), "BOOT_OK", 0);
    expect((await fs.readdir(path.join(f.state, "releases"))).some(name => name.startsWith(`${commit}.bad-`))).toBe(true);
  });
  it('resumes a verified release without ever creating a partial folder and republishes the same pointer and BOOT_OK lines', async () => {
    const f = await fixture(), script = await bootstrap(f);
    const first = await run(shell, f, script);
    result(first, 'BOOT_OK', 0);
    const pointer = await fs.readFile(path.join(f.state, 'current.json'), 'utf8');
    const source = await fs.readFile(script, 'utf8');
    const create = '[void][IO.Directory]::CreateDirectory($partial)';
    expect(source).toContain(create);
    // Fail even if a transient partial would have been removed before the run ends.
    await fs.writeFile(script, source.replace(create, "throw 'unexpected extraction'; " + create));
    await fs.unlink(path.join(f.state, 'current.json'));
    const resumed = await run(shell, f, script);
    result(resumed, 'BOOT_OK', 0);
    expect(resumed.stdout).toBe(first.stdout);
    expect(JSON.parse(await fs.readFile(path.join(f.state, 'current.json'), 'utf8'))).toEqual(JSON.parse(pointer));
    expect(await fs.readdir(path.join(f.state, 'releases'))).toEqual([commit]);
  });
  it('extracts and replaces a verified release whose manifest differs from the pinned archive', async () => {
    const f = await fixture(), script = await bootstrap(f);
    result(await run(shell, f, script), 'BOOT_OK', 0);
    const pointer = JSON.parse(await fs.readFile(path.join(f.state, 'current.json'), 'utf8'));
    const manifest = path.join(f.release, 'MANIFEST.sha256');
    await fs.writeFile(path.join(f.release, 'hello.txt'), 'older release\n');
    const olderManifest = (await fs.readFile(manifest, 'utf8')).replace(hash('hello\n'), hash('older release\n'));
    await fs.writeFile(manifest, olderManifest);
    result(await run(shell, f, script), 'BOOT_OK', 0);
    expect(await fs.readFile(path.join(f.release, 'hello.txt'), 'utf8')).toBe('hello\n');
    expect(JSON.parse(await fs.readFile(path.join(f.state, 'current.json'), 'utf8'))).toEqual(pointer);
    const backups = (await fs.readdir(path.join(f.state, 'releases'))).filter(name => name.startsWith(`${commit}.bad-`));
    expect(backups).toHaveLength(1);
    expect(await fs.readFile(path.join(f.state, 'releases', backups[0], 'MANIFEST.sha256'), 'utf8')).toBe(olderManifest);
    expect((await fs.readdir(path.join(f.state, 'releases'))).filter(name => name.includes('.partial-'))).toEqual([]);
  });
  it.each(['RELEASE_ZIP_URL', '__BOARD_ZIP_URL__'])('reports an unfilled URL %s as unconfigured with the other pins filled', async placeholder => {
    const f = await fixture();
    result(await run(shell, f, await bootstrap(f, undefined, { __BOARD_ZIP_URL__: placeholder })), 'BOOT_UNCONFIGURED', 20);
  });
  it('rejects uppercase commits before downloading', async () => {
    const f = await fixture();
    result(await run(shell, f, await bootstrap(f, undefined, { __BOARD_COMMIT__: 'A'.repeat(40) })), 'BOOT_UNCONFIGURED', 20);
  });
  it.each(['download', 'extraction', 'publication'])('resumes after interruption during %s', async stage => {
    const f = await fixture(), script = await bootstrap(f);
    const original = await fs.readFile(script, 'utf8');
    // Environment.Exit skips catch/finally just like a tool-killed process.
    const marker = stage === 'download' ? "$failure = 'BOOT_HASH'" : stage === 'extraction' ? '$outputStream.Write($buffer, 0, $count)' : '$partial = $null; $script:MessageRoot = $release';
    expect(original).toContain(marker);
    await fs.writeFile(script, original.replace(marker, '[Environment]::Exit(99); ' + marker));
    expect((await run(shell, f, script)).code).toBe(99);
    const releaseMtime = stage === 'publication' ? (await fs.stat(path.join(f.release, 'hello.txt'))).mtimeMs : null;
    await fs.writeFile(script, original);
    result(await run(shell, f, script), 'BOOT_OK', 0);
    expect(await fs.readFile(path.join(f.release, 'hello.txt'), 'utf8')).toBe('hello\n');
    expect(JSON.parse(await fs.readFile(path.join(f.state, 'current.json'), 'utf8')).commit).toBe(commit);
    if (releaseMtime !== null) expect((await fs.stat(path.join(f.release, 'hello.txt'))).mtimeMs).toBe(releaseMtime);
    const records = (await fs.readFile(f.env.RECORD, 'utf8')).trim().split('\n').map(line => JSON.parse(line).args);
    expect(records).toHaveLength(stage === 'download' ? 2 : 1);
    if (records.length === 2) expect(records[0][records[0].indexOf('-o') + 1]).not.toBe(records[1][records[1].indexOf('-o') + 1]);
  });
  it("deletes a hash mismatch and identifies TLS errors", async () => {
    const f = await fixture(), script = await bootstrap(f, undefined, { __BOARD_ZIP_SHA256__: "0".repeat(64) });
    result(await run(shell, f, script), "BOOT_HASH", 20);
    expect((await fs.readdir(path.join(f.state, "dl"))).filter(name => name.endsWith(".part"))).toEqual([]);
    result(await run(shell, f, script, [], { CURL_EXIT: "60" }), "BOOT_TLS", 20);
    result(await run(shell, f, script, [], { CURL_EXIT: "7" }), "BOOT_DOWNLOAD", 20);
  });
  it("reuses the pinned download without touching unrelated abandoned files", async () => {
    const f = await fixture(), script = await bootstrap(f);
    const abandoned = path.join(f.state, "dl/board.zip.part"); await fs.writeFile(abandoned, "orphan");
    result(await run(shell, f, script), "BOOT_OK", 0);
    result(await run(shell, f, script), "BOOT_OK", 0);
    const calls = (await fs.readFile(f.env.RECORD, "utf8")).trim().split("\n").map(line => JSON.parse(line).args);
    expect(calls).toHaveLength(1);
    expect(await fs.readFile(abandoned, "utf8")).toBe("orphan");
    const archive = path.join(f.state, 'dl', 'board-' + hash(await fs.readFile(f.env.ZIP)) + '.zip');
    await fs.writeFile(archive, 'corrupted cache');
    result(await run(shell, f, script), 'BOOT_OK', 0);
    expect(await fs.readFile(archive)).toEqual(await fs.readFile(f.env.ZIP));
    expect((await fs.readFile(f.env.RECORD, 'utf8')).trim().split('\n')).toHaveLength(2);
  });
  it('reports bootstrap contention in Hebrew before downloading or cleaning stale files', async () => {
    const f = await fixture(), script = await bootstrap(f);
    const stale = path.join(f.state, 'dl', 'board-' + 'c'.repeat(32) + '.zip.part');
    await fs.writeFile(stale, 'old'); await fs.utimes(stale, 1, 1);
    const harness = path.join(f.dir, 'locked.ps1');
    await fs.writeFile(harness, `$held = [IO.File]::Open((Join-Path $env:CAMPAIGN_BOARD_LOCALAPPDATA 'CampaignBoard/dl/bootstrap.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
try { & (Join-Path $env:ENTRY_SCRIPT_DIR 'bootstrap.ps1'); exit $LASTEXITCODE } finally { $held.Dispose() }
`);
    const busy = await run(shell, f, harness);
    result(busy, 'BOOT_BUSY', 10);
    expect(busy.stdout).toContain('חכה דקה והדבק שוב את משפט ההתקנה.');
    expect(await fs.readFile(stale, 'utf8')).toBe('old');
    await expect(fs.stat(f.env.RECORD)).rejects.toThrow();
    result(await run(shell, f, script), 'BOOT_OK', 0);
    await expect(fs.stat(stale)).rejects.toThrow();
  });
  it('cleans only old partial download files', async () => {
    const f = await fixture(), script = await bootstrap(f);
    const oldPart = path.join(f.state, 'dl', 'board-' + 'c'.repeat(32) + '.zip.part');
    const freshPart = path.join(f.state, 'dl', 'board-' + 'd'.repeat(32) + '.zip.part');
    const oldTree = path.join(f.state, 'releases', commit + '.partial-' + 'c'.repeat(32));
    const freshTree = path.join(f.state, 'releases', commit + '.partial-' + 'd'.repeat(32));
    const unrelated = path.join(f.state, 'releases', 'keep.partial');
    for (const file of [oldPart, freshPart]) await fs.writeFile(file, 'keep');
    for (const tree of [oldTree, freshTree, unrelated]) { await fs.mkdir(tree, { recursive: true }); await fs.writeFile(path.join(tree, 'keep'), 'keep'); }
    for (const item of [oldPart, oldTree, unrelated]) await fs.utimes(item, 1, 1);
    result(await run(shell, f, script), 'BOOT_OK', 0);
    await expect(fs.stat(oldPart)).rejects.toThrow();
    // Stale release folders are never deleted (a recursive delete can race a junction swap).
    for (const item of [freshPart, freshTree, unrelated, oldTree]) expect(await fs.stat(item)).toBeDefined();
  });
  it.each(['directory', 'junction'])('stale download cleanup preserves a matching %s and buyer data', async kind => {
    const f = await fixture(), script = await bootstrap(f);
    const tree = path.join(f.state, 'dl', 'board-' + 'e'.repeat(32) + '.zip.part');
    const target = path.join(f.dir, 'buyer-data');
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'keep'), 'buyer data');
    if (kind === 'directory') {
      await fs.mkdir(path.join(tree, 'nested'), { recursive: true });
      await fs.symlink(target, path.join(tree, 'nested/junction'), 'junction');
      await fs.utimes(tree, 1, 1);
    } else {
      await fs.symlink(target, tree, 'junction');
      await fs.lutimes(tree, 1, 1);
    }
    result(await run(shell, f, script), 'BOOT_OK', 0);
    expect(await fs.readFile(path.join(target, 'keep'), 'utf8')).toBe('buyer data');
    expect((await fs.stat(tree)).isDirectory()).toBe(true);
    expect((await fs.lstat(kind === 'directory' ? path.join(tree, 'nested/junction') : tree)).isSymbolicLink()).toBe(true);
  });
  it('removes its own failed download but retains its failed partial folder and another fresh download', async () => {
    const f = await fixture(), script = await bootstrap(f);
    const original = await fs.readFile(script, 'utf8');
    const other = 'board-' + 'c'.repeat(32) + '.zip.part';
    await fs.writeFile(path.join(f.state, 'dl', other), 'keep');
    await fs.writeFile(script, original.replace('$failure = \'BOOT_HASH\'', "throw 'download failed'; $failure = 'BOOT_HASH'"));
    result(await run(shell, f, script), 'BOOT_DOWNLOAD', 20);
    expect((await fs.readdir(path.join(f.state, 'dl'))).filter(n => n.endsWith('.part'))).toEqual([other]);
    await fs.writeFile(script, original.replace('$outputStream.Write($buffer, 0, $count)', "throw 'extract failed'; $outputStream.Write($buffer, 0, $count)"));
    result(await run(shell, f, script), 'BOOT_ZIP', 20);
    const partials = (await fs.readdir(path.join(f.state, 'releases'))).filter(n => n.includes('.partial-'));
    expect(partials).toHaveLength(1);
    expect((await fs.stat(path.join(f.state, 'releases', partials[0]))).isDirectory()).toBe(true);
    expect((await fs.readdir(path.join(f.state, 'dl'))).filter(n => n.endsWith('.part'))).toEqual([other]);
  });
  it.each(["IOException", "UnauthorizedAccessException"])("retries transient %s for both release moves", async exception => {
    const f = await fixture(), script = await bootstrap(f);
    result(await run(shell, f, script), "BOOT_OK", 0);
    await fs.writeFile(path.join(f.release, "hello.txt"), "broken");
    const source = await fs.readFile(script, "utf8");
    expect(source).toContain("[IO.Directory]::Move($Source, $Destination)");
    const instrumented = source.replace("[IO.Directory]::Move($Source, $Destination)", "Invoke-TestMove $Source $Destination");
    const injection = `$script:moveCounts = @{}
function Invoke-TestMove {
    param($Source, $Destination)
    if (!$script:moveCounts.ContainsKey($Source)) { $script:moveCounts[$Source] = 0 }
    $script:moveCounts[$Source]++
    if ($script:moveCounts[$Source] -le 2) { throw (New-Object ${exception === "IOException" ? "IO.IOException" : exception} 'busy') }
    [IO.File]::AppendAllText($env:MOVE_TRACE, ([string]$script:moveCounts[$Source] + [Environment]::NewLine))
    [IO.Directory]::Move($Source, $Destination)
}
`;
    await fs.writeFile(script, injection + instrumented);
    const trace = path.join(f.dir, "moves.txt");
    result(await run(shell, f, script, [], { MOVE_TRACE: trace }), "BOOT_OK", 0);
    expect((await fs.readFile(trace, "utf8")).trim().split(/\r?\n/)).toEqual(["3", "3"]);
  });
  it("publishes current.json and retains a redundant partial when the release verifies only after extraction", async () => {
    const f = await fixture(), script = await bootstrap(f);
    result(await run(shell, f, script), "BOOT_OK", 0);
    await fs.rm(path.join(f.state, "current.json"));
    const injection = `$script:releaseChecks = 0
function Test-BootManifest {
    param([string]$Root)
    if ([IO.Path]::GetFileName($Root) -ceq '${commit}') {
        $script:releaseChecks++
        if ($script:releaseChecks -eq 1) { return $false }
    }
    return (Test-ActualManifest $Root)
}
`;
    await fs.writeFile(script, injection + (await fs.readFile(script, "utf8")).replace('function Test-BootManifest {', 'function Test-ActualManifest {'));
    result(await run(shell, f, script), "BOOT_OK", 0);
    expect(JSON.parse(await fs.readFile(path.join(f.state, "current.json"), "utf8")).commit).toBe(commit);
    const partials = (await fs.readdir(path.join(f.state, 'releases'))).filter(name => name.includes('.partial-'));
    expect(partials).toHaveLength(1);
    expect(await fs.readFile(path.join(f.state, 'releases', partials[0], 'hello.txt'), 'utf8')).toBe('hello\n');
  });
  it("publishes entry records through the retrying shared writer with ACL fallback", async () => {
    const f = await fixture();
    const harness = path.join(f.dir, "record-retry.ps1");
    await fs.writeFile(harness, `$ErrorActionPreference = 'Stop'
. $env:ENTRY_LIBRARY
function Write-AtomicUtf8 {
    param($Path, $Text, [switch]$AllowAclFallback)
    if (!$AllowAclFallback) { throw 'missing ACL fallback' }
    [IO.File]::WriteAllText($Path, $Text)
}
$phases = Join-Path (Get-EntryRoot) 'phases'
$request = @{ attempt = '${"a".repeat(32)}'; startedAtUnix = Get-EntryNowUnix }
[IO.File]::WriteAllText((Join-Path $phases 'enable-wsl.current'), $request.attempt)
$lock = Open-EntryLock $phases
try { Write-EntryRecord $phases $request 'ok' 0 } finally { $lock.Dispose() }
(Read-EntryJson (Join-Path $phases 'enable-wsl.json')).state
exit 0
`);
    const value = await run(shell, f, harness, [], { ENTRY_LIBRARY: path.join(root, "lib/entry.ps1") });
    expect(value.code).toBe(0); expect(value.stdout.trim()).toBe("ok");
  });
  it.each(["extra", "changed", "missing", "commit", "case"])("rejects %s manifest differences without replacing current.json", async mode => {
    const f = await fixture();
    const manifest = `# commit ${mode === "commit" ? "b".repeat(40) : commit}\n${hash("hello")}  ${mode === "case" ? "HELLO.txt" : "hello.txt"}\n`;
    const entries: [string, Buffer][] = [["campaign-council/MANIFEST.sha256", Buffer.from(manifest)]];
    if (mode !== "missing") entries.push(["campaign-council/hello.txt", Buffer.from(mode === "changed" ? "jello" : "hello")]);
    if (mode === "extra") entries.push(["campaign-council/extra.txt", Buffer.from("extra")]);
    await fs.writeFile(path.join(f.state, "current.json"), "old pointer");
    result(await run(shell, f, await bootstrap(f, zip(entries))), "BOOT_MANIFEST", 20);
    expect(await fs.readdir(path.join(f.state, "releases"))).toEqual([expect.stringMatching(new RegExp(`^${commit}\\.partial-[0-9a-f]{32}$`))]);
    expect(await fs.readFile(path.join(f.state, "current.json"), "utf8")).toBe("old pointer");
  });
  it.each(["../x", "a/../../x", "C:x", "/x", "a\\b", "con.txt", "COM0.txt", "LPT0", "a:b", "aux/x", "x. ", "x."])("rejects unsafe ZIP name %s", async name => {
    const f = await fixture();
    result(await run(shell, f, await bootstrap(f, zip([[`campaign-council/${name}`, Buffer.from("bad")]]))), "BOOT_ZIP", 20);
    expect(await fs.readdir(path.join(f.state, "releases"))).toEqual([expect.stringMatching(new RegExp(`^${commit}\\.partial-[0-9a-f]{32}$`))]);
  });
  it("rejects placeholders, unsafe URLs and invalid local paths before downloading", async () => {
    const f = await fixture();
    result(await run(shell, f, path.join(root, "bootstrap.ps1")), "BOOT_UNCONFIGURED", 20);
    result(await run(shell, f, await bootstrap(f, undefined, { __BOARD_ZIP_URL__: "https://evil.example/file.zip" })), "BOOT_URL", 20);
    await fs.rm(f.env.ZIP);
    const script = await bootstrap(f);
    for (const local of ["", "relative", "C:relative", "\\\\server\\share"]) result(await run(shell, f, script, [], { CAMPAIGN_BOARD_LOCALAPPDATA: local, LOCALAPPDATA: local }), "BOOT_PATH", 20);
    await expect(fs.stat(f.env.RECORD)).rejects.toThrow();
  });
  it("ignores bootstrap test hooks without explicit test mode", async () => {
    const f = await fixture(), script = await bootstrap(f);
    result(await run(shell, f, script, [], { CAMPAIGN_BOARD_TEST: "0", LOCALAPPDATA: "relative" }), "BOOT_PATH", 20);
    await expect(fs.stat(f.env.RECORD)).rejects.toThrow();
  });
  it("ignores fake curl and its prefix in production even with a valid local folder", async () => {
    const f = await fixture(), script = await bootstrap(f);
    const production = path.join(f.dir, "production");
    result(await run(shell, f, script, [], { CAMPAIGN_BOARD_TEST: "0", LOCALAPPDATA: production, SystemRoot: f.dir }), "BOOT_DOWNLOAD", 20);
    await expect(fs.stat(f.env.RECORD)).rejects.toThrow();
    expect(await fs.readdir(path.join(production, "CampaignBoard/releases"))).toEqual([]);
  });
  it.each(["count", "duplicate", "case", "link"])("rejects ZIP %s abuse", async mode => {
    const f = await fixture();
    const entries: [string, Buffer][] = mode === "count"
      ? Array.from({ length: 20001 }, (_, i) => [`campaign-council/${i}`, Buffer.alloc(0)])
      : [["campaign-council/file", Buffer.from("x")]];
    if (mode === "duplicate") entries.push(entries[0]);
    if (mode === "case") entries.push(["campaign-council/FILE", Buffer.from("x")]);
    const data = zip(entries);
    if (mode === "link") data.writeUInt32LE((0o120777 << 16) >>> 0, data.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 38);
    result(await run(shell, f, await bootstrap(f, data)), "BOOT_ZIP", 20);
    expect(await fs.readdir(path.join(f.state, "releases"))).toEqual([expect.stringMatching(new RegExp(`^${commit}\\.partial-[0-9a-f]{32}$`))]);
    await expect(fs.stat(path.join(f.state, "current.json"))).rejects.toThrow();
  });
  it("rejects unknown phases and reports status without paths", async () => {
    const f = await fixture(), script = await board(f);
    const unknown = await run(shell, f, script, ["unknown"]);
    result(unknown, "USAGE", 2); expect(unknown.stdout).toContain("@@board step=board ");
    const status = await run(shell, f, script, ["status"]); result(status, "STATUS_READY", 0);
    expect(status.stdout).not.toContain(f.local);
  });
  it("preserves bootstrap 20 and board 10, 20, 30 through the documented -Command wrapper", async () => {
    const f = await fixture(), script = await board(f);
    result(await run(shell, f, path.join(root, "bootstrap.ps1")), "BOOT_UNCONFIGURED", 20);
    await elevation(f, "cancel");
    result(await run(shell, f, script, ["enable-wsl"]), "UAC_CANCELLED", 10);
    await elevation(f);
    result(await run(shell, f, script, ["enable-wsl"]), "UAC_STARTED", 30);
    await completion(f, "failed");
    result(await run(shell, f, script, ["wait-enable-wsl"]), "WSL_INSTALL_FAILED", 20);
  });
  it("preflights the aggregate ZIP size before creating even the first canary file", async () => {
    const f = await fixture();
    const data = zip([["campaign-council/canary", Buffer.from("ok")], ["campaign-council/big1", Buffer.from("x")], ["campaign-council/big2", Buffer.from("x")]]);
    let index = 0;
    for (let offset = 0; offset < data.length - 4; offset++) {
      if (data.readUInt32LE(offset) === 0x02014b50 && index++ > 0) data.writeUInt32LE(600 * 1024 * 1024, offset + 24);
    }
    const script = await bootstrap(f, data);
    // Record every attempted extracted-file creation, surviving failure cleanup.
    const source = await fs.readFile(script, "utf8");
    expect(source).toContain("$outputStream = [IO.File]::Open($target,");
    await fs.writeFile(script, source.replace("$outputStream = [IO.File]::Open($target,", "[IO.File]::AppendAllText($env:EXTRACTION_TRACE, $target); $outputStream = [IO.File]::Open($target,"));
    const trace = path.join(f.dir, "extraction.txt");
    result(await run(shell, f, script, [], { EXTRACTION_TRACE: trace }), "BOOT_ZIP", 20);
    await expect(fs.stat(trace)).rejects.toThrow();
  });
  it.skipIf(process.platform !== "win32")("rejects an 8.3 manifest alias balanced by an unlisted file", async context => {
    const f = await fixture(), script = await bootstrap(f);
    const tree = path.join(f.dir, "alias-tree"); await fs.mkdir(tree);
    await fs.writeFile(path.join(tree, "longfilename.txt"), "hello");
    await fs.writeFile(path.join(tree, "extra.txt"), "extra");
    const harness = path.join(f.dir, "alias.ps1");
    const definitions = (await fs.readFile(script, "utf8")).split("$partial = $null;")[0];
    await fs.writeFile(harness, definitions + `
try { $short = (New-Object -ComObject Scripting.FileSystemObject).GetFile((Join-Path $env:ALIAS_TREE 'longfilename.txt')).ShortPath }
catch { Write-Output 'SKIP: 8.3 alias lookup is unavailable on this runner'; exit 0 }
$alias = [IO.Path]::GetFileName($short)
if ($alias -ieq 'longfilename.txt') { Write-Output 'SKIP: 8.3 name creation is disabled on this volume'; exit 0 }
$lines = @('# commit ${commit}', '${hash("hello")}  longfilename.txt', ('${hash("hello")}  ' + $alias))
[IO.File]::WriteAllLines((Join-Path $env:ALIAS_TREE 'MANIFEST.sha256'), $lines)
Write-Output (Test-BootManifest $env:ALIAS_TREE)
exit 0
`);
    const output = await run(shell, f, harness, [], { ALIAS_TREE: tree });
    expect(output.code).toBe(0);
    if (output.stdout.startsWith("SKIP:")) context.skip(output.stdout.trim());
    expect(output.stdout.trim()).toBe("False");
  });
  it("uses integer UTC age under he-IL and a non-UTC time zone where supported", async () => {
    const f = await fixture(), script = await board(f); await elevation(f, "pending");
    result(await run(shell, f, script, ["enable-wsl"]), "UAC_STARTED", 30);
    const request = JSON.parse(await fs.readFile(path.join(f.state, "phases/enable-wsl.request.json"), "utf8"));
    expect(Number.isInteger(request.startedAtUnix)).toBe(true);
    expect(Math.abs(request.startedAtUnix - Date.now() / 1000)).toBeLessThan(30);
    result(await run(shell, f, script, ["wait-enable-wsl"], { CAMPAIGN_BOARD_NOW_OFFSET_S: "800" }), "UAC_WAITING", 30);
    result(await run(shell, f, script, ["wait-enable-wsl"], { CAMPAIGN_BOARD_NOW_OFFSET_S: "901" }), "UAC_PENDING", 10);
    const harness = path.join(f.dir, "culture.ps1");
    await fs.writeFile(harness, "@{ culture = [Threading.Thread]::CurrentThread.CurrentCulture.Name; offset = [TimeZoneInfo]::Local.GetUtcOffset([DateTime]::UtcNow).TotalHours } | ConvertTo-Json -Depth 20; exit 0");
    const culture = JSON.parse((await run(shell, f, harness)).stdout);
    expect(culture.culture).toBe("he-IL");
    if (process.platform !== "win32") expect(culture.offset).not.toBe(0);
    // Windows uses its configured system zone; changing it would affect the runner.
  });
  it.each(["missing", "requested"])("does not request restart for a %s result", async state => {
    const f = await fixture(), script = await board(f); await elevation(f);
    result(await run(shell, f, script, ["enable-wsl"]), "UAC_STARTED", 30);
    if (state === "missing") await fs.rm(path.join(f.state, "phases/enable-wsl.json"));
    await fs.writeFile(path.join(f.env.CAMPAIGN_BOARD_REG_ROOT, "RebootPending.json"), "true");
    result(await run(shell, f, script, ["wait-enable-wsl"]), "WSL_INSTALLING", 30);
  });
  it.each(["unrelated", "reused-pid", "wrong-name"])("detects a lost elevated process despite %s process information", async mode => {
    const f = await fixture(), script = await board(f); await elevation(f);
    result(await run(shell, f, script, ["enable-wsl"]), "UAC_STARTED", 30);
    const request = JSON.parse(await fs.readFile(path.join(f.state, "phases/enable-wsl.request.json"), "utf8"));
    expect(request.elevatedPid).toBe(4242);
    const launched = JSON.parse((await fs.readFile(path.join(f.env.CAMPAIGN_BOARD_REG_ROOT, "elevated.json"), "utf8")).replace(/^\uFEFF/, ""));
    expect(request.elevatedCreatedUnix).toBe(Math.floor(Date.parse(launched.CreationDate) / 1000));
    await fs.rm(path.join(f.state, "phases/enable-wsl.json"));
    await fs.writeFile(path.join(f.env.CAMPAIGN_BOARD_REG_ROOT, "elevated.json"), JSON.stringify({
      ProcessId: mode === "unrelated" ? 7777 : 4242, Name: mode === "wrong-name" ? "other.exe" : "powershell.exe",
      CommandLine: null, CreationDate: new Date((request.startedAtUnix + (mode === "reused-pid" ? 60 : 1)) * 1000).toISOString(),
    }));
    result(await run(shell, f, script, ["wait-enable-wsl"]), "WSL_INSTALL_LOST", 20);
    result(await run(shell, f, script, ["wait-enable-wsl"], { CAMPAIGN_BOARD_NOW_OFFSET_S: "901" }), "WSL_INSTALL_LOST", 20);
  });
  it("requires an administrator account before writing a request or opening UAC", async () => {
    const f = await fixture(), script = await board(f); await elevation(f, "cancel");
    await fs.writeFile(path.join(f.env.CAMPAIGN_BOARD_REG_ROOT, "admin.json"), "false");
    result(await run(shell, f, script, ["enable-wsl"]), "ADMIN_REQUIRED", 10);
    await expect(fs.stat(path.join(f.state, "phases/enable-wsl.request.json"))).rejects.toThrow();
    await expect(fs.stat(path.join(f.env.CAMPAIGN_BOARD_REG_ROOT, "cancel-type.txt"))).rejects.toThrow();
  });
  it("records UAC cancellation and skips when already usable", async () => {
    const f = await fixture(), script = await board(f); await elevation(f, "cancel");
    result(await run(shell, f, script, ["enable-wsl"]), "UAC_CANCELLED", 10);
    expect(JSON.parse(await fs.readFile(path.join(f.state, "phases/enable-wsl.json"), "utf8")).state).toBe("cancelled");
    expect(await fs.readFile(path.join(f.env.CAMPAIGN_BOARD_REG_ROOT, "cancel-type.txt"), "utf8")).toBe("MethodInvocationException:Win32Exception:1223");
    await registry(f); result(await run(shell, f, script, ["enable-wsl"]), "WSL_PRESENT", 0);
  });
  it.each([["ok", "WSL_ENABLED", 0], ["failed", "WSL_INSTALL_FAILED", 20], ["cancelled", "UAC_CANCELLED", 10]] as const)("waits for %s on the current attempt", async (state, code, exit) => {
    const f = await fixture(), script = await board(f); await elevation(f);
    result(await run(shell, f, script, ["enable-wsl"]), "UAC_STARTED", 30);
    const record = await completion(f, state); expect(record.attempt).toMatch(/^[a-f0-9]{32}$/);
    result(await run(shell, f, script, ["wait-enable-wsl"]), code, exit);
    await completion(f, "ok", { attempt: "f".repeat(32) });
    result(await run(shell, f, script, ["wait-enable-wsl"]), "ATTEMPT_MISMATCH", 20);
  });
  it.each(["registry", "feature"])("uses %s state to require a restart", async mode => {
    const f = await fixture(), script = await board(f); await elevation(f);
    result(await run(shell, f, script, ["enable-wsl"]), "UAC_STARTED", 30);
    await completion(f, "failed", { features: mode === "feature" ? ["EnablePending"] : ["Enabled"] });
    if (mode === "registry") await fs.writeFile(path.join(f.env.CAMPAIGN_BOARD_REG_ROOT, "RebootPending.json"), "true");
    result(await run(shell, f, script, ["wait-enable-wsl"]), "RESTART_REQUIRED", 10);
  });
  it("bounds polling, persists the request independently and handles an absent completion", async () => {
    const f = await fixture(), script = await board(f); await elevation(f, "pending");
    result(await run(shell, f, script, ["enable-wsl"]), "UAC_STARTED", 30);
    result(await run(shell, f, script, ["wait-enable-wsl"]), "UAC_WAITING", 30);
    await fs.rm(path.join(f.state, "phases/enable-wsl.json"));
    result(await run(shell, f, script, ["wait-enable-wsl"], { CAMPAIGN_BOARD_NOW_OFFSET_S: "901" }), "UAC_PENDING", 10);
  });
  it("retains an active attempt and does not declare a live elevated process pending", async () => {
    const f = await fixture(), script = await board(f); await elevation(f); await registry(f, []);
    const first = await run(shell, f, script, ["enable-wsl"], {}, true); result(first, "UAC_STARTED", 30);
    const second = await run(shell, f, script, ["enable-wsl"], {}, true); result(second, "WSL_INSTALLING", 30);
    expect(second.stdout.match(/attempt=[a-f0-9]{32}/)?.[0]).toBe(first.stdout.match(/attempt=[a-f0-9]{32}/)?.[0]);
    result(await run(shell, f, script, ["wait-enable-wsl"], { CAMPAIGN_BOARD_NOW_OFFSET_S: "901" }, true), "WSL_INSTALLING", 30);
  });
  it("records native installation failure and refuses a stale elevated attempt", async () => {
    const f = await fixture(), script = await board(f); await elevation(f, "wrapper");
    result(await run(shell, f, script, ["enable-wsl"], { INSTALL_EXIT: "7" }), "UAC_STARTED", 30);
    await awaitCompletion(f);
    result(await run(shell, f, script, ["wait-enable-wsl"]), "WSL_INSTALL_FAILED", 20);
    const filename = path.join(f.state, "phases/enable-wsl.json"), before = await fs.readFile(filename);
    const stale = await run(shell, f, path.join(f.release, "install/windows/elevated-wsl-install.ps1"), ["-Attempt", "f".repeat(32)]);
    expect(stale.code).toBe(20); expect(stale.stdout).toBe(""); expect(await fs.readFile(filename)).toEqual(before);
  });
  it.each(["ADDTYPE_TEMP", "NATIVE_UNAVAILABLE", "NATIVE_UNAVAILABLE_CODE", "PRIVATE_DIAGNOSTIC"] as const)("preserves the elevated native failure and allowlists other errors (%s)", async error => {
    // Strict mode needs an explicit empty distro list: a missing lxss.json reads as @($null).
    const f = await fixture(), script = await board(f); await elevation(f, "wrapper"); await registry(f, []);
    const worker = path.join(f.release, "install/windows/elevated-wsl-install.ps1");
    const source = await fs.readFile(worker, "utf8");
    const entry = ". (Join-Path $PSScriptRoot 'lib/entry.ps1')";
    expect(source).toContain(entry);
    const failure = error === 'NATIVE_UNAVAILABLE_CODE' ? "return @{ Code = 'NATIVE_UNAVAILABLE'; ExitCode = -1; TimedOut = $false; Stdout = ''; Stderr = '' }" : `throw '${error}'`;
    await fs.writeFile(worker, source.replace(entry, `${entry}\nfunction Invoke-NativeWslCommand { ${failure} }`));
    // Compiler failure must also take priority over an unrelated pending reboot.
    if (error !== "PRIVATE_DIAGNOSTIC") await fs.writeFile(path.join(f.env.CAMPAIGN_BOARD_REG_ROOT, "features.json"), JSON.stringify(["EnablePending"]));
    result(await run(shell, f, script, ["enable-wsl"], {}, true), "UAC_STARTED", 30);
    const record = await awaitCompletion(f);
    const code = error === "PRIVATE_DIAGNOSTIC" ? "WSL_INSTALL_FAILED" : error === "NATIVE_UNAVAILABLE_CODE" ? "NATIVE_UNAVAILABLE" : error;
    expect(record).toMatchObject({ state: "failed", status: "fail", code, exitCode: error === "PRIVATE_DIAGNOSTIC" ? -1 : 20, output: "" });
    expect(record.last).toContain(`code=${code} `);
    expect(JSON.stringify(record)).not.toContain("PRIVATE_DIAGNOSTIC");
    const foreground = await run(shell, f, script, ["wait-enable-wsl"], {}, true);
    result(foreground, code, 20);
    expect(foreground.stdout).toContain(messages[code]);
  });
  it.each([1, 2, 3].flatMap(at => ["throw", "code", "other", "cleanup"].map(mode => ({ at, mode }))))("preserves native failure at entry call $at ($mode)", async ({ at, mode }) => {
    const f = await fixture(), script = await board(f); await registry(f);
    const entry = ". (Join-Path $PSScriptRoot 'lib/network.ps1')";
    const source = await fs.readFile(script, "utf8");
    const failure = mode === "throw" ? "throw 'NATIVE_UNAVAILABLE'" : mode === "other" ? "throw 'OTHER'" : mode === "cleanup" ? "$r.Code = 'NATIVE_CLEANUP_FAILED'; $r.ExitCode = -1" : "$r.Code = 'NATIVE_UNAVAILABLE'; $r.ExitCode = -1";
    await fs.writeFile(script, source.replace(entry, `${entry}
$script:nativeCalls = 0
function Invoke-Native {
    $script:nativeCalls++
    $r = @{ Code = $null; ExitCode = 0; TimedOut = $false; Stdout = 'VERSION_ID="24.04"'; Stderr = '' }
    if ($script:nativeCalls -eq ${at}) { ${failure} }
    return $r
}`));
    const code = mode === "cleanup" ? ["WSL_MISSING", "DISTRO_VERSION", "DISTRO_FAILED"][at - 1] : mode === "other" ? "ENTRY_STATE" : "NATIVE_UNAVAILABLE";
    const needUser = mode === "cleanup" && at === 1;
    const output = await run(shell, f, script, ["distro"], {}, true);
    result(output, code, needUser ? 10 : 20);
    expect(output.stdout).toContain(`status=${needUser ? "need-user" : "fail"} code=${code}`);
  });
  it("stops enable-wsl before writing a request or invoking elevation when the native helper is unavailable", async () => {
    const f = await fixture(), script = await board(f); await registry(f, []); await elevation(f);
    const entry = ". (Join-Path $PSScriptRoot 'lib/network.ps1')";
    const source = await fs.readFile(script, "utf8");
    expect(source).toContain(entry);
    await fs.writeFile(script, source.replace(entry, `${entry}
function Invoke-Native { @{ Code = 'NATIVE_UNAVAILABLE'; ExitCode = -1; TimedOut = $false; Stdout = ''; Stderr = '' } }`));
    const output = await run(shell, f, script, ["enable-wsl"], {}, true);
    result(output, "NATIVE_UNAVAILABLE", 20);
    expect(output.stdout).toContain("status=fail code=NATIVE_UNAVAILABLE");
    for (const filename of ["enable-wsl.request.json", "enable-wsl.current"]) {
      await expect(fs.stat(path.join(f.state, "phases", filename))).rejects.toMatchObject({ code: "ENOENT" });
    }
    // The elevation fixture writes this marker immediately when invoked.
    await expect(fs.stat(path.join(f.env.CAMPAIGN_BOARD_REG_ROOT, "elevated.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("runs the elevated wrapper through encoded text and records bounded output", async () => {
    const f = await fixture(), script = await board(f); await elevation(f, "wrapper");
    result(await run(shell, f, script, ["enable-wsl"]), "UAC_STARTED", 30);
    const record = await awaitCompletion(f);
    expect(record.state).toBe("ok"); expect(record.exitCode).toBe(0);
    expect(Buffer.byteLength(record.output)).toBeLessThanOrEqual(4096);
    expect(record.features).toEqual(["unknown"]);
    const calls = (await fs.readFile(f.env.RECORD, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(calls.some(call => call.args.join(" ") === "--install -d Ubuntu-24.04 --no-launch")).toBe(true);
    result(await run(shell, f, path.join(f.release, "install/windows/elevated-wsl-install.ps1"), ["-Attempt", "invalid"]), "ATTEMPT_MISMATCH", 20);
  });
  it.each([
    ["missing", "WSL_MISSING", 10], ["unregistered", "DISTRO_REPAIR", 10], ["v1", "DISTRO_REPAIR", 10],
    ["partial", "DISTRO_NOT_READY", 10], ["failed", "DISTRO_FAILED", 20], ["wrong", "DISTRO_VERSION", 20], ["timeout", "DISTRO_FIRST_RUN", 10], ["ok", "DISTRO_OK", 0],
  ] as const)("checks distro branch %s", async (mode, code, exit) => {
    const f = await fixture(), script = await board(f);
    if (mode !== "unregistered") await registry(f, [{ DistributionName: "Ubuntu-24.04", Version: mode === "v1" ? 1 : 2, State: mode === "partial" ? 0 : 1 }]);
    const response = await run(shell, f, script, ["distro"], { WSL_EXIT: mode === "missing" ? "1" : "0", DISTRO_VERSION: mode === "wrong" ? "22.04" : "24.04", PROBE_HANG: mode === "timeout" ? "1" : "0", PROBE_EXIT: mode === "failed" ? "7" : "0", CAMPAIGN_BOARD_PROBE_TIMEOUT_MS: mode === "timeout" ? "3000" : "15000" });
    result(response, code, exit);
    if (code === "DISTRO_REPAIR") expect(response.stdout).toContain(` phase=distro-${mode === "v1" ? "version" : "install"}`);
    if (mode === "partial") expect(response.stdout).not.toContain("phase=distro-install");
    if (mode === "timeout") expect(await fs.readFile(f.env.RECORD, "utf8")).toContain("/bin/true");
    if (mode === "ok") {
      const calls = (await fs.readFile(f.env.RECORD, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      expect(calls.map(call => call.args)).toEqual([["--status"], ["-d", "Ubuntu-24.04", "-u", "root", "--exec", "/usr/bin/cat", "/etc/os-release"], ["-d", "Ubuntu-24.04", "-u", "root", "--exec", "/bin/true"]]);
    }
  });
  it.each([["2", "BOOT_CURL_OLD"], ["4", "BOOT_CURL_OLD"], ["63", "BOOT_HASH"]])("classifies curl exit %s", async (exit, code) => {
    const f = await fixture(), script = await bootstrap(f);
    result(await run(shell, f, script, [], { CURL_EXIT: exit }), code, 20);
  });
  it.each(["missing", "requested"])("keeps a %s result polling when CIM fails", async state => {
    const f = await fixture(), script = await board(f); await elevation(f);
    result(await run(shell, f, script, ["enable-wsl"]), "UAC_STARTED", 30);
    if (state === "missing") await fs.rm(path.join(f.state, "phases/enable-wsl.json"));
    await fs.writeFile(path.join(f.env.CAMPAIGN_BOARD_REG_ROOT, "elevated.json"), JSON.stringify({ queryError: true }));
    result(await run(shell, f, script, ["wait-enable-wsl"]), "WSL_INSTALLING", 30);
    result(await run(shell, f, script, ["enable-wsl"]), "WSL_INSTALLING", 30);
  });
  it.each([false, true])("handles pending, cancelled and repeated enable under strict mode (legacy=%s)", async legacy => {
    const f = await fixture(), script = await board(f); await elevation(f, "pending"); await registry(f, []);
    result(await run(shell, f, script, ["enable-wsl"], {}, true), "UAC_STARTED", 30);
    const filename = path.join(f.state, "phases/enable-wsl.request.json");
    const request = JSON.parse(await fs.readFile(filename, "utf8"));
    expect(request.elevatedPid).toBeNull(); expect(request.elevatedCreatedUnix).toBeNull();
    if (legacy) {
      delete request.elevatedPid; delete request.elevatedCreatedUnix;
      await fs.writeFile(filename, JSON.stringify(request));
    }
    result(await run(shell, f, script, ["wait-enable-wsl"], {}, true), "UAC_WAITING", 30);
    const repeated = await run(shell, f, script, ["enable-wsl"], {}, true);
    result(repeated, "UAC_WAITING", 30); expect(repeated.stdout).toContain(request.attempt);
    await completion(f, "cancelled");
    result(await run(shell, f, script, ["wait-enable-wsl"], {}, true), "UAC_CANCELLED", 10);
    await elevation(f, "cancel");
    result(await run(shell, f, script, ["enable-wsl"], {}, true), "UAC_CANCELLED", 10);
    result(await run(shell, f, script, ["wait-enable-wsl"], {}, true), "UAC_CANCELLED", 10);
  });
  it("publishes under the entry lock after access denied replacing an elevated record", async () => {
    const f = await fixture(), script = await board(f); await elevation(f, "pending");
    result(await run(shell, f, script, ["enable-wsl"]), "UAC_STARTED", 30);
    const native = path.join(f.release, "install/windows/lib/native.ps1");
    const source = await fs.readFile(native, "utf8");
    const replace = "[IO.File]::Replace($temp, $target, [NullString]::Value)";
    expect(source).toContain(replace);
    await fs.writeFile(native, source.replace(replace, "throw (New-Object UnauthorizedAccessException 'owner')"));
    const harness = path.join(f.dir, "publish.ps1");
    await fs.writeFile(harness, `$ErrorActionPreference = 'Stop'
. (Join-Path $env:LIBRARY_DIR 'native.ps1')
. (Join-Path $env:LIBRARY_DIR 'entry.ps1')
$phases = Join-Path (Get-EntryRoot) 'phases'
$lock = Open-EntryLock $phases
try {
    $request = Read-EntryJson (Join-Path $phases 'enable-wsl.request.json')
    Write-EntryRecord $phases $request 'cancelled' 10
} finally { $lock.Dispose() }
exit 0
`);
    const output = await run(shell, f, harness, [], { LIBRARY_DIR: path.dirname(native) }, true);
    expect(output.stderr).toBe(""); expect(output.code).toBe(0);
    result(await run(shell, f, script, ["wait-enable-wsl"]), "UAC_CANCELLED", 10);
    expect((await fs.readdir(path.join(f.state, "phases"))).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });
  it.skipIf(process.platform !== "win32")("recognizes the real Windows runner administrator identity without test hooks", async () => {
    const f = await fixture(), harness = path.join(f.dir, "admin.ps1");
    await fs.writeFile(harness, ". $env:ENTRY_LIBRARY; if (!(Test-EntryAdministrator)) { throw 'Runner administrator identity was not recognized' }; exit 0");
    const output = await run(shell, f, harness, [], { CAMPAIGN_BOARD_TEST: undefined, ENTRY_LIBRARY: path.join(root, "lib/entry.ps1") }, true);
    expect(output.stderr).toBe(""); expect(output.code).toBe(0);
  });
  it.skipIf(process.platform !== "win32")("checks real System32 PowerShell CIM identity without test hooks", async () => {
    const f = await fixture(), harness = path.join(f.dir, "identity.ps1");
    await fs.writeFile(harness, `$ErrorActionPreference = 'Stop'
. $env:ENTRY_LIBRARY
$before = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$process = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe') -ArgumentList @('-NoProfile', '-Command', 'Start-Sleep 60') -PassThru
try {
    $cim = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $process.Id) -ErrorAction Stop
    $created = ([DateTimeOffset]$cim.CreationDate).ToUnixTimeSeconds()
    $request = @{ elevatedPid = $process.Id; startedAtUnix = $before; elevatedCreatedUnix = $created }
    if ((Get-EntryElevatedCreatedUnix $process.Id) -ne $created) { throw 'Launch identity capture mismatch' }
    if ((Test-EntryElevatedProcess $request) -ne $true) { throw 'Real process not recognized' }
    $request.elevatedCreatedUnix = $created - 60
    if ((Test-EntryElevatedProcess $request) -ne $false) { throw 'Later PID reuse accepted' }
    $request.elevatedCreatedUnix = $created + 60
    if ((Test-EntryElevatedProcess $request) -ne $false) { throw 'Earlier process accepted' }
    $request.elevatedCreatedUnix = $created
    $process.Kill(); $process.WaitForExit()
    if ((Test-EntryElevatedProcess $request) -ne $false) { throw 'Dead process accepted' }
} finally { if (!$process.HasExited) { $process.Kill(); $process.WaitForExit() }; $process.Dispose() }
exit 0
`);
    const output = await run(shell, f, harness, [], { CAMPAIGN_BOARD_TEST: undefined, ENTRY_LIBRARY: path.join(root, "lib/entry.ps1") }, true);
    expect(output.stderr).toBe(""); expect(output.code).toBe(0);
  });
  for (const tool of ["powershell", "bash"]) it.skipIf(process.platform !== "win32")(`runs the exact documented ${tool} tool strings through the outer shell`, async context => {
    let outer = shell;
    if (tool === "bash") {
      const candidates = [path.join(process.env.ProgramFiles || "C:/Program Files", "Git/bin/bash.exe"), path.join(process.env.LOCALAPPDATA || "", "Programs/Git/bin/bash.exe"), "bash.exe"];
      const gitBash = candidates.find(candidate => {
        const probe = spawnSync(candidate, ["-c", "uname -s"], { encoding: "utf8", timeout: 15000 });
        return probe.status === 0 && /MINGW|MSYS/.test(probe.stdout);
      });
      if (!gitBash) return context.skip("Git Bash is unavailable on this Windows runner (MINGW/MSYS probe failed)");
      outer = gitBash;
    }
    const source = (await fs.readFile("install/PROTOCOL.md", "utf8")).split("## Windows entry")[1];
    const lines = source.match(new RegExp("```" + tool + "\\n([^]*?)```"))![1].trim().split("\n");
    expect(lines).toHaveLength(3);
    const f = await fixture(); await board(f); await elevation(f);
    await fs.copyFile(path.join(root, "bootstrap.ps1"), path.join(f.state, "bootstrap.ps1"));
    // LOCALAPPDATA points at the same isolated root used by the guarded hook.
    // Execute the documentation text itself, without rebuilding its command body.
    const invoke = async (line: string) => {
      const args = tool === "bash" ? ["-c", line] : ["-NoProfile", "-NonInteractive", "-Command", line + "; exit $LASTEXITCODE"];
      try {
        return { ...await exec(outer, args, { cwd: f.dir, env: { ...f.env, LOCALAPPDATA: f.local }, timeout: 120000 }), code: 0 };
      } catch (error) {
        const value = error as { code: number; stdout: string; stderr: string };
        if (typeof value.code !== "number") throw error;
        return value;
      }
    };
    const resolved = await invoke(lines[0]);
    expect(resolved).toMatchObject({ code: 0, stderr: '' });
    expect(resolved.stdout.trim()).toBe(f.state);
    expect(resolved.stdout).not.toContain('@@board');
    result(await invoke(lines[1]), "BOOT_UNCONFIGURED", 20);
    await registry(f); result(await invoke(lines[2]), "WSL_PRESENT", 0);
    await registry(f, []); await fs.writeFile(path.join(f.env.CAMPAIGN_BOARD_REG_ROOT, "admin.json"), "false");
    result(await invoke(lines[2]), "ADMIN_REQUIRED", 10);
    await fs.writeFile(path.join(f.env.CAMPAIGN_BOARD_REG_ROOT, "admin.json"), "true");
    result(await invoke(lines[2]), "UAC_STARTED", 30);
    // A valid release path with an invalid hash reaches board's exit-20 path.
    await fs.writeFile(path.join(f.state, "current.json"), JSON.stringify({ commit, zipSha256: "invalid" }));
    result(await invoke(lines[2]), "ENTRY_STATE", 20);
    await fs.rm(path.join(f.state, "current.json"));
    const missing = await invoke(lines[2]); expect(missing.code).not.toBe(0); expect(missing.stdout).not.toContain("@@board");
    await fs.writeFile(path.join(f.state, "current.json"), JSON.stringify({ commit: "c".repeat(40), zipSha256: "b".repeat(64) }));
    const missingRelease = await invoke(lines[2]); expect(missingRelease.code).not.toBe(0); expect(missingRelease.stdout).not.toContain("@@board");
  });
  it("requires the manifest hash in current state and directs old bootstrap users to rerun", async () => {
    const f = await fixture(), script = await board(f);
    await fs.writeFile(path.join(f.state, "current.json"), JSON.stringify({ commit, zipSha256: "b".repeat(64) }));
    result(await run(shell, f, script, ["status"]), "BOOT_RERUN", 10);
    await fs.writeFile(path.join(f.state, "current.json"), JSON.stringify({ commit, zipSha256: "b".repeat(64), manifestSha256: "bad" }));
    result(await run(shell, f, script, ["status"]), "ENTRY_STATE", 20);
  });
  it.skipIf(process.platform !== "win32")("ignores registry, clock and native overrides outside test mode", async () => {
    const f = await fixture(); await registry(f); await elevation(f, "cancel");
    const harness = path.join(f.dir, "hooks.ps1");
    await fs.writeFile(harness, `$ErrorActionPreference = 'Stop'
. $env:ENTRY_LIBRARY
function Invoke-Native { param($File, $Arguments, $TimeoutMs, $Environment) @{ File = $File; Arguments = $Arguments } }
function Test-Path { param($LiteralPath) $false }
$value = @{ systemDirectory = [Environment]::SystemDirectory; native = (Invoke-NativeWslCommand @('--status')); distributions = @(Get-EntryDistributions); restart = (Test-EntryRestart $null); now = Get-EntryNowUnix }
$value | ConvertTo-Json -Depth 20 -Compress
`);
    // Node on Windows keeps only one of the case-variant keys SYSTEMROOT/SystemRoot, so the inherited
    // SYSTEMROOT wins over a fixture value; expect the real system root. The fake wsl.exe hooks stay set
    // with CAMPAIGN_BOARD_TEST=0 and must be ignored.
    const systemRoot = process.env.SystemRoot || f.dir;
    const before = Date.now();
    const output = await run(shell, f, harness, [], { CAMPAIGN_BOARD_TEST: "0", ENTRY_LIBRARY: path.join(root, "lib/entry.ps1"), SystemRoot: systemRoot, CAMPAIGN_BOARD_NOW_OFFSET_S: "10000000" });
    expect(output.code).toBe(0); const value = JSON.parse(output.stdout);
    expect(value.native.File.replaceAll("\\", "/")).toBe(`${value.systemDirectory.replaceAll("\\", "/")}/wsl.exe`);
    expect(value.native.Arguments).toEqual(["--status"]); expect(value.distributions).toEqual([]); expect(value.restart).toBe(false);
    expect(Math.abs(value.now * 1000 - before)).toBeLessThan(30000);
  });
  it("ignores dispatcher overrides unless test mode is enabled", async () => {
    const f = await fixture(), script = await board(f); await registry(f); await elevation(f, "cancel");
    result(await run(shell, f, script, ["distro"], { CAMPAIGN_BOARD_TEST: "0", LOCALAPPDATA: "relative" }), "ENTRY_STATE", 20);
    await expect(fs.stat(f.env.RECORD)).rejects.toThrow();
  });
});

describe("Windows entry static contracts", () => {
  it("guards every test override read, including encoded elevation text", async () => {
    for (const file of [...files, "lib/entry.ps1"]) {
      const source = await fs.readFile(path.join(root, file), "utf8");
      // Match complete guards, using their closing indentation for multiline
      // bodies. Include the executable text inside the elevation here-string.
      const unguarded = source
        .replace(/if \(\$env:CAMPAIGN_BOARD_TEST -eq '1'[^\n]*?\) \{[^{}\n]*\}/g, "")
        .replace(/^([\t ]*)if \(\$env:CAMPAIGN_BOARD_TEST -eq '1'[^\n]*\) \{\r?\n[^]*?^\1\}/gm, "");
      expect(unguarded, file).not.toMatch(/\$env:CAMPAIGN_BOARD_(?!TEST\b)[A-Z_]+/);
    }
  });
  it("reads both enabled and deny-only administrator claims", async () => {
    const source = await fs.readFile(path.join(root, "lib/entry.ps1"), "utf8");
    expect(source).toContain("$identity.Claims");
    expect(source).toContain("[Security.Claims.ClaimTypes]::GroupSid");
    expect(source).toContain("[Security.Claims.ClaimTypes]::DenyOnlySid");
    expect(source).not.toContain("$identity.Groups");
  });
  it("uses bounded publication/move retries, locked reads and a one-hour installation budget", async () => {
    const entry = await fs.readFile(path.join(root, "lib/entry.ps1"), "utf8");
    const bootstrap = await fs.readFile(path.join(root, "bootstrap.ps1"), "utf8");
    const board = await fs.readFile(path.join(root, "board.ps1"), "utf8");
    const elevated = await fs.readFile(path.join(root, "elevated-wsl-install.ps1"), "utf8");
    expect(elevated).toContain("-TimeoutMs 3600000");
    const native = await fs.readFile(path.join(root, "lib/native.ps1"), "utf8");
    for (const source of [entry, native, bootstrap]) expect(source).toContain("catch [IO.IOException]");
    expect(bootstrap).toContain("Start-Sleep -Milliseconds 500");
    expect(native).toContain("$retry -lt 20");
    expect(native).toContain("Start-Sleep -Milliseconds $sleep");
    expect(entry).toContain("-AllowAclFallback");
    expect(bootstrap).toContain("catch [UnauthorizedAccessException]");
    expect(entry).toContain("catch [UnauthorizedAccessException]");
    expect(bootstrap).not.toMatch(/-Recurse|Directory\]::Delete|\.Delete\(\$true\)|\brd\b|\brmdir\b|Remove-Item/i);
    expect(board).toMatch(/do \{\s*\$lock = Open-EntryLock \$phases\s*try \{[^]*?Read-EntryJson \$recordPath[^]*?finally \{ \$lock.Dispose\(\) \}/);
    // Liveness and the result must describe the same locked snapshot. Otherwise
    // completion between the read and process inspection can look like a crash.
    expect(board).toMatch(/do \{\s*\$lock = Open-EntryLock \$phases\s*try \{[^]*?Test-EntryElevatedProcess \$request[^]*?finally \{ \$lock.Dispose\(\) \}/);
    expect(entry).toContain("S-1-5-32-544");
    expect(entry).toContain('ProcessId = $elevatedPid');
    expect(entry).not.toContain("$process.CommandLine");
    expect(bootstrap).toContain("[StringComparer]::Ordinal");
  });
  it("documents exact shell wrappers, call budgets and the real Windows validation gap", async () => {
    const source = await fs.readFile("install/PROTOCOL.md", "utf8");
    expect(source.match(/; exit \$LASTEXITCODE/g)?.length).toBeGreaterThanOrEqual(4);
    for (const text of ["10-minute", "9.5-minute", "3 x 120", "checked only on a real Windows 11 with a tester"]) expect(source).toContain(text);
    const windows = source.split("## Windows entry")[1];
    const powershell = windows.match(/```powershell\n([^]*?)```/)![1].trim().split("\n");
    expect(powershell).toHaveLength(3);
    for (const line of powershell) expect(line).toContain("-Command { $ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop';");
    expect(powershell[0]).toContain("Join-Path $env:LOCALAPPDATA 'CampaignBoard'");
    expect(powershell[0]).toContain('[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false');
    expect(powershell[0]).not.toContain('$LASTEXITCODE');
    for (const line of powershell.slice(1)) {
      expect(line).not.toContain('"');
      expect(line).toContain("-Command { $ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop';");
      expect(line).toMatch(/; exit \$LASTEXITCODE \}$/);
    }
    expect(windows).toContain("without exactly one `@@board` line is a failure");
    expect(windows).toContain("standard account with UAC on, and admin with UAC on");
    expect(windows).toContain("Accepted risk");
  });
  it("ships all foreground/wrapper files, keeps bootstrap self contained and has exactly three release substitutions", async () => {
    const source = await fs.readFile(path.join(root, "bootstrap.ps1"), "utf8");
    expect(source.split("\n").length).toBeLessThan(250);
    expect(source.match(/__BOARD_[A-Z0-9_]+__/g)?.sort()).toEqual(["__BOARD_COMMIT__", "__BOARD_ZIP_SHA256__", "__BOARD_ZIP_URL__"]);
    expect(source.match(/^\$Board(?:ZipUrl|ZipSha256|Commit) = '__BOARD_[A-Z0-9_]+__'$/gm)).toHaveLength(3);
    expect(source).not.toMatch(/native\.ps1|ExtractToDirectory/);
    for (const file of [...files, "lib/entry.ps1"]) {
      const text = await fs.readFile(path.join(root, file), "utf8"); expect(text).not.toMatch(/[^\x00-\x7f]/);
    }
  });
  it("uses fixed encoded elevation, atomic phase writes and bounded waits", async () => {
    const source = await fs.readFile(path.join(root, "board.ps1"), "utf8");
    expect(source).toContain("[Diagnostics.Process]::Start($psi)");
    for (const token of ["$psi.Verb = 'runas'", "$psi.UseShellExecute = $true", "$psi.WindowStyle = 'Hidden'", "InnerException", "NativeErrorCode -eq 1223", "(New-Object ComponentModel.Win32Exception 1223).Message", "elevatedPid", "startedAtUnix"]) expect(source).toContain(token);
    for (const token of ["RandomNumberGenerator", "Write-AtomicUtf8", "-Depth 20", "-EncodedCommand", "Unicode.GetBytes", "540000", "900", "5000", "120000", "DISTRO_REPAIR"]) expect(source).toContain(token);
    expect(source).toContain("if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_ELEVATE)");
    expect(source).not.toMatch(/^function (?:Invoke-Native|Invoke-Wsl|Write-AtomicUtf8|Get-BoardMessage)\b/m);
  });
  it("has Hebrew catalog text for every result code and packages the entry files", async () => {
    const sources = (await Promise.all(files.map(file => fs.readFile(path.join(root, file), "utf8")))).join("\n");
    const printed = [...sources.matchAll(/\b(?:BOOT_|STATUS_)[A-Z_]+\b|(?<=Complete-Board '(?:ok|skip|fail|need-user|running)' ')[A-Z_]+/g)].map(match => match[0]);
    for (const code of new Set([...codes, ...printed])) expect((messages as Record<string, string>)[code], code).toMatch(/[\u0590-\u05ff]/);
    const packager = await fs.readFile("scripts/package-client.mjs", "utf8");
    for (const file of [...files, "lib/native.ps1", "lib/entry.ps1"]) expect(packager).toContain(`"install/windows/${file}"`);
  });
});
