import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { powershells } from "./shells";
import messages from "../../install/messages-he.json";

const exec = promisify(execFile);
const native = path.resolve("install/windows/lib/native.ps1");
const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true }))); });
async function run(shell: string, body: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "board-addtype-"));
  temporary.push(dir);
  const script = path.join(dir, "test.ps1");
  const source = `$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
. $env:NATIVE_LIBRARY
. (Join-Path (Split-Path $env:NATIVE_LIBRARY) 'entry.ps1')
. (Join-Path (Split-Path $env:NATIVE_LIBRARY) 'network.ps1')
function Get-EntryRoot { return (Join-Path $env:FIXTURE 'state') }
${body}
`;
  expect(source).toMatch(/^[\x00-\x7f]*$/);
  await fs.writeFile(script, source);
  return exec(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], {
    env: { ...process.env, NATIVE_LIBRARY: native, FIXTURE: dir }, timeout: 60000,
  });
}

// Substitute only the framework call so portable fixtures can model Windows
// short-path expansion and runtimes that ignore changed environment variables.
async function runMocked(shell: string, body: string) {
  return run(shell, `
function Test-EffectiveTempPath { return $env:TEMP }
$wrapper = (Get-Command Invoke-BoardAddType).ScriptBlock.ToString().Replace('[IO.Path]::GetTempPath()', '(Test-EffectiveTempPath)')
Set-Item Function:Invoke-BoardAddType ([scriptblock]::Create($wrapper))
${body}
`);
}

// Reject alternate argument order, other compilation modes and splatting too.
const unwrappedCompilation = /\bAdd-Type\b(?:(?!\s+-AssemblyName\b)|[^\r\n]*\s-(?:TypeDefinition|MemberDefinition|LiteralPath|Path)\b)/i;
it("routes every Windows source compilation through the common helper", async () => {
  const dir = "install/windows";
  const files = (await fs.readdir(dir, { recursive: true })).filter(file => file.endsWith(".ps1"));
  let calls = 0;
  for (const file of files) {
    const source = await fs.readFile(path.join(dir, file), "utf8");
    expect(source, file).not.toMatch(/[^\x00-\x7f]|[\u2013\u2014]/);
    const allowed = file.split(path.sep).join("/") === "lib/native.ps1"
      ? source.slice(0, source.indexOf("function Invoke-BoardAddType")) + source.slice(source.indexOf("# Dot-source only."))
      : source;
    expect(allowed, file).not.toMatch(unwrappedCompilation);
    calls += [...source.matchAll(/Invoke-BoardAddType -TypeDefinition @'/g)].length;
  }
  expect(calls).toBe(4);
  expect(messages.ADDTYPE_TEMP).toMatch(/[\u0590-\u05ff]/);
  expect(messages.ADDTYPE_TEMP).toContain("לתמיכה");
  const protocol = await fs.readFile("install/PROTOCOL.md", "utf8");
  expect(protocol).toContain("| `fail/ADDTYPE_TEMP` | 20 |");
});

it.each(["Add-Type -AssemblyName X -TypeDefinition x", "Add-Type -AssemblyName X -LiteralPath x.cs", "Add-Type -Language CSharp -TypeDefinition x", "Add-Type -MemberDefinition x", "Add-Type -Path x.cs", "Add-Type @params", "Add-Type 'source'"])("guards alternate compilation: %s", source => {
  expect(source).toMatch(unwrappedCompilation);
  expect("Add-Type -AssemblyName System.IO.Compression.FileSystem").not.toMatch(unwrappedCompilation);
});

it("creates atomically private folders, records them privately and never deletes compiler contents", async () => {
  const source = await fs.readFile(native, "utf8");
  const acquisition = source.slice(0, source.indexOf("function Invoke-BoardAddType"));
  expect(acquisition).not.toMatch(/\bAdd-Type\b|Invoke-Native|Start-Process|Scripting\.FileSystemObject|ShortPath|SetAccessControl/);
  expect(acquisition).toContain("$security.SetOwner($sid)");
  expect(acquisition).toContain("$security.SetAccessRuleProtection($true, $false)");
  expect(acquisition).toContain("[void][IO.Directory]::CreateDirectory($path, $security)");
  expect(acquisition.indexOf("$security.SetAccessRuleProtection")).toBeLessThan(acquisition.indexOf("[void][IO.Directory]::CreateDirectory"));
  expect(acquisition).toContain("if (Test-Path -LiteralPath $path -ErrorAction Stop) { throw 'ADDTYPE_TEMP' }");
  expect(acquisition).toContain("Assert-AddTypePrivateDirectory $path -Empty");
  expect(acquisition).toContain("!$acl.AreAccessRulesProtected -or $rules.Count -ne 1");
  expect(acquisition).toContain("'CampaignBoard-tmp-' + [Guid]::NewGuid().ToString('N')");
  expect(acquisition).toContain("$recordPath = Join-Path $state 'addtype-temp.json'");
  expect(acquisition).toContain("Set-NetworkPrivateFile $recordPath");
  expect(acquisition).toContain("Write-NetworkPrivateBytes -Path $recordPath");
  expect(acquisition).toContain("Assert-AddTypePrivateDirectory $record.path");
  expect(acquisition).toContain("$lock.Dispose()");
  expect(source.slice(0, source.indexOf("# Dot-source only."))).not.toMatch(/::Delete|Remove-Item|Remove-AddTypeTempDirectory/);
  expect(acquisition).not.toMatch(/-Recurse|::Delete\([^\n]*\$true\)|AccessControlSections\]::All/);
  expect(source).toContain("$env:TEMP = $previousTemp; $env:TMP = $previousTmp");
  expect(source).not.toContain("Get-AddTypeShortTemp");
});

it("gates on the expanded effective path and verifies it again before compilation", async () => {
  const source = await fs.readFile(native, "utf8");
  const wrapper = source.slice(source.indexOf("function Invoke-BoardAddType"), source.indexOf("# Dot-source only."));
  const gate = wrapper.slice(0, wrapper.indexOf("Add-Type -TypeDefinition"));
  // ASCII 8.3 environment values can expand to a non-ASCII profile directory.
  const fixture = { temp: "D:/Profiles/USER~1/Temp", tmp: "D:/Profiles/USER~1/Temp", effective: "D:/Profiles/משתמש/Temp" };
  expect(fixture.temp + fixture.tmp).not.toMatch(/[^\x00-\x7f]/);
  expect(fixture.effective).toMatch(/[^\x00-\x7f]/);
  for (const value of ["$env:TEMP", "$env:TMP", "[IO.Path]::GetTempPath()"])
    expect(gate).toContain(`${value} -cnotmatch '[^\\x00-\\x7f]'`);
  expect(wrapper).toContain("[IO.Path]::GetFullPath([IO.Path]::GetTempPath())");
  expect(wrapper).toContain("[string]::Equals($effective, $expected, [StringComparison]::OrdinalIgnoreCase)");
  expect(wrapper.indexOf("[string]::Equals")).toBeLessThan(wrapper.lastIndexOf("Add-Type -TypeDefinition"));
});

for (const shell of powershells.length ? powershells : ["unavailable"]) {
  describe.skipIf(!powershells.length)(`compiler TEMP wrapper (${shell})`, () => {
    it("passes distinct ASCII variables and the original source unchanged", async () => {
      await runMocked(shell, `
$PSVersionTable['PSEdition'] = 'Desktop'
$env:TEMP = 'C:\\ascii-one'; $env:TMP = 'C:\\ascii-two'
function Get-AddTypeTempDirectory { throw 'UNEXPECTED_FALLBACK' }
function Assert-AddTypePrivateDirectory { throw 'UNEXPECTED_CHECK' }
function Add-Type {
    param([string]$TypeDefinition, $ErrorAction)
    if ($env:TEMP -cne 'C:\\ascii-one' -or $env:TMP -cne 'C:\\ascii-two' -or $TypeDefinition -cne 'original source') { throw 'PASSTHROUGH' }
    return 'compiled'
}
if ((Invoke-BoardAddType 'original source') -cne 'compiled') { throw 'OUTPUT' }
`);
    });

    it.each([false, true])("goes directly to a private folder and restores variables (compiler fails: %s)", async failure => {
      await runMocked(shell, `
$PSVersionTable['PSEdition'] = 'Desktop'
$original = 'C:\\' + [char]0x05d0
$env:TEMP = $original; $env:TMP = 'C:\\different'
function Get-AddTypeShortTemp { throw 'SHORT_PATH_MUST_NOT_BE_USED' }
function Get-AddTypeTempDirectory { return $env:FIXTURE }
$script:checked = $false; $script:cleaned = $false
function Assert-AddTypePrivateDirectory {
    param($Path, [switch]$Empty)
    if ($Path -cne $env:FIXTURE -or $Empty) { throw 'CHECK' }
    $script:checked = $true
}
function Add-Type {
    param($TypeDefinition, $ErrorAction)
    if (!$script:checked -or $env:TEMP -cne $env:FIXTURE -or $env:TMP -cne $env:TEMP -or $TypeDefinition -cne 'source') { throw 'WRONG_TEMP' }
    ${failure ? "throw 'COMPILER_FAILURE'" : "return 'compiled'"}
}
function Remove-AddTypeTempDirectory {
    param($Path)
    if ($env:TEMP -cne $original -or $env:TMP -cne 'C:\\different' -or $Path -cne $env:FIXTURE) { throw 'NOT_RESTORED' }
    $script:cleaned = $true
}
$caught = $false
try { if ((Invoke-BoardAddType 'source') -cne 'compiled') { throw 'OUTPUT' } }
catch { if ($_.Exception.Message -cne 'COMPILER_FAILURE') { throw }; $caught = $true }
if ($caught -ne $${failure} -or $script:cleaned) { throw 'RESULT_OR_CLEANUP' }
if ($env:TEMP -cne $original -or $env:TMP -cne 'C:\\different') { throw 'NOT_RESTORED' }
`);
    });

    it.each([false, true])("handles Unicode TMP without attempting cleanup (compiler fails: %s)", async failure => {
      await runMocked(shell, `
$PSVersionTable['PSEdition'] = 'Desktop'
$env:TEMP = 'C:\\ascii'; $env:TMP = 'C:\\' + [char]0x05d0
$originalTmp = $env:TMP
function Get-AddTypeTempDirectory { return $env:FIXTURE }
function Assert-AddTypePrivateDirectory { param($Path, [switch]$Empty) }
function Add-Type {
    param($TypeDefinition, $ErrorAction)
    if ($env:TEMP -cne $env:FIXTURE -or $env:TMP -cne $env:FIXTURE) { throw 'WRONG_TEMP' }
    ${failure ? "throw 'COMPILER_FAILURE'" : "return 'compiled'"}
}
$script:cleaned = $false
function Remove-AddTypeTempDirectory { $script:cleaned = $true; throw 'CLEANUP_FAILURE' }
try { if ((Invoke-BoardAddType 'source') -cne 'compiled' -or $${failure}) { throw 'OUTPUT' } }
catch { if ($_.Exception.Message -cne 'COMPILER_FAILURE' -or !$${failure}) { throw } }
if ($script:cleaned -or $env:TEMP -cne 'C:\\ascii' -or $env:TMP -cne $originalTmp) { throw 'NOT_RESTORED' }
`);
    });

    it.each(["private", "wrong-ascii", "unicode"])("handles ASCII aliases with Unicode effective paths (after switch: %s)", async effective => {
      await runMocked(shell, `
$PSVersionTable['PSEdition'] = 'Desktop'
$env:TEMP = 'D:/Profiles/USER~1/Temp'; $env:TMP = $env:TEMP
$original = $env:TEMP
function Test-EffectiveTempPath {
    if ($env:TEMP -ceq $original) { return ('D:/Profiles/' + [char]0x05d0 + '/Temp') }
    ${effective === "private" ? "return ($env:FIXTURE.ToUpperInvariant() + [IO.Path]::DirectorySeparatorChar)" : effective === "wrong-ascii" ? "return (Join-Path $env:FIXTURE 'wrong')" : "return ('D:/Profiles/' + [char]0x05d0 + '/Temp')"}
}
function Get-AddTypeTempDirectory { return $env:FIXTURE }
function Assert-AddTypePrivateDirectory { param($Path) }
$script:compiled = $false
function Add-Type { $script:compiled = $true }
$caught = $false
try { Invoke-BoardAddType 'source' }
catch { if ($_.Exception.Message -cne 'ADDTYPE_TEMP') { throw }; $caught = $true }
if ($script:compiled -ne $${effective === "private"} -or $caught -ne $${effective !== "private"}) { throw 'EFFECTIVE_PATH_GATE' }
if ($env:TEMP -cne $original -or $env:TMP -cne $original) { throw 'NOT_RESTORED' }
`);
    });

    it("leaves Unicode TEMP untouched for the in-memory compiler", async () => {
      await runMocked(shell, `
$PSVersionTable['PSEdition'] = 'Core'
$env:TEMP = 'C:\\' + [char]0x05d0; $env:TMP = 'C:\\different'
$original = $env:TEMP
function Get-AddTypeTempDirectory { throw 'UNEXPECTED_FALLBACK' }
function Add-Type {
    param($TypeDefinition, $ErrorAction)
    if ($env:TEMP -cne $original -or $env:TMP -cne 'C:\\different') { throw 'CHANGED_TEMP' }
}
Invoke-BoardAddType 'source'
`);
    });

    it("propagates a native temporary-folder failure without caching it", async () => {
      await runMocked(shell, `
$env:OS = 'Windows_NT'
$script:attempts = 0
function Initialize-NativeJob { $script:attempts++; throw 'ADDTYPE_TEMP' }
foreach ($attempt in @(1, 2)) {
    try { $null = Invoke-Native -File $env:NATIVE_LIBRARY; throw 'NO_FAILURE' }
    catch { if ($_.Exception.Message -cne 'ADDTYPE_TEMP') { throw } }
}
if ($script:attempts -ne 2) { throw 'CACHED_TEMP_FAILURE' }
. (Join-Path (Split-Path $env:NATIVE_LIBRARY) 'phases.ps1')
. (Join-Path (Split-Path $env:NATIVE_LIBRARY) 'network.ps1')
function Get-NetworkObservation { throw 'ADDTYPE_TEMP' }
if ((Invoke-PhaseNetwork).Code -cne 'ADDTYPE_TEMP') { throw 'NETWORK_MAPPED' }
`);
    });

    it.each(["acquisition", "reverification"])("fails before compiling on %s failure and restores unset TMP", async stage => {
      await runMocked(shell, `
$PSVersionTable['PSEdition'] = 'Desktop'
$env:TEMP = 'C:\\' + [char]0x05d0; Remove-Item Env:TMP -ErrorAction SilentlyContinue
$original = $env:TEMP
function Get-AddTypeTempDirectory { ${stage === "acquisition" ? "throw 'ACCESS_DENIED'" : "return $env:FIXTURE"} }
function Assert-AddTypePrivateDirectory { throw 'CHANGED_ACL' }
$script:cleaned = $false
function Remove-AddTypeTempDirectory { $script:cleaned = $true }
function Add-Type { throw 'MUST_NOT_COMPILE' }
try { Invoke-BoardAddType 'source'; throw 'NO_FAILURE' } catch { if ($_.Exception.Message -cne 'ADDTYPE_TEMP') { throw } }
if ($env:TEMP -cne $original -or (Test-Path Env:TMP) -or $script:cleaned) { throw 'ENVIRONMENT_OR_UNOWNED_CLEANUP' }
. (Join-Path (Split-Path $env:NATIVE_LIBRARY) 'phases.ps1')
try { throw 'ADDTYPE_TEMP' } catch {
    if ((Get-PhaseReleaseFailure $_ 'ENTRY_STATE').Code -cne 'ADDTYPE_TEMP') { throw 'MAPPED' }
    if ((New-PhaseShortcutFailure $_).Code -cne 'ADDTYPE_TEMP') { throw 'SHORTCUT_MAPPED' }
}
`);
    });
  });

  describe.skipIf(!powershells.length || process.platform !== "win32")(`Windows compiler folders (${shell})`, () => {
    it("refuses an already existing candidate even when it is private and empty", async () => {
      await run(shell, `
$existing = New-AddTypeTempDirectory
$body = (Get-Command New-AddTypeTempDirectory).ScriptBlock.ToString()
$line = @($body -split '\\r?\\n' | Where-Object { $_.TrimStart().StartsWith('$path = Join-Path') })
if ($line.Count -ne 1) { throw 'NO_CANDIDATE_LINE' }
$body = $body.Replace($line[0], '$path = $existing')
try {
    try { & ([scriptblock]::Create($body)); throw 'ADOPTED_EXISTING' }
    catch { if ($_.Exception.Message -cne 'ADDTYPE_TEMP') { throw } }
    Assert-AddTypePrivateDirectory $existing -Empty
} finally { [IO.Directory]::Delete($existing, $false) }
`);
    });

    it("has no Users access immediately after the atomic creation call", async () => {
      await run(shell, `
$body = (Get-Command New-AddTypeTempDirectory).ScriptBlock.ToString()
$immediate = @'
$acl = Get-Acl -LiteralPath $path
$rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
if (!$acl.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -cne $sid.Value -or $rules[0].IdentityReference.Value -ceq 'S-1-5-32-545') { throw 'USERS_ACCESS_AT_CREATION' }
$script:observed = $path
'@
$body = $body.Replace('Assert-AddTypePrivateDirectory $path -Empty', $immediate + [Environment]::NewLine + 'Assert-AddTypePrivateDirectory $path -Empty')
$script:observed = $null
$private = & ([scriptblock]::Create($body))
try {
    if ($private -cne $script:observed) { throw 'NO_OBSERVATION' }
    Assert-AddTypePrivateDirectory $private -Empty
} finally { [IO.Directory]::Delete($private, $false) }
`);
    });

    it.each([false, true])("retains the private parent and leftovers across real compilation and finalization (compiler fails: %s)", async failure => {
      await run(shell, `
$edition = $PSVersionTable.PSEdition
$acquire = (Get-Command Get-AddTypeTempDirectory).ScriptBlock
function Get-AddTypeTempDirectory {
    $PSVersionTable['PSEdition'] = $edition
    try { & $acquire } finally { $PSVersionTable['PSEdition'] = 'Desktop' }
}
$PSVersionTable['PSEdition'] = 'Desktop'
$env:TEMP = 'C:\\' + [char]0x05d0; $env:TMP = 'C:\\original'
$original = $env:TEMP
function Add-Type {
    param($TypeDefinition, $ErrorAction)
    $script:used = $env:TEMP
    if ($used -cne $env:TMP -or $used -match '[^\\x00-\\x7f]') { throw 'TEMP' }
    Assert-AddTypePrivateDirectory $used -Empty
    [IO.File]::WriteAllText((Join-Path $used 'compiler.tmp'), 'data')
    $child = [IO.Directory]::CreateDirectory((Join-Path $used 'codedom'))
    $acl = Get-Acl -LiteralPath $used
    if ($edition -eq 'Core') { [IO.FileSystemAclExtensions]::SetAccessControl($child, $acl) }
    else { $child.SetAccessControl($acl) }
    [IO.File]::WriteAllText((Join-Path $child.FullName 'compiler.tmp'), 'data')
    ${failure ? "throw 'COMPILER_FAILURE'" : "Microsoft.PowerShell.Utility\\Add-Type -TypeDefinition $TypeDefinition -ErrorAction Stop"}
}
try { Invoke-BoardAddType 'public class BoardTempTest {}' } catch { if ($_.Exception.Message -cne 'COMPILER_FAILURE' -or !$${failure}) { throw } }
if (!$used -or ![IO.Directory]::Exists($used) -or $env:TEMP -cne $original -or $env:TMP -cne 'C:\\original') { throw 'RETENTION_OR_ENVIRONMENT' }
[GC]::Collect(); [GC]::WaitForPendingFinalizers(); [GC]::Collect()
Assert-AddTypePrivateDirectory $used
if ([IO.File]::ReadAllText((Join-Path $used 'compiler.tmp')) -cne 'data' -or
    [IO.File]::ReadAllText((Join-Path $used 'codedom/compiler.tmp')) -cne 'data') { throw 'DELETED_CONTENTS' }
if ((Get-AddTypeTempDirectory) -cne $used) { throw 'NOT_REUSED' }
$record = Read-EntryJson (Join-Path (Get-EntryRoot) 'addtype-temp.json')
if ($record.version -ne 1 -or $record.path -cne $used) { throw 'RECORD' }
# The real compiler parent intentionally survives this test process too.

`);
    });

    it("reuses the private record across calls and replaces a missing folder", async () => {
      await run(shell, `
$first = Get-AddTypeTempDirectory
try {
    $file = Join-Path $first 'leftover'
    [IO.File]::WriteAllText($file, 'keep')
    $handle = [IO.File]::Open($file, 'Open', 'Read', 'None')
    try { if ((Get-AddTypeTempDirectory) -cne $first) { throw 'NOT_REUSED' } }
    finally { $handle.Dispose() }
    $recordPath = Join-Path (Get-EntryRoot) 'addtype-temp.json'
    $acl = Get-Acl -LiteralPath $recordPath
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if (!$acl.GetOwner([Security.Principal.SecurityIdentifier]).Equals($sid) -or !$acl.AreAccessRulesProtected -or
        $rules.Count -ne 1 -or !$rules[0].IdentityReference.Equals($sid) -or
        $rules[0].FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl) { throw 'RECORD_ACL' }
    # Fixture removal only: this folder has never hosted a compiler.
    [IO.File]::Delete($file); [IO.Directory]::Delete($first, $false)
    $second = Get-AddTypeTempDirectory
    if ($second -ceq $first -or (Read-EntryJson $recordPath).path -cne $second) { throw 'MISSING_REUSED' }
    Assert-AddTypePrivateDirectory $second -Empty
} finally {
    if ([IO.Directory]::Exists($first)) { [IO.Directory]::Delete($first, $true) }
    if (Test-Path variable:second) { [IO.Directory]::Delete($second, $false) }
}
`);
    });

    it.each(["outside", "unicode", "malformed"])("replaces an unsafe %s record without touching the old folder", async kind => {
      await run(shell, `
$state = Get-EntryRoot
[void][IO.Directory]::CreateDirectory($state)
$name = ${kind === "unicode" ? "([string][char]0x05d0)" : "'CampaignBoard-tmp-00000000000000000000000000000000'"}
$outside = Join-Path $env:FIXTURE $name
[void][IO.Directory]::CreateDirectory($outside)
$file = Join-Path $outside 'sentinel'; [IO.File]::WriteAllText($file, 'keep')
$recordPath = Join-Path $state 'addtype-temp.json'
$json = ${kind === "malformed" ? "'{bad json'" : "(@{ version = 1; path = $outside } | ConvertTo-Json -Compress)"}
Write-NetworkPrivateBytes -Path $recordPath -Bytes ([Text.Encoding]::UTF8.GetBytes($json))
$replacement = Get-AddTypeTempDirectory
try {
    Assert-AddTypePrivateDirectory $replacement -Empty
    if ($replacement -ceq $outside -or (Read-EntryJson $recordPath).path -cne $replacement -or
        [IO.File]::ReadAllText($file) -cne 'keep') { throw 'UNSAFE_RECORD' }
} finally { [IO.Directory]::Delete($replacement, $false) }
`);
    });

    it("rejects a reparse ancestor as well as a reparse leaf", async () => {
      await run(shell, `
$target = Join-Path $env:FIXTURE 'target'
[void][IO.Directory]::CreateDirectory((Join-Path $target 'child'))
$link = Join-Path $env:FIXTURE 'link'
$null = New-Item -ItemType Junction -Path $link -Target $target
try {
    foreach ($candidate in @($link, (Join-Path $link 'child'))) {
        try { Assert-AddTypeDirectory $candidate; throw 'ACCEPTED_REPARSE' }
        catch { if ($_.Exception.Message -cne 'ADDTYPE_TEMP') { throw } }
    }
} finally { [IO.Directory]::Delete($link, $false) }
`);
    });

    it("abandons a recorded junction without touching its target", async () => {
      await run(shell, `
$private = Get-AddTypeTempDirectory
$target = Join-Path $env:FIXTURE 'outside'
[void][IO.Directory]::CreateDirectory($target)
$file = Join-Path $target 'sentinel'; [IO.File]::WriteAllText($file, 'keep')
[IO.Directory]::Delete($private, $false)
$null = New-Item -ItemType Junction -Path $private -Target $target
try {
    $replacement = Get-AddTypeTempDirectory
    if ($replacement -ceq $private -or [IO.File]::ReadAllText($file) -cne 'keep' -or
        !((Get-Item -LiteralPath $private -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'MODIFIED_JUNCTION' }
    Assert-AddTypePrivateDirectory $replacement -Empty
} finally {
    [IO.Directory]::Delete($private, $false)
    if (Test-Path variable:replacement) { [IO.Directory]::Delete($replacement, $false) }
}
`);
    });

    it("abandons changed permissions without repairing them or deleting files", async () => {
      await run(shell, `
$private = Get-AddTypeTempDirectory
$file = Join-Path $private 'sentinel'; [IO.File]::WriteAllText($file, 'keep')
$original = Get-Acl -LiteralPath $private
$changed = Get-Acl -LiteralPath $private
$users = New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-545'
$changed.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule $users, 'Read', 'Allow'))
Set-Acl -LiteralPath $private -AclObject $changed
try {
    $replacement = Get-AddTypeTempDirectory
    if ($replacement -ceq $private -or [IO.File]::ReadAllText($file) -cne 'keep' -or
        (Get-Acl -LiteralPath $private).Access.Count -ne 2) { throw 'MODIFIED' }
    Assert-AddTypePrivateDirectory $replacement -Empty
} finally {
    Set-Acl -LiteralPath $private -AclObject $original
    [IO.Directory]::Delete($private, $true)
    if (Test-Path variable:replacement) { [IO.Directory]::Delete($replacement, $false) }
}
`);
    });
  });
}

it("preserves ADDTYPE_TEMP through answers-ready and worker failure boundaries", async () => {
  const phases = await fs.readFile("install/windows/lib/phases.ps1", "utf8");
  const ready = phases.split("function Invoke-PhaseAnswersReady")[1].split("function Invoke-PhaseLinuxStep")[0];
  expect(ready).toContain("Initialize-NativeAnswers");
  expect(ready).toContain("Get-PhaseReleaseFailure $_ 'ENTRY_STATE'");
  const configure = phases.split("function Invoke-PhaseLinuxStep")[1].split("function Invoke-PhaseClaudeLogin")[0];
  expect(configure).toContain("catch { if ($_.Exception.Message -ceq 'ADDTYPE_TEMP') { throw } }");
  const worker = await fs.readFile("install/windows/worker.ps1", "utf8");
  expect(worker).toContain("$failure = if ($_.Exception.Message -cin @('ADDTYPE_TEMP', 'NATIVE_UNAVAILABLE')) { $_.Exception.Message } else { 'WORKER_FAILED' }");
  expect(worker).toContain("'fail' $failure 20 $started");
  const board = await fs.readFile("install/windows/board.ps1", "utf8");
  expect(board).toContain("if ($_.Exception.Message -ceq 'ADDTYPE_TEMP') { Complete-Board 'fail' 'ADDTYPE_TEMP' 20 }");
});

it('preserves compiler and native failures in both worker launch fallback catches', async () => {
  const source = await fs.readFile('install/windows/lib/worker.ps1', 'utf8');
  for (const variable of ['$created', '$taskCreated']) {
    expect(source).toContain(`catch { if ($_.Exception.Message -cin @('ADDTYPE_TEMP', 'NATIVE_UNAVAILABLE')) { throw }; ${variable} = $null }`);
  }
});
for (const shell of powershells.length ? powershells : ['unavailable']) {
  it.skipIf(!powershells.length)(`answers-ready propagates Initialize-NativeAnswers failure (${shell})`, async () => {
    await run(shell, `
. (Join-Path (Split-Path $env:NATIVE_LIBRARY) 'phases.ps1')
function Open-PhaseAnswersLock { return (New-Object IO.MemoryStream) }
function Get-PhaseAnswersFile { return 'fixture-answers.json' }
function Invoke-BoardAddType { throw 'ADDTYPE_TEMP' }
$result = Invoke-PhaseAnswersReady -Replace
if ($result.Status -cne 'fail' -or $result.Code -cne 'ADDTYPE_TEMP' -or $result.ExitCode -ne 20) { throw 'ANSWERS_MAPPED' }
`);
  });
}
