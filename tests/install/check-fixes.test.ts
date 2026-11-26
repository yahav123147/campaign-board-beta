import fs from "node:fs/promises";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { rootCertificates } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import messages from "../../install/messages-he.json";
import { powershells } from "./shells";

const exec = promisify(execFile);
const temps: string[] = [];
async function dir() { const d = await fs.mkdtemp(path.join(os.tmpdir(), "check-regression-")); temps.push(d); return d; }
afterEach(async () => { await Promise.all(temps.splice(0).map(d => fs.rm(d, { recursive: true, force: true }))); });
const macFile = path.resolve("install/check/check-mac.sh");
const winFile = path.resolve("install/check/check-windows.ps1");
async function bash(body: string, env = process.env) {
  const source = (await fs.readFile(macFile, "utf8")).split('\nset -f\nif [')[0];
  return exec("/bin/bash", ["-c", `${source}\n${body}`], { env, timeout: 20000 });
}
async function ps(shell: string, body: string, transform = (source: string) => source) {
  const source = transform((await fs.readFile(winFile, "utf8")).split('\ntry {\nif ($args.Count')[0]);
  const file = path.join(await dir(), "test.ps1");
  await fs.writeFile(file, `${source}\n${body}\n`);
  return exec(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file], { timeout: 30000 });
}

describe.skipIf(process.platform === "win32")("Mac review regressions", () => {
  it("C1 bounds a descendant holding stdout after its parent exits", async () => {
    const start = Date.now();
    const result = await bash(`value=$(bounded 1 /bin/bash -c '/bin/sleep 3 & exit 0'); printf done`);
    expect(result.stdout).toBe("done");
    expect(Date.now() - start).toBeLessThan(1800);
  });
  it("C1 kills a running process group on timeout", async () => {
    const start = Date.now();
    await bash(`bounded 1 /bin/bash -c '/bin/sleep 20 & wait'; printf done`);
    expect(Date.now() - start).toBeLessThan(2000);
  });
  it("C2 missing arm sysctl falls back to uname for Intel", async () => {
    const r = await bash(`bounded() { case "$*" in *hw.optional.arm64*) return 1 ;; *'uname -m'*) printf x86_64 ;; esac; }; probe_chip; printf '%s' "$F_chip"`);
    expect(r.stdout).toBe("x86_64");
  });
  it.each([[0, "ok"], [51, "untrusted"], [60, "untrusted"], [35, "blocked"], [7, "blocked"], [28, "blocked"], [99, "blocked"]])("O6 curl %s is %s", async (code, expected) => {
    expect((await bash(`classify_curl ${code}`)).stdout).toBe(expected);
  });
  it("O5 classifies public, private, empty and garbage chains offline", async () => {
    const folder = await dir();
    await fs.writeFile(path.join(folder, "public"), rootCertificates.slice(0, 2).join("\n"));
    await fs.writeFile(path.join(folder, "empty"), "");
    await fs.writeFile(path.join(folder, "garbage"), "not a certificate\n");
    await exec("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", path.join(folder, "key"), "-out", path.join(folder, "private"), "-days", "1", "-subj", "/CN=Local regression CA"]);
    for (const [file, result] of [["public", "clean"], ["private", "filtered"], ["empty", "unknown"], ["garbage", "unknown"]]) {
      expect((await bash(`classify_chain '${folder}/${file}'`)).stdout).toBe(result);
    }
  });
  it("O11 placeholder replacement preserves literal ampersands", async () => {
    const result = await bash(`shopt -s patsub_replacement 2>/dev/null || :; M_net_blocked='{host} {host}'; emit net.blocked red network host 'a&b'`);
    expect(result.stdout).toBe(`${messages["mark.red"]} a&b a&b\n`);
  });
});

// Real probes, with only memory and endpoint overrides gated by the test flag.
describe.skipIf(process.platform !== "darwin")("Mac live offline regressions", () => {
  async function live(extra: Record<string, string>, auth = '{"loggedIn":true,"planTier":"max_20x","email":"private@example.invalid"}') {
    const folder = await dir(); const temp = path.join(folder, "tmp"); await fs.mkdir(temp);
    await fs.writeFile(path.join(folder, "claude"), `#!/bin/bash\nif [ "$1" = --version ]; then echo 2.1.328; else echo '${auth}'; fi\n`, { mode: 0o700 });
    const start = Date.now();
    const result = await exec("/bin/bash", [macFile], { timeout: 29000, env: { ...process.env, PATH: `${folder}:${process.env.PATH}`, TMPDIR: temp, CAMPAIGN_BOARD_CHECK_TEST: "1", CAMPAIGN_BOARD_CHECK_NO_NETWORK: "1", NO_PROXY: "*", no_proxy: "*", ...extra } }).catch(e => { if (e.code !== 20) throw e; return e; });
    expect(Date.now() - start).toBeLessThan(28000);
    expect(result.stderr).toBe(""); expect(result.stdout).not.toContain("private@example.invalid");
    expect(await fs.readdir(temp)).toEqual([]);
    return result.stdout as string;
  }
  it.each([false, true])("O13 CI memory softening requires both environment values: %s", async hosted => {
    const out = await live({ CAMPAIGN_BOARD_CHECK_MEMORY_BYTES: "1073741824", CAMPAIGN_BOARD_CI_RUNNER: "1", RUNNER_ENVIRONMENT: hosted ? "github-hosted" : "" });
    const line = messages["memory.fail"].replace("{gb}", "1").replace("{min}", "8");
    expect(out).toContain(`${messages[hosted ? "mark.yellow" : "mark.red"]} ${line}${hosted ? messages["check.ci_suffix"] : ""}\n`);
  });
  it("O14 uses planTier when subscriptionType is missing", async () => {
    expect(await live({})).toContain(messages["tier.max"]);
  });
  it("O5/O15 closed local endpoints finish, emit offline, and clean temp files", async () => {
    const out = await live({ CAMPAIGN_BOARD_CHECK_NO_NETWORK: "0", CAMPAIGN_BOARD_CHECK_ENDPOINTS: "127.0.0.1:1 127.0.0.1:2" });
    expect(out).toContain(`${messages["mark.red"]} ${(messages as Record<string, string>)["net.offline"]}`);
    expect(out).not.toContain(messages["net.blocked"].split("{host}")[0]);
  }, 30000);
  it("R2.2 ignores fake HOME curl config and inherited TLS key logging", async () => {
    const folder = await dir();
    const trace = path.join(folder, 'trace'); const cookies = path.join(folder, 'cookies'); const keys = path.join(folder, 'keys');
    await fs.writeFile(path.join(folder, '.curlrc'), `trace-ascii = "${trace}"\ncookie-jar = "${cookies}"\n`);
    await live({ HOME: folder, CURL_HOME: folder, XDG_CONFIG_HOME: folder, SSLKEYLOGFILE: keys,
      CAMPAIGN_BOARD_CHECK_NO_NETWORK: '0', CAMPAIGN_BOARD_CHECK_ENDPOINTS: '127.0.0.1:1' });
    for (const file of [trace, cookies, keys]) await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it("R2.2/7 hanging local listener ignores curl config and cleans all temporary files", async context => {
    const folder = await dir();
    const trace = path.join(folder, 'trace'); const cookies = path.join(folder, 'cookies'); const keys = path.join(folder, 'keys');
    await fs.writeFile(path.join(folder, '.curlrc'), `trace-ascii = "${trace}"\ncookie-jar = "${cookies}"\n`);
    const sockets = new Set<net.Socket>();
    const server = net.createServer(() => {});
    server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    try {
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') { context.skip('Sandbox forbids loopback listeners; runs in Mac CI'); return; }
      throw error;
    }
    try {
      const port = (server.address() as net.AddressInfo).port;
      const out = await live({ HOME: folder, CURL_HOME: folder, XDG_CONFIG_HOME: folder, SSLKEYLOGFILE: keys,
        CAMPAIGN_BOARD_CHECK_NO_NETWORK: '0', CAMPAIGN_BOARD_CHECK_ENDPOINTS: `127.0.0.1:${port}` });
      expect(out).toContain(messages['net.offline']);
      for (const file of [trace, cookies, keys]) await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 30000);

});

describe.skipIf(powershells.length === 0)("Windows review regressions (requires PowerShell)", { timeout: 30000 }, () => {
  for (const shell of powershells.length ? powershells : ["powershell"]) {
    it(`${shell}: O1 sandbox SID failure uses case-insensitive names, empty stays unknown`, async () => {
      const r = await ps(shell, `foreach ($names in @(@('DOMAIN\\user','domain\\USER'), @('DOMAIN\\sandbox','DOMAIN\\user'), @('DOMAIN\\sandbox',''))) { Write-Line (Resolve-SandboxUser '' '' $names[0] $names[1]) }`);
      expect(r.stdout.replace(/\r/g, "")).toBe("same\ndifferent\n\n");
    });
    it(`${shell}: O3 stdin closes and only native access denied blocks wsl`, async () => {
      const r = await ps(shell, `
function Invoke-Native { return @{ Started = $false; StartError = $script:Failure; Code = $null } }
function Test-Path { return $true }
function Join-Path($root, $child) { return ($root + '/' + $child) }
$env:SystemRoot = 'C:\\Windows'
foreach ($script:Failure in @(5, 2, 193, 0)) { $Facts.Remove('wsl_launch'); Probe-Wsl $true; Write-Line ([string]$Facts['wsl_launch']) }
function Test-Path { return $false }
$Facts.Remove('wsl_launch'); Probe-Wsl $true; Write-Line ([string]$Facts['wsl_launch'])
`);
      expect(r.stdout.replace(/\r/g, "")).toBe("blocked\n\n\n\n\n");
    });
    it(`${shell}: O9 protected enrollment preserves domain state and other readable keys`, async () => {
      const r = await ps(shell, `
function Test-Path { return $true }
function Get-ChildItem {
  $bad = New-Object PSObject; $bad | Add-Member ScriptMethod GetValue { throw 'denied' }
  $good = New-Object PSObject; $good | Add-Member ScriptMethod GetValue { return 'MS DM Server' }
  return @($bad, $good)
}
Probe-Managed ([pscustomobject]@{PartOfDomain=$true}); Write-Line $Facts['managed']
Probe-Managed ([pscustomobject]@{PartOfDomain=$false}); Write-Line $Facts['managed']
`);
      expect(r.stdout.replace(/\r/g, "")).toBe("1\n1\n");
    });
    it(`${shell}: O14 planTier fallback and explicit subscription precedence`, async () => {
      const r = await ps(shell, `foreach ($json in @('{"planTier":"max_20x"}', '{"subscriptionType":"pro","planTier":"max"}', '{"subscriptionType":null,"planTier":"max"}')) { Write-Line (Get-Tier ($json | ConvertFrom-Json)) }`);
      expect(r.stdout.replace(/\r/g, "")).toBe("max\npro\nmax\n");
    });
    it(`${shell}: O2 real public certificates match SHA-256 or SKI independently`, async () => {
      const pem = path.resolve("tests/install/fixtures/root-0.txt").replaceAll("'", "''");
      const r = await ps(shell, `
$Endpoints = @(); Probe-Network
$cert = New-Object Security.Cryptography.X509Certificates.X509Certificate2 '${pem}'
$roots = New-Object 'Collections.Generic.Dictionary[string,bool]'
$ids = New-Object 'Collections.Generic.Dictionary[string,bool]'
Write-Line ([BoardTlsProbe]::IsMozillaCertificate($cert, $roots, $ids))
$hash = [Security.Cryptography.SHA256]::Create()
[void]$roots.Add(([BitConverter]::ToString($hash.ComputeHash($cert.RawData))).Replace('-', '').ToLowerInvariant(), $true)
Write-Line ([BoardTlsProbe]::IsMozillaCertificate($cert, $roots, $ids))
$roots.Clear()
[void]$ids.Add('6890e467a4a65380c78666a4f1f74b43fb84bd6d', $true)
Write-Line ([BoardTlsProbe]::IsMozillaCertificate($cert, $roots, $ids))
$cert.Dispose(); $hash.Dispose()
`);
      expect(r.stdout.replace(/\r/g, "")).toBe("False\nTrue\nTrue\n");
    });
    it(`${shell}: O3 native stdin EOF and missing executable error classification`, async () => {
      const child = path.join(await dir(), "stdin.ps1");
      const outputChild = path.join(await dir(), "stdout.ps1");
      await fs.writeFile(child, `
$inputStream = [Console]::OpenStandardInput()
$bytes = New-Object IO.MemoryStream
$inputStream.CopyTo($bytes)
if ($bytes.Length -eq 0) { [Console]::Write('EOF') }
else { [Console]::Error.Write('STDIN:' + [BitConverter]::ToString($bytes.ToArray())) }
`);
      await fs.writeFile(outputChild, "[Console]::Out.Write('OUT'); [Console]::Out.Flush()");
      const r = await ps(shell, `
$exe = (Get-Process -Id $PID).Path
$child = '${child.replaceAll("'", "''")}'
$clock = [Diagnostics.Stopwatch]::StartNew()
$first = Invoke-Native $exe ('-NoProfile -File "' + $child + '"') 5000
$elapsed = $clock.ElapsedMilliseconds
$second = Invoke-Native $exe '-NoProfile -File "${outputChild.replaceAll("'", "''")}"' 5000
$missing = Invoke-Native ($exe + '.missing') '' 1000
# PS 5.1 wraps native stderr in ErrorRecords. Capture them for diagnostics.
$ErrorActionPreference = 'Continue'
$direct = ($null | & $exe -NoProfile -File $child 2>&1 | Out-String)
$directCode = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
Write-Line (ConvertTo-Json -Depth 20 -Compress -InputObject @{
    First = $first; ElapsedMs = $elapsed; Second = $second; Missing = $missing
    PSExecutionPolicyPreference = $env:PSExecutionPolicyPreference
    ExecutionPolicyList = (Get-ExecutionPolicy -List | Out-String)
    Direct = $direct; DirectCode = $directCode
    InputEncoding = [Console]::InputEncoding.WebName
    InputPreambleLength = [Console]::InputEncoding.GetPreamble().Length
})
`);
      const diagnostic = `${shell}: ${r.stdout}\nstderr: ${r.stderr}`;
      console.info(diagnostic);
      const result = JSON.parse(r.stdout);
      expect(result.First, diagnostic).toMatchObject({ Started: true, Code: 0, ReadDone: true, Text: "EOF" });
      expect(result.First.Stderr, diagnostic).not.toContain("STDIN:");
      expect(result.Second.Text, diagnostic).toBe("OUT");
      expect(result.Missing, diagnostic).toMatchObject({ Started: false, StartError: 2 });
    });
    it(`${shell}: native reads drain past 100 ms and stderr stays within 4 KB`, async () => {
      const child = path.join(await dir(), "drain.ps1");
      await fs.writeFile(child, "[Console]::Out.Write('OUT'); [Console]::Error.Write(([string][char]0x00e9) * 5000)");
      const r = await ps(shell, `
$result = Invoke-Native (Get-Process -Id $PID).Path '-NoProfile -File "${child.replaceAll("'", "''")}"' 5000
Write-Line (ConvertTo-Json -Depth 20 -Compress -InputObject $result)
`, source => source.replace('if ($count -eq 0)', 'if ($count -eq 0) { [Threading.Thread]::Sleep(600) }; if ($count -eq 0)'));
      const result = JSON.parse(r.stdout);
      expect(result, r.stdout).toMatchObject({ Started: true, Code: 0, ReadDone: true, Text: 'OUT' });
      expect(Buffer.byteLength(result.Stderr, 'utf8')).toBeLessThanOrEqual(4096);
      expect(result.Stderr.length).toBeGreaterThan(0);
      expect(r.stderr).toBe('');
    });
    it(`${shell}: Job Add-Type failure still runs the native child`, async () => {
      const child = path.join(await dir(), "no-job.ps1");
      await fs.writeFile(child, "[Console]::Out.Write('OUT')");
      const r = await ps(shell, `
$env:OS = 'Windows_NT'
function Initialize-NativeJob { $script:Attempts++; Start-Sleep -Milliseconds 600; throw 'Job compilation unavailable' }
$script:Attempts = 0
$result = Invoke-Native (Get-Process -Id $PID).Path '-NoProfile -File "${child.replaceAll("'", "''")}"' 5000
$again = Invoke-Native (Get-Process -Id $PID).Path '-NoProfile -File "${child.replaceAll("'", "''")}"' 5000
Write-Line (ConvertTo-Json -Depth 20 -Compress -InputObject @{ Result=$result; Again=$again; Attempts=$script:Attempts })
`);
      expect(JSON.parse(r.stdout), r.stdout).toMatchObject({ Attempts: 1, Result: { Started: true, Code: 0, ReadDone: true, Text: 'OUT', JobUsed: false }, Again: { Code: 0 } });
      expect(r.stderr).toBe('');
    });
    it.each([2500, 8000])(`${shell}: unfinished reads respect the shared budget and 3 s cap (%s ms)`, async timeout => {
      const child = path.join(await dir(), "held-pipe.ps1");
      await fs.writeFile(child, "[Console]::Out.Write('OUT')");
      const r = await ps(shell, `
# Simulate a held stderr pipe after a real child has exited. The existing R2.4
# tests exercise actual descendant cleanup on Windows.
$env:OS = ''
$script:Stopped = $false
function Stop-NativeTree { $script:Stopped = $true }
$clock = [Diagnostics.Stopwatch]::StartNew()
$result = Invoke-Native (Get-Process -Id $PID).Path '-NoProfile -File "${child.replaceAll("'", "''")}"' ${timeout}
Write-Line (ConvertTo-Json -Depth 20 -Compress -InputObject @{ Result = $result; Stopped = $script:Stopped; ElapsedMs = $clock.ElapsedMilliseconds })
`, source => source.replace('$stderr = New-NativeRead $process.StandardError.BaseStream 4096', "$stderr = New-NativeRead $process.StandardError.BaseStream 4096; $stderr.Pending = (New-Object 'Threading.Tasks.TaskCompletionSource[int]').Task"));
      const diagnostic = JSON.parse(r.stdout);
      expect(diagnostic, r.stdout).toMatchObject({ Result: { Started: true, Code: 0, ReadDone: false, Text: 'OUT' }, Stopped: true });
      expect(diagnostic.ElapsedMs, r.stdout).toBeGreaterThanOrEqual(timeout === 2500 ? 2400 : 2900);
      expect(diagnostic.ElapsedMs, r.stdout).toBeLessThan(timeout === 2500 ? 3600 : 6000);
    });
    it(`${shell}: clean native exit clears kill-on-close before Job disposal`, async () => {
      const child = path.join(await dir(), "clean.ps1");
      await fs.writeFile(child, "[Console]::Out.Write('OUT')");
      const r = await ps(shell, `
Add-Type -TypeDefinition @'
using System;
public sealed class BoardNativeJob : IDisposable {
    public static string Events = "";
    public void Assign(IntPtr process) { Events += "assign,"; }
    public void ClearKillOnClose() { Events += "clear,"; }
    public void Dispose() { Events += "dispose"; }
}
'@
$env:OS = 'Windows_NT'
$result = Invoke-Native (Get-Process -Id $PID).Path '-NoProfile -File "${child.replaceAll("'", "''")}"' 5000
Write-Line (ConvertTo-Json -Depth 20 -Compress -InputObject @{ Result = $result; Events = [BoardNativeJob]::Events })
`);
      expect(JSON.parse(r.stdout), r.stdout).toMatchObject({
        Result: { Started: true, Code: 0, ReadDone: true, Text: 'OUT' }, Events: 'assign,clear,dispose',
      });
    });
    it(`${shell}: O3 32-bit selects Sysnative and missing paths never launch`, async () => {
      const r = await ps(shell, `
function Join-Path($root, $child) { return $child }
function Test-Path { return $true }
function Invoke-Native($File) { Write-Line $File; return @{ Started=$true; Code=0 } }
Probe-Wsl $false
Write-Line $Facts['wsl_launch']
function Test-Path { return $false }
$Facts.Remove('wsl_launch'); Probe-Wsl $false
Write-Line ([string]$Facts['wsl_launch'])
`);
      expect(r.stdout.replace(/\r/g, "")).toBe("Sysnative\\wsl.exe\nok\n\n");
    });
    it(`${shell}: O7 any handshake failure retries once with a fresh client`, async () => {
      const r = await ps(shell, `
$Endpoints = @(); Probe-Network
$probe = New-Object BoardTlsProbe; $probe.Host = '127.0.0.1'
$probe.Client = New-Object Net.Sockets.TcpClient
$old = $probe.Client
$failure = New-Object 'Threading.Tasks.TaskCompletionSource[bool]'
$failure.SetException((New-Object Security.Authentication.AuthenticationException 'generic handshake failure'))
$probe.Handshake = $failure.Task
$flags = [Reflection.BindingFlags]'Instance,NonPublic'
$tick = [BoardTlsProbe].GetMethod('Tick', $flags)
[void]$tick.Invoke($probe, @([long]0))
Write-Line ([string](![object]::ReferenceEquals($old, $probe.Client)))
Write-Line ([string][BoardTlsProbe].GetField('retried', $flags).GetValue($probe))
$probe.Handshake = $failure.Task
[void]$tick.Invoke($probe, @([long]1))
Write-Line ([string][BoardTlsProbe].GetField('done', $flags).GetValue($probe))
$probe.Dispose()
`);
      expect(r.stdout.replace(/\r/g, "")).toBe("True\nTrue\nTrue\n");
    });
    it(`${shell}: O8 starts network alongside local probes`, async () => {
      const r = await ps(shell, `
$env:OS = 'Windows_NT'; $env:CAMPAIGN_BOARD_CHECK_NO_NETWORK = '0'
function Probe-Network { $Facts['network_started'] = '1'; Start-Sleep -Milliseconds 800; $Facts['network_finished'] = '1' }
function Probe {
  $clock = [Diagnostics.Stopwatch]::StartNew()
  while (!$Facts.ContainsKey('network_started') -and $clock.ElapsedMilliseconds -lt 2000) { Start-Sleep -Milliseconds 10 }
  $Facts['overlapped'] = [string](!$Facts.ContainsKey('network_finished'))
  Start-Sleep -Milliseconds 800
  $Facts['local_finished'] = '1'
}
Start-Probes
Write-Line $Facts['overlapped']; Write-Line $Facts['network_finished']; Write-Line $Facts['local_finished']
`);
      expect(r.stdout.replace(/\r/g, "")).toBe("True\n1\n1\n");
    });
    it(`${shell}: O2 only filter targets affect the filtered verdict`, async () => {
      const r = await ps(shell, `
Complete-Network @([pscustomobject]@{Host='other.example'; Blocked=$false; Untrusted=$false; Validated=$true; Clean=$false})
Write-Line $Facts['net_filtered']
Complete-Network @([pscustomobject]@{Host='github.com'; Blocked=$false; Untrusted=$false; Validated=$true; Clean=$false})
Write-Line $Facts['net_filtered']
`);
      expect(r.stdout.replace(/\r/g, "")).toBe("0\n1\n");
    });
  }
});

it("O2/O3/O7/O8/O10/O16 generated contracts and manual CI", async () => {
  const mac = await fs.readFile(macFile, "utf8"); const win = await fs.readFile(winFile, "utf8");
  expect(mac).toContain("/bin/bash <path to this file>");
  expect(win).toContain("powershell.exe -NoProfile -ExecutionPolicy Bypass -File <path to this file>");
  expect(win).toContain("$MozillaKeyIds");
  expect(win).toContain("X509SubjectKeyIdentifierExtension");
  expect(win).toContain("RedirectStandardInput = $true"); expect(win).toContain("$process.StandardInput.BaseStream.Close()");
  expect(win).toContain("NativeErrorCode"); expect(win).toContain("Sysnative\\wsl.exe");
  expect(win).toContain("$ProgressPreference = 'SilentlyContinue'");
  expect(win).toContain("[Console]::OutputEncoding = $originalOutputEncoding");
  expect(win).toMatch(/'--version' 10000/); expect(win).toMatch(/'auth status --json' 10000/);
  const workflow = await fs.readFile(".github/workflows/check-files.yml", "utf8");
  for (const value of ["windows-latest", "ubuntu-24.04", "macos-15", "shell: powershell", "shell: pwsh", "CAMPAIGN_BOARD_REQUIRE_POWERSHELL", "workflow_dispatch", "contents: read"]) expect(workflow).toContain(value);
  expect(workflow).toMatch(/- run: npm ci\n\s+id: install\n\s+shell: pwsh/);
  expect(workflow).toContain("if: ${{ !cancelled() && steps.install.outcome == 'success' }}");
  expect(workflow.match(/^on:\n([\s\S]*?)\n\S/m)?.[1].trim()).toBe('workflow_dispatch:');
});
