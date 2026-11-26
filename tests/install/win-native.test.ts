import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { powershells } from "./shells";
import messages from "../../install/messages-he.json";

const exec = promisify(execFile);
const library = path.resolve("install/windows/lib/native.ps1");
const temporary: string[] = [];
const hebrew = "\u05e9\u05dc\u05d5\u05dd";
const fake = `const fs = require('node:fs');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE;
if (args.includes('grandchild')) {
  fs.writeFileSync(process.env.GRANDCHILD_PID, String(process.pid));
  setInterval(() => {}, 1000);
} else if (mode === 'tree' || mode === 'pipe-holder') {
  spawn(process.execPath, [__filename, 'grandchild'], { stdio: 'inherit' });
  fs.writeFileSync(process.env.CHILD_PID, String(process.pid));
  if (mode === 'pipe-holder') process.exit(0);
  setInterval(() => {}, 1000);
} else if (mode === 'unread-input') {
  process.exit(7);
} else if (mode === 'blocked-input') {
  setInterval(() => {}, 1000);
} else {
  const chunks = [];
  process.stdin.on('data', chunk => chunks.push(chunk));
  process.stdin.on('end', () => {
    fs.appendFileSync(process.env.RECORD, JSON.stringify({args, bytes: Buffer.concat(chunks).toString('base64'), utf8: process.env.WSL_UTF8, wslenv: process.env.WSLENV, cwd: process.cwd()}) + '\\n');
    if (args.includes('/usr/bin/getent')) process.stdout.write(process.env.PASSWD || 'dana:x:1000:1000::/home/dana:/bin/bash\\n');
    else if (mode === 'flood') { process.stdout.write('x'.repeat(2 * 1024 * 1024)); process.stderr.write('y'.repeat(2 * 1024 * 1024)); }
    else if (mode === 'utf8-flood') { process.stdout.write(Buffer.from(process.env.PAYLOAD, 'base64').toString().repeat(65536)); process.stderr.write(Buffer.alloc(65536, 255)); }
    else { process.stdout.write(Buffer.from(process.env.PAYLOAD, 'base64')); process.stderr.write(Buffer.from(process.env.PAYLOAD, 'base64')); }
    process.exitCode = Number(process.env.FAKE_EXIT || 0);
  });
}
`;
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "board-native-"));
  temporary.push(dir);
  await fs.writeFile(path.join(dir, "fake.cjs"), fake);
  return { dir, env: { ...process.env, CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_WSL_EXE: process.execPath,
    CAMPAIGN_BOARD_WSL_PREFIX: "fake.cjs", NATIVE_LIBRARY: library, NODE_EXE: process.execPath,
    RESULT: path.join(dir, "result.json"), RECORD: path.join(dir, "record.jsonl"),
    CHILD_PID: path.join(dir, "child.pid"), GRANDCHILD_PID: path.join(dir, "grandchild.pid"),
    PAYLOAD: Buffer.from(hebrew).toString("base64"), FIXTURE_DIR: dir, WSLENV: "INHERITED/p" } };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function run(shell: string, f: Fixture, body: string, extra = {}, detached = false) {
  const script = path.join(f.dir, "harness.ps1");
  await fs.writeFile(script, `$ErrorActionPreference = 'Stop'\nSet-StrictMode -Version 2\n${detached ? '' : '[Console]::InputEncoding = [Text.Encoding]::UTF8'}\n. $env:NATIVE_LIBRARY\n$value = & {\n${body}\n}\n[IO.File]::WriteAllText($env:RESULT, (ConvertTo-Json -InputObject $value -Depth 20 -Compress), (New-Object Text.UTF8Encoding $false))\n`);
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script];
  const options = { cwd: f.dir, env: { ...f.env, ...extra } };
  if (detached) {
    // libuv uses DETACHED_PROCESS on Windows, so the harness has no console.
    const child = spawn(shell, args, { ...options, detached: true, stdio: "ignore" });
    const timer = setTimeout(() => child.kill(), 25000);
    try {
      const status = await new Promise<number | null>((resolve, reject) => {
        child.on("error", reject); child.on("exit", resolve);
      });
      expect(status).toBe(0);
    } finally { clearTimeout(timer); }
  } else {
    const result = await exec(shell, args, { ...options, timeout: 25000, maxBuffer: 8 * 1024 * 1024 });
    expect(result.stderr).toBe(""); expect(result.stdout).toBe("");
  }
  return JSON.parse(await fs.readFile(f.env.RESULT, "utf8"));
}
async function records(f: Fixture) {
  return (await fs.readFile(f.env.RECORD, "utf8")).trim().split("\n").map(line => JSON.parse(line));
}
afterEach(async () => {
  await Promise.all(temporary.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe.skipIf(powershells.length === 0)("native helpers (requires PowerShell)", () => {
  for (const shell of powershells.length ? powershells : ["powershell"]) {
    describe(shell, { timeout: 30000 }, () => {
      it("dot-sources without output, state changes or loading native types", async () => {
        const f = await fixture();
        expect(await run(shell, f, "@{ JobLoaded = ($null -ne ('BoardInstallNativeV2' -as [type])); Cache = ($null -ne (Get-Variable BoardMessages -Scope Script -ErrorAction SilentlyContinue)) }")).toEqual({ JobLoaded: false, Cache: false });
      });
      it("uses exact WSL argv, resolves the home as root, and transfers raw UTF-8", async () => {
        const f = await fixture();
        const result = await run(shell, f, "Invoke-Wsl -User dana -Arguments @('/usr/bin/cat') -Stdin ([Convert]::FromBase64String($env:PAYLOAD))");
        expect(result).toMatchObject({ ExitCode: 0, Stdout: hebrew, Stderr: hebrew, TimedOut: false });
        const calls = await records(f);
        expect(calls.map(call => call.args)).toEqual([
          ["-d", "Ubuntu-24.04", "-u", "root", "--exec", "/usr/bin/getent", "passwd", "dana"],
          ["-d", "Ubuntu-24.04", "-u", "dana", "--cd", "/home/dana", "--exec", "/usr/bin/cat"],
        ]);
        expect(calls[0].bytes).toBe(""); expect(calls[1].bytes).toBe(f.env.PAYLOAD);
        expect(calls.every(call => call.utf8 === "1" && call.wslenv === "")).toBe(true);
      });
      it.skipIf(process.platform !== "win32")("transfers bytes from a worker without a console", async () => {
        const f = await fixture();
        const result = await run(shell, f, "Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs') -Stdin ([Convert]::FromBase64String($env:PAYLOAD)); Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs')", {}, true);
        expect(result).toEqual([
          expect.objectContaining({ ExitCode: 0, Stdout: hebrew, Stderr: hebrew }),
          expect.objectContaining({ ExitCode: 0 }),
        ]);
        expect((await records(f)).map(call => call.bytes)).toEqual([f.env.PAYLOAD, ""]);
      });
      it.skipIf(process.platform !== "win32")("ignores Job failure hooks outside test mode", async () => {
        const f = await fixture();
        expect(await run(shell, f, "Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs') -Stdin ([Convert]::FromBase64String($env:PAYLOAD))", { CAMPAIGN_BOARD_TEST: "0", CAMPAIGN_BOARD_NATIVE_NO_JOB: "1" })).toMatchObject({ ExitCode: 0 });
        expect((await records(f))[0].bytes).toBe(f.env.PAYLOAD);
      });
      it.skipIf(process.platform !== "win32")("releases pipe and process handles after repeated calls", async () => {
        const f = await fixture();
        const result = await run(shell, f, "$first = Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs'); $self = [Diagnostics.Process]::GetCurrentProcess(); $before = $self.HandleCount; for ($i = 0; $i -lt 20; $i++) { $last = Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs') }; $self.Refresh(); @{ Growth = ($self.HandleCount - $before); Last = $last.ExitCode }; $self.Dispose()");
        expect(result.Last).toBe(0);
        expect(result.Growth).toBeLessThan(20);
      });
      it("sends answers to the fixed receiver with an explicit home", async () => {
        const f = await fixture();
        await run(shell, f, "Send-WslInput -User dana -Home /home/dana -Kind answers -Bytes ([Convert]::FromBase64String($env:PAYLOAD))");
        expect((await records(f))[0]).toMatchObject({ args: ["-d", "Ubuntu-24.04", "-u", "dana", "--cd", "/home/dana", "--exec", "/usr/bin/bash", "/home/dana/campaign-board/install/wsl/receive.sh", "answers"], bytes: f.env.PAYLOAD });
      });
      it.each(["has space", "\u05d3\u05e0\u05d4", "x;y", "x\ny", "x\n", "", 'a"b', "a\\b", "$(echo)"])("refuses non-token %j before starting any child", async token => {
        const f = await fixture();
        const result = await run(shell, f, "try { Invoke-Wsl -User dana -Arguments @('/usr/bin/echo', $env:BAD_TOKEN); 'started' } catch { 'refused' }", { BAD_TOKEN: token });
        expect(result).toBe("refused");
        await expect(fs.stat(f.env.RECORD)).rejects.toMatchObject({ code: "ENOENT" });
      });
      it.each(["Dana", "-root", "x y", "a".repeat(33), "dana\n"])("refuses invalid user %j", async user => {
        const f = await fixture();
        expect(await run(shell, f, "try { Invoke-Wsl -User $env:BAD_USER -Arguments @('/usr/bin/true'); 'started' } catch { 'refused' }", { BAD_USER: user })).toBe("refused");
        await expect(fs.stat(f.env.RECORD)).rejects.toMatchObject({ code: "ENOENT" });
      });
      it("validates direct native arguments before starting anything", async () => {
        const f = await fixture();
        expect(await run(shell, f, "try { Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs', 'has space'); 'started' } catch { 'refused' }")).toBe("refused");
        await expect(fs.stat(f.env.RECORD)).rejects.toMatchObject({ code: "ENOENT" });
      });
      it.each(["other", "ANSWERS"])("refuses receiver kind %j before starting anything", async kind => {
        const f = await fixture();
        expect(await run(shell, f, "try { Send-WslInput -User dana -Home /home/dana -Kind $env:BAD_KIND -Bytes ([byte[]]@()); 'started' } catch { 'refused' }", { BAD_KIND: kind })).toBe("refused");
        await expect(fs.stat(f.env.RECORD)).rejects.toMatchObject({ code: "ENOENT" });
      });
      it.each(["/home/dana", "/home/has space", "/home/\u05d3\u05e0\u05d4", "/home/../dana", "relative", "/home/dana\n"])("validates account home %j", async home => {
        const f = await fixture();
        const result = await run(shell, f, "Resolve-WslHome -User dana", { PASSWD: `dana:x:1000:1000::${home}:/bin/bash\n` });
        expect(result).toMatchObject(home === "/home/dana" ? { Success: true, Home: home } : { Success: false, Code: "HOME_INVALID" });
      });
      it("rejects a failed getent even with plausible output", async () => {
        const f = await fixture();
        expect(await run(shell, f, "Resolve-WslHome -User dana", { FAKE_EXIT: "2" })).toMatchObject({ Success: false, Code: "HOME_INVALID" });
      });
      it("quotes Windows backslashes, embedded quotes, empty arguments and trailing slashes", async () => {
        const f = await fixture();
        const values = ["", "token", "has space", "C:\\some path\\", 'a\\"b', 'a"b', "\\\\", "trailing\\"];
        const expected = ['""', '"token"', '"has space"', '"C:\\some path\\\\"', '"a\\\\\\"b"', '"a\\"b"', '"\\\\\\\\"', '"trailing\\\\"'];
        expect(await run(shell, f, "$items = ConvertFrom-Json $env:QUOTE_VALUES; @($items | ForEach-Object { ConvertTo-WindowsArgument $_ })", { QUOTE_VALUES: JSON.stringify(values) })).toEqual(expected);
      });
      it("supports Unicode working directories and reports nonzero exits", async () => {
        const f = await fixture();
        const work = path.join(f.dir, `space '\u05d3\u05e0\u05d4`);
        await fs.mkdir(work); await fs.writeFile(path.join(work, "fake.cjs"), fake);
        const result = await run(shell, f, "Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs') -WorkingDirectory $env:WORK -Environment @{ FAKE_EXIT = '7' }", { WORK: work });
        expect(result).toMatchObject({ ExitCode: 7, TimedOut: false });
        expect((await records(f))[0].cwd).toBe(work);
      });
      it("drains both streams while limiting stored bytes", async () => {
        const f = await fixture();
        const result = await run(shell, f, "Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs')", { FAKE_MODE: "flood" });
        expect(result).toMatchObject({ ExitCode: 0, TimedOut: false });
        expect(Buffer.byteLength(result.Stdout)).toBe(65536); expect(Buffer.byteLength(result.Stderr)).toBe(65536);
      });
      it("caps multibyte and invalid UTF-8 output without cutting characters", async () => {
        const f = await fixture();
        const result = await run(shell, f, "Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs')", { FAKE_MODE: "utf8-flood" });
        expect(result).toMatchObject({ ExitCode: 0, TimedOut: false });
        expect(result.Stdout).toBe(hebrew.repeat(8192));
        expect(Buffer.byteLength(result.Stderr)).toBeLessThanOrEqual(65536);
      });
      it("preserves the exit code when 4 MiB of stdin goes unread", async () => {
        const f = await fixture();
        expect(await run(shell, f, "Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs') -Stdin (New-Object byte[] 4194304)", { FAKE_MODE: "unread-input" })).toMatchObject({ ExitCode: 7, TimedOut: false });
      });
      it("accepts an empty passwd shell field", async () => {
        const f = await fixture();
        expect(await run(shell, f, "Resolve-WslHome -User dana", { PASSWD: "dana:x:1000:1000::/home/dana:\n" })).toMatchObject({ Success: true, Home: "/home/dana" });
      });
      it.each(process.platform === "win32" ? ["relative.txt", "C:", "C:relative.txt", "\\rooted.txt"] : ["relative.txt"])("rejects non-absolute atomic path %s before writing", async target => {
        const f = await fixture();
        expect(await run(shell, f, "try { Write-AtomicUtf8 -Path $env:ATOMIC_PATH -Text x; 'bad' } catch { 'refused' }", { ATOMIC_PATH: target })).toBe("refused");
        await expect(fs.stat(path.join(f.dir, "relative.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      });
      it.skipIf(process.platform !== "win32").each(["", " -Stdin ([byte[]]@(1,2,3))"])("refuses launches when native compilation is unavailable (%s)", async stdin => {
        const f = await fixture();
        expect(await run(shell, f, `function Initialize-NativeJob { throw 'unavailable' }; Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs')${stdin}`)).toMatchObject({ ExitCode: -1, Code: "NATIVE_UNAVAILABLE", TimedOut: false });
        await expect(fs.stat(f.env.RECORD)).rejects.toMatchObject({ code: "ENOENT" });
      });
      it.skipIf(process.platform !== "win32").each(["", " -Stdin ([byte[]]@())", " -Stdin ([byte[]]@(1,2,3))", " -Cleanup"])("starts nothing without a Job (%s)", async options => {
        const f = await fixture();
        expect(await run(shell, f, `Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs')${options}`, { CAMPAIGN_BOARD_NATIVE_NO_JOB: "1" })).toMatchObject({ ExitCode: -1, Code: "NATIVE_UNAVAILABLE", TimedOut: false });
        await expect(fs.stat(f.env.RECORD)).rejects.toMatchObject({ code: "ENOENT" });
      });
      it.skipIf(process.platform !== "win32")("retries Job creation after a call fails", async () => {
        const f = await fixture();
        const result = await run(shell, f, "$env:CAMPAIGN_BOARD_NATIVE_NO_JOB = '1'; Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs'); $env:CAMPAIGN_BOARD_NATIVE_NO_JOB = '0'; Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs')");
        expect(result).toEqual([expect.objectContaining({ Code: "NATIVE_UNAVAILABLE", ExitCode: -1 }), expect.objectContaining({ Code: null, ExitCode: 0 })]);
        expect(await records(f)).toHaveLength(1);
      });
      it.skipIf(process.platform !== "win32")("caches native type compilation failures", async () => {
        const f = await fixture();
        const result = await run(shell, f, "$script:attempts = 0; function Initialize-NativeJob { $script:attempts++; throw 'unavailable' }; $first = Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs'); $second = Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs'); @{ Attempts = $script:attempts; Codes = @($first.Code, $second.Code) }");
        expect(result).toEqual({ Attempts: 1, Codes: ["NATIVE_UNAVAILABLE", "NATIVE_UNAVAILABLE"] });
        await expect(fs.stat(f.env.RECORD)).rejects.toMatchObject({ code: "ENOENT" });
      });
      it.skipIf(process.platform !== "win32")("refuses an already loaded helper without Launch", async () => {
        const f = await fixture();
        expect(await run(shell, f, "Add-Type -TypeDefinition 'public class BoardInstallNativeV2 {}'; Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs')")).toMatchObject({ ExitCode: -1, Code: "NATIVE_UNAVAILABLE" });
        await expect(fs.stat(f.env.RECORD)).rejects.toMatchObject({ code: "ENOENT" });
      });
      it.skipIf(process.platform !== "win32")("does not inherit unrelated inheritable handles", async () => {
        const f = await fixture();
        const result = await run(shell, f, `
Initialize-NativeJob
$job = New-Object BoardInstallNativeV2
$path = Join-Path $env:FIXTURE_DIR 'unrelated.txt'
$held = [IO.File]::Open($path, [IO.FileMode]::Create, [IO.FileAccess]::ReadWrite, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Inheritable))
$child = $null; $probe = $null
try {
    $child = $job.Launch($env:NODE_EXE, ((ConvertTo-WindowsArgument $env:NODE_EXE) + ' "fake.cjs"'), $env:FIXTURE_DIR, @{ FAKE_MODE = 'blocked-input' }, 0)
    $held.Dispose()
    $probe = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    @{ Running = !$child.HasExited; Exclusive = $probe.CanWrite }
} finally {
    $job.Dispose()
    if ($null -ne $child) { [void]$child.WaitForExit(1000); $child.Dispose() }
    if ($null -ne $probe) { $probe.Dispose() }
    $held.Dispose()
}`);
        expect(result).toEqual({ Running: true, Exclusive: true });
      });
      it("times out even when the child never reads a large stdin payload", async () => {
        const f = await fixture();
        const start = Date.now();
        expect(await run(shell, f, "Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs') -Stdin (New-Object byte[] 4194304) -TimeoutMs 1000", { FAKE_MODE: "blocked-input" })).toMatchObject({ TimedOut: true });
        expect(Date.now() - start).toBeLessThan(12000);
      });
      it("kills a sleeping process and its grandchild on timeout", async () => {
        const f = await fixture();
        const pids: number[] = [];
        try {
          const result = await run(shell, f, "Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs') -TimeoutMs 3000", { FAKE_MODE: "tree", CAMPAIGN_BOARD_NATIVE_ASSIGN_DELAY: "250" });
          expect(result.TimedOut).toBe(true);
          for (const file of [f.env.CHILD_PID, f.env.GRANDCHILD_PID]) pids.push(Number(await fs.readFile(file, "utf8")));
          await expect.poll(() => pids.every(pid => { try { process.kill(pid, 0); return false; } catch { return true; } }), { timeout: 5000 }).toBe(true);
        } finally { for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch {} } }
      }, 30000);
      it.skipIf(process.platform === "win32")("uses managed processes off Windows without the native helper", async () => {
        const f = await fixture();
        expect(await run(shell, f, "function Initialize-NativeJob { throw 'unavailable' }; Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs')")).toMatchObject({ ExitCode: 0, TimedOut: false });
      });
      it("kills inherited pipe holders after their parent exits", async () => {
        const f = await fixture();
        let grandchild = 0;
        try {
          const result = await run(shell, f, "Invoke-Native -File $env:NODE_EXE -Arguments @('fake.cjs') -TimeoutMs 3000", { FAKE_MODE: "pipe-holder" });
          grandchild = Number(await fs.readFile(f.env.GRANDCHILD_PID, "utf8"));
          expect(result.TimedOut).toBe(true);
          expect(result.Code).not.toBe("NATIVE_CLEANUP_FAILED");
          await expect.poll(() => { try { process.kill(grandchild, 0); return false; } catch { return true; } }, { timeout: 5000 }).toBe(true);
        } finally { if (grandchild) { try { process.kill(grandchild, "SIGKILL"); } catch {} } }
      }, 30000);
      it("returns a failed result when the executable cannot start", async () => {
        const f = await fixture();
        expect(await run(shell, f, "Invoke-Native -File (Join-Path $env:FIXTURE_DIR 'missing.exe') -Arguments @()")).toMatchObject({ ExitCode: -1, Stdout: "", Stderr: "", TimedOut: false });
      });
      it("atomically creates and replaces UTF-8 without a BOM and removes failed temps", async () => {
        const f = await fixture();
        const target = path.join(f.dir, "atomic.txt");
        await run(shell, f, "Write-AtomicUtf8 -Path $env:TARGET -Text first; Write-AtomicUtf8 -Path $env:TARGET -Text ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:PAYLOAD))); 'ok'", { TARGET: target });
        expect(await fs.readFile(target)).toEqual(Buffer.from(hebrew));
        expect(await run(shell, f, "$blocked = Join-Path $env:FIXTURE_DIR 'blocked'; [void][IO.Directory]::CreateDirectory($blocked); try { Write-AtomicUtf8 -Path $blocked -Text fail; 'bad' } catch { 'refused' }")).toBe("refused");
        expect((await fs.readdir(f.dir)).filter(file => file.endsWith(".tmp"))).toEqual([]);
      });
      it("reads Hebrew messages once and substitutes placeholders literally", async () => {
        const f = await fixture();
        const result = await run(shell, f, "Get-BoardMessage -Key HOME_INVALID; Get-BoardMessage -Key net.blocked -Values @{ host = 'example.test' }; function Get-Content { throw 'must be cached' }; Get-BoardMessage -Key HOME_INVALID");
        expect(result).toEqual([(messages as Record<string, string>).HOME_INVALID, messages["net.blocked"].replace("{host}", "example.test"), (messages as Record<string, string>).HOME_INVALID]);
      });
      it("ignores executable and prefix hooks outside test mode", async () => {
        const f = await fixture();
        const systemRoot = process.env.SystemRoot || f.dir;
        const result = await run(shell, f, "function Invoke-Native { param($File, $Arguments, $Stdin, $TimeoutMs, $Environment) @{ File = $File; Arguments = $Arguments; Environment = $Environment } }; Invoke-Wsl -User root -Arguments @('/usr/bin/true')", { CAMPAIGN_BOARD_TEST: "0", SystemRoot: systemRoot });
        expect(result.File.replaceAll("\\", "/")).toBe(`${systemRoot.replaceAll("\\", "/")}/System32/wsl.exe`);
        expect(result.Arguments).toEqual(["-d", "Ubuntu-24.04", "-u", "root", "--exec", "/usr/bin/true"]);
        expect(result.Environment).toEqual({ WSL_UTF8: "1", WSLENV: "" });
      });
    });
  }
});

async function psFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  return (await Promise.all(entries.map(entry => entry.isDirectory() ? psFiles(path.join(dir, entry.name)) : entry.name.endsWith(".ps1") ? [path.join(dir, entry.name)] : []))).flat();
}
describe("Windows installer static contracts", () => {
  it("keeps every PowerShell file ASCII and free of shell evaluation and native redirection", async () => {
    const files = await psFiles("install/windows");
    expect(files.map(file => file.replaceAll("\\", "/"))).toContain("install/windows/lib/native.ps1");
    for (const file of files) {
      const source = await fs.readFile(file, "utf8");
      expect(source, file).toMatch(/^[\x00-\x7f]*$/);
      expect(source, file).not.toMatch(/2>&1|bash\s+-c|Invoke-Expression|\biex\b/i);
      for (const line of source.split("\n").filter(line => /\bConvertTo-Json\b/i.test(line))) expect(line, file).toMatch(/-Depth\s+20\b/i);
      if (file.replaceAll("\\", "/").includes("/lib/") || path.basename(file) === "worker.ps1") expect(source, file).not.toMatch(/\[Console\]::|\$OutputEncoding/i);
      // Function bodies are delimited by an unindented closing brace.
      const outsideWsl = source.replace(/^function Invoke-Wsl\b[^]*?^}/m, "");
      expect(outsideWsl, file).not.toMatch(/wsl\.exe/i);
    }
  });
  it("uses raw async pipes, bounded reads and Windows Job Objects", async () => {
    const source = await fs.readFile(library, "utf8");
    for (const pattern of [/CreateNoWindow\s*=\s*\$true/, /UseShellExecute\s*=\s*\$false/, /StandardOutputEncoding/, /StandardErrorEncoding/, /StandardInput\.BaseStream/, /WriteAsync/, /ReadAsync/, /AssignProcessToJobObject/, /JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE/]) expect(source).toMatch(pattern);
    expect(source).not.toMatch(/ReadToEnd\(/);
  });
  it("launches suspended with raw inheritable pipes and atomically replaces with a null backup", async () => {
    const source = await fs.readFile(library, "utf8");
    for (const token of ["CreatePipe", "SetHandleInformation", "CreateProcessW", "CREATE_SUSPENDED", "CREATE_NO_WINDOW", "CREATE_UNICODE_ENVIRONMENT", "ResumeThread", "NATIVE_UNAVAILABLE", "[NullString]::Value"]) expect(source).toContain(token);
    expect(source.indexOf("Assign(processInfo.Process)")).toBeLessThan(source.indexOf("ResumeThread(processInfo.Thread)"));
    expect(source).toMatch(/New-Object byte\[\] 65536/);
  });
  it("restricts inherited handles and removes the Windows no-Job fallback", async () => {
    const source = await fs.readFile(library, "utf8");
    for (const token of ["StartupInfoEx", "PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x20002", "EXTENDED_STARTUPINFO_PRESENT = 0x80000", "InitializeProcThreadAttributeList", "UpdateProcThreadAttribute", "DeleteProcThreadAttributeList", "BoardInstallNativeV2", "GetMethod('Launch')"]) expect(source).toContain(token);
    expect(source).not.toMatch(/Get-CimInstance|taskkill|BoardNativeJobUnavailable|BoardInstallNativeJob/);
    expect(source).toContain("$Process.Kill($true)");
    expect((messages as Record<string, string>).NATIVE_UNAVAILABLE).toMatch(/[\u0590-\u05ff]/);
  });
  it("retains both PowerShell lanes and the whole install test directory in CI", async () => {
    const workflow = await fs.readFile(".github/workflows/check-files.yml", "utf8");
    expect(workflow).toContain("CAMPAIGN_BOARD_POWERSHELL: powershell");
    expect(workflow).toContain("CAMPAIGN_BOARD_POWERSHELL: pwsh");
    expect(workflow.match(/vitest run tests\/install --maxWorkers=2/g)?.length).toBeGreaterThanOrEqual(3);
  });
});
