import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';

const git = promisify(execFile);
const snapshotFiles = ['native', 'entry', 'phases', 'network'].map(name => `install/windows/lib/${name}.ps1`)
  .concat(['install/messages-he.json', 'install/endpoints.txt', 'install/mozilla-roots.txt']);
// Stage before the second account exists. The controller protects this entire
// tree before allowing any worker request. Read blobs only at the job's commit.
export async function stageEvidenceSnapshot(directory, workspace, commit) {
  if (!workspace || !/^[a-f0-9]{40}$/.test(commit)) throw Error('CI_A2_EVIDENCE_PIN');
  const { stdout } = await git('git', ['-C', workspace, 'rev-parse', '--verify', 'HEAD']);
  if (stdout.trim() !== commit) throw Error('CI_A2_EVIDENCE_PIN');
  const state = path.join(directory, 'runner-evidence', 'CampaignBoard');
  const release = path.join(state, 'releases', commit);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  let manifest = `# commit ${commit}\n`;
  for (const file of snapshotFiles) {
    const { stdout: bytes } = await git('git', ['-C', workspace, 'show', `${commit}:${file}`], { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 });
    const target = path.join(release, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, bytes, { flag: 'wx' });
    manifest += `${hash(bytes)}  ${file}\n`;
  }
  await fs.writeFile(path.join(release, 'MANIFEST.sha256'), manifest, { flag: 'wx' });
  // No archive is consumed: Get-PhaseReleaseData validates this field's syntax.
  await fs.writeFile(path.join(state, 'current.json'), JSON.stringify({ commit, zipSha256: '0'.repeat(64), manifestSha256: hash(manifest) }), { flag: 'wx' });
}

// CI-only probes. Product libraries and installed records are never edited.
export const EVIDENCE_FUNCTIONS = Object.freeze([
  'Environment', 'CurrentRelease', 'LoadNative', 'LoadEntry', 'LoadPhases', 'LoadNetwork',
  'GetEntryRoot', 'ReadEntryJson', 'ValidatePointer',
  'TokenFacts', 'GetPhaseReleaseData', 'GetNetworkHosts', 'AddTypeTrivial', 'AddTypeNetworkProbe', 'AddTypeNative',
  'AddTypeTrivialShortTemp', 'AddTypeTrivialAsciiTemp', 'AddTypeViaProductHelper',
  'GetNetworkObservation', 'GetNetworkDecision', 'GetEntryOptionalField', 'GetBoardMessage', 'GetBoardErrorMessage', 'CreateScratch', 'CreatePrivateFile',
  'SetNetworkPrivateFile', 'WriteAllBytes', 'Move', 'CreateReplacement', 'SetReplacementPrivateFile',
  'WriteReplacementBytes', 'SetDestinationPrivateFile', 'Replace', 'WriteNetworkPrivateBytesFirst',
  'WriteNetworkPrivateBytesSecond', 'WriteNetworkPrivateBytesStateRoot', 'CopyNetworkRecords', 'SaveNetworkRecord',
  'SaveNetworkRecordSkippedObservation', 'SaveNetworkRecordSkippedDecision',
  'SkippedMutating', 'RemoveScratch', 'EvidenceProcess',
]);

// Treat the entire capture as untrusted, even though the producer also filters.
// Reconstruct accepted records; never forward stdout/stderr or exception text.
export function evidenceLines(stdout, phase, runner = false) {
  const lines = [];
  const suffix = runner ? ' runner=1' : '';
  const accept = line => {
    if (lines.length < 60) lines.push(line);
    else if (lines.length === 60) lines.push('@@ci a2-evidence truncated=1');
  };
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (/[\r\n]/.test(line)) continue;
    const compiler = /^@@ci a2-compiler step=([a-z-]+) fn=(AddTypeTrivial|AddTypeNetworkProbe|AddTypeNative) cs=(none|CS[0-9]{4}(?:,CS[0-9]{4}){0,4}) temp-writable=([01]) temp-ascii=([01]) temp-under-profile=([01])( runner=1)?$/.exec(line);
    if (compiler && compiler[1] === phase && (compiler[7] ?? '') === suffix) {
      accept(`@@ci a2-compiler step=${phase} fn=${compiler[2]} cs=${compiler[3]} temp-writable=${compiler[4]} temp-ascii=${compiler[5]} temp-under-profile=${compiler[6]}${suffix}`);
      continue;
    }
    const variant = /^@@ci a2-compiler step=([a-z-]+) fn=(AddTypeTrivialShortTemp|AddTypeTrivialAsciiTemp|AddTypeViaProductHelper) cs=(none|CS[0-9]{4}(?:,CS[0-9]{4}){0,4}) temp-writable=([01]) temp-ascii=([01]) temp-under-profile=([01]) ok=([01]) short-ascii=([01]) short-exists=([01])$/.exec(line);
    if (variant && variant[1] === phase && !runner) {
      accept(`@@ci a2-compiler step=${phase} fn=${variant[2]} cs=${variant[3]} temp-writable=${variant[4]} temp-ascii=${variant[5]} temp-under-profile=${variant[6]} ok=${variant[7]} short-ascii=${variant[8]} short-exists=${variant[9]}`);
      continue;
    }
    const facts = /^@@ci a2-evidence admin=([01]) elevated=([01]) default-owner=(user|admins|other)( runner=1)?$/.exec(line);
    if (facts && (facts[4] ?? '') === suffix) {
      accept(`@@ci a2-evidence admin=${facts[1]} elevated=${facts[2]} default-owner=${facts[3]}${suffix}`);
      continue;
    }
    const match = /^@@ci a2-evidence step=([a-z-]+) fn=([A-Za-z]+) ok=([01]) type=([A-Za-z0-9_.]{1,120}) hresult=(-?\d{1,10}) line=(\d{1,10}) file=(native|entry|phases|network|board|evidence|other)(?: fqid=([A-Za-z0-9_.,]{1,120}))?( runner=1)?$/.exec(line);
    if (!match || match[1] !== phase || !EVIDENCE_FUNCTIONS.includes(match[2]) || (match[9] ?? '') !== suffix) continue;
    const hresult = Number(match[5]), sourceLine = Number(match[6]);
    if (hresult < -2147483648 || hresult > 2147483647 || sourceLine > 2147483647) continue;
    accept(`@@ci a2-evidence step=${phase} fn=${match[2]} ok=${match[3]} type=${match[4]} hresult=${hresult} line=${sourceLine} file=${match[7]}${match[8] ? ` fqid=${match[8]}` : ''}${suffix}`);
  }
  return lines;
}

export function evidenceScript(products, node, commit) {
  const quote = value => "'" + value.replaceAll("'", "''") + "'";
  return String.raw`
param([string]$Phase, [switch]$Runner)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$OutputEncoding = New-Object Text.UTF8Encoding $false
if ($Phase -cnotin @(__PHASES__)) { exit 125 }
$suffix = if ($Runner) { ' runner=1' } else { '' }
function Write-Evidence([string]$Name, [bool]$Ok, $Record = $null) {
    if ($Name -cnotin @(__FUNCTIONS__)) { return }
    $type = 'none'; $hresult = 0; $sourceLine = 0; $fqid = ''; $file = 'other'
    if ($null -ne $Record) {
        $exception = $Record.Exception.GetBaseException()
        $candidate = $exception.GetType().FullName
        if ($candidate -cmatch '\A[A-Za-z0-9_.]{1,120}\z') { $type = $candidate }
        $hresult = [int]$exception.HResult
        $sourceLine = [int]$Record.InvocationInfo.ScriptLineNumber
        # Fixed basenames only; never expose the source directory.
        $basename = [IO.Path]::GetFileName($Record.InvocationInfo.ScriptName)
        switch -CaseSensitive ($basename) {
            'native.ps1' { $file = 'native' }
            'entry.ps1' { $file = 'entry' }
            'phases.ps1' { $file = 'phases' }
            'network.ps1' { $file = 'network' }
            'board.ps1' { $file = 'board' }
            'evidence.ps1' { $file = 'evidence' }
        }
        if ($Record.FullyQualifiedErrorId -cmatch '\A[A-Za-z0-9_.,]{1,120}\z') { $fqid = ' fqid=' + $Record.FullyQualifiedErrorId }
    }
    [Console]::WriteLine(('@@ci a2-evidence step=' + $Phase + ' fn=' + $Name + ' ok=' + [int]$Ok + ' type=' + $type + ' hresult=' + $hresult + ' line=' + $sourceLine + ' file=' + $file + $fqid + $suffix))
}
# Each call has its own catch. A missing prerequisite emits ok=0/none/0/0,
# so a dependency failure cannot masquerade as a successful empty observation.
function Test-Evidence([string]$Name, [scriptblock]$Body, [bool]$Ready = $true) {
    if (!$Ready) { Write-Evidence $Name $false; return $false }
    try { $null = & $Body; Write-Evidence $Name $true; return $true }
    catch { Write-Evidence $Name $false $_; return $false }
}
# Collect structured CodeDOM error numbers on 5.1 and diagnostic numbers on 7.
# Error text is inspected locally only; it is never copied into a public record.
function Get-CompilerNumbers($Records) {
    $numbers = @()
    foreach ($record in $Records) {
        $candidates = @($record.TargetObject.ErrorNumber)
        foreach ($errorItem in @($record.Exception.Errors)) { $candidates += $errorItem.ErrorNumber }
        foreach ($text in @($record.Exception.Message, $record.ErrorDetails.Message)) {
            foreach ($match in [regex]::Matches([string]$text, '\b(?:error|warning)\s+(CS[0-9]{4})\s*:')) { $candidates += $match.Groups[1].Value }
        }
        foreach ($candidate in $candidates) {
            if ($candidate -cmatch '\ACS[0-9]{4}\z' -and $candidate -cnotin $numbers -and $numbers.Count -lt 5) { $numbers += $candidate }
        }
    }
    if (!$numbers.Count) { return 'none' }
    return ($numbers -join ',')
}
function Test-CompilerEvidence([string]$Name, [scriptblock]$Body, [bool]$Ready = $true, [switch]$TempVariant, [int]$ShortAscii = 0, [int]$ShortExists = 0) {
    $compilerRecords = New-Object 'Collections.Generic.List[object]'
    # This child-scope wrapper preserves the product's exact C# source and
    # compiler defaults. The qualified cmdlet prevents recursive interception.
    function Add-Type {
        [CmdletBinding()]
        param([string]$TypeDefinition)
        $compileErrors = @()
        try { Microsoft.PowerShell.Utility\Add-Type -TypeDefinition $TypeDefinition -ErrorAction Stop -ErrorVariable +compileErrors 2>$null 3>$null }
        finally { foreach ($record in $compileErrors) { $compilerRecords.Add($record) } }
    }
    $ok = Test-Evidence $Name $Body $Ready
    $writable = 0; $ascii = 0; $underProfile = 0; $tempFile = $null
    try {
        $tempPath = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
        $ascii = [int]($tempPath -cmatch '\A[\x00-\x7f]+\z')
        $profilePath = [IO.Path]::GetFullPath([Environment]::GetFolderPath('UserProfile')).TrimEnd([char]92, [char]47)
        $underProfile = [int]($tempPath.StartsWith($profilePath + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase))
        $tempFile = Join-Path $tempPath ('.a2-compiler-' + [Guid]::NewGuid().ToString('N') + '.tmp')
        $stream = [IO.File]::Open($tempFile, 'CreateNew', 'Write', 'None')
        try { $stream.WriteByte(1) } finally { $stream.Dispose() }
        $writable = 1
    } catch {} finally { if ($tempFile) { try { [IO.File]::Delete($tempFile) } catch {} } }
    $cs = Get-CompilerNumbers $compilerRecords
    $variantFacts = if ($TempVariant) { ' ok=' + [int]$ok + ' short-ascii=' + $ShortAscii + ' short-exists=' + $ShortExists } else { '' }
    [Console]::WriteLine(('@@ci a2-compiler step=' + $Phase + ' fn=' + $Name + ' cs=' + $cs + ' temp-writable=' + $writable + ' temp-ascii=' + $ascii + ' temp-under-profile=' + $underProfile + $variantFacts + $suffix))
    return $ok
}
$ready = Test-Evidence 'Environment' {
    if ($Runner) {
        # Keep the runner profile and compiler TEMP. No user-writable state,
        # catalog, release pointer or code is consumed by the elevated process.
        $env:LOCALAPPDATA = Join-Path $PSScriptRoot 'runner-evidence'
    }
    foreach ($entry in @(Get-ChildItem Env:)) {
        if ($entry.Name -match '^CAMPAIGN_BOARD_|^(WSL_UTF8|WSLENV)$') { Remove-Item -LiteralPath ('Env:' + $entry.Name) }
    }
    $env:CAMPAIGN_BOARD_CI_RUNNER = '1'
    if ($Phase -cin @(__TEST_PHASES__)) { $env:CAMPAIGN_BOARD_TEST = '1' }
    if ($Phase -ceq 'bootstrap') {
        $env:CAMPAIGN_BOARD_CURL_EXE = __NODE__
        $env:CAMPAIGN_BOARD_CURL_PREFIX = (Join-Path $PSScriptRoot 'fake-curl.mjs').Replace([char]92, [char]47)
    }
}
$releaseReady = Test-Evidence 'CurrentRelease' {
    $script:initialState = Join-Path $env:LOCALAPPDATA 'CampaignBoard'
    if ($Runner) { $current = [pscustomobject]@{ commit = __COMMIT__ } }
    else { $current = Get-Content -LiteralPath (Join-Path $initialState 'current.json') -Raw -Encoding UTF8 | ConvertFrom-Json }
    if ($current.commit -cnotmatch '\A[0-9a-fA-F]{40}\z') { throw 'ENTRY_STATE' }
    $script:library = Join-Path (Join-Path (Join-Path $initialState 'releases') $current.commit) 'install/windows/lib'
} $ready
# Dot-source in this script's scope, in exactly board.ps1's order. Dot-sourcing
# inside Test-Evidence would discard the loaded functions when it returns.
$loaded = $releaseReady
foreach ($item in @(@('LoadNative', 'native.ps1'), @('LoadEntry', 'entry.ps1'), @('LoadPhases', 'phases.ps1'), @('LoadNetwork', 'network.ps1'))) {
    if (!$releaseReady) { Write-Evidence $item[0] $false; continue }
    try { . (Join-Path $library $item[1]); Write-Evidence $item[0] $true }
    catch { $loaded = $false; Write-Evidence $item[0] $false $_ }
}
$rootReady = Test-Evidence 'GetEntryRoot' { $script:stateRoot = Get-EntryRoot } $loaded
$pointerReady = Test-Evidence 'ReadEntryJson' { $script:pointer = Read-EntryJson (Join-Path $stateRoot 'current.json') } $rootReady
$null = Test-Evidence 'ValidatePointer' {
    if (!$pointer -or $pointer.commit -cnotmatch '\A[0-9a-fA-F]{40}\z' -or $pointer.zipSha256 -cnotmatch '\A[0-9a-f]{64}\z' -or
        (Get-EntryOptionalField $pointer 'manifestSha256') -cnotmatch '\A[0-9a-f]{64}\z') { throw 'ENTRY_STATE' }
} $pointerReady
$null = Test-Evidence 'TokenFacts' {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $ownerFile = Join-Path $stateRoot ('.a2-evidence-owner-' + [Guid]::NewGuid().ToString('N'))
    try {
        $stream = [IO.File]::Open($ownerFile, 'CreateNew', 'Write', 'None'); $stream.Dispose()
        $owner = (Get-Acl -LiteralPath $ownerFile).GetOwner([Security.Principal.SecurityIdentifier]).Value
        $kind = if ($owner -ceq $identity.User.Value) { 'user' } elseif ($owner -ceq 'S-1-5-32-544') { 'admins' } else { 'other' }
        # Claims includes enabled AND deny-only groups on .NET Framework.
        # IsInRole is true only for enabled Administrators membership: together
        # these distinguish a standard user, filtered admin and elevated admin.
        $admin = @($identity.Claims | Where-Object {
            $_.Type -ceq [Security.Claims.ClaimTypes]::GroupSid -or $_.Type -ceq [Security.Claims.ClaimTypes]::DenyOnlySid
        } | ForEach-Object { $_.Value }) -contains 'S-1-5-32-544'
        $principal = New-Object Security.Principal.WindowsPrincipal $identity
        $elevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        [Console]::WriteLine(('@@ci a2-evidence admin=' + [int]$admin + ' elevated=' + [int]$elevated + ' default-owner=' + $kind + $suffix))
    } finally { $identity.Dispose(); if ([IO.File]::Exists($ownerFile)) { [IO.File]::Delete($ownerFile) } }
} $rootReady
# Independent compilations also run for failures outside the network phase.
$null = Test-CompilerEvidence 'AddTypeTrivial' { Add-Type -TypeDefinition 'public static class A2CompilerTrivial { public static int Value = 1; }' }
# User-only comparisons. Each type has a distinct name so a previously loaded
# type cannot turn a later compiler attempt into a cache hit.
if (!$Runner) {
    $shortTemp = $null; $shortAscii = 0; $shortExists = 0; $fso = $null; $folder = $null
    try {
        $fso = New-Object -ComObject Scripting.FileSystemObject
        $folder = $fso.GetFolder($env:TEMP)
        $shortTemp = [string]$folder.ShortPath
        $shortAscii = [int]($shortTemp -cmatch '\A[\x00-\x7f]+\z')
        $shortExists = [int][IO.Directory]::Exists($shortTemp)
    } catch {} finally {
        foreach ($com in @($folder, $fso)) {
            if ($null -ne $com) { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($com) }
        }
    }
    $originalTemp = $env:TEMP; $originalTmp = $env:TMP
    try {
        if ($shortAscii -and $shortExists) { $env:TEMP = $shortTemp; $env:TMP = $shortTemp }
        $null = Test-CompilerEvidence 'AddTypeTrivialShortTemp' {
            Add-Type -TypeDefinition 'public static class A2CompilerShortTemp { public static int Value = 1; }'
        } ([bool]($shortAscii -and $shortExists)) -TempVariant -ShortAscii $shortAscii -ShortExists $shortExists
    } finally { $env:TEMP = $originalTemp; $env:TMP = $originalTmp }
    $asciiScratch = $null; $asciiReady = $false
    try {
        try {
            # The controller grants this account write access only to shared.
            $candidate = Join-Path (Join-Path $PSScriptRoot 'shared') ('a2-compiler-' + [Guid]::NewGuid().ToString('N'))
            if ($candidate -cnotmatch '\A[\x00-\x7f]+\z') { throw 'SCRATCH' }
            $fso = New-Object -ComObject Scripting.FileSystemObject
            try {
                $folder = $fso.CreateFolder($candidate)
                [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($folder)
                $asciiScratch = $candidate
            } finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($fso) }
            $env:TEMP = $asciiScratch; $env:TMP = $asciiScratch; $asciiReady = $true
        } catch {}
        $null = Test-CompilerEvidence 'AddTypeTrivialAsciiTemp' {
            Add-Type -TypeDefinition 'public static class A2CompilerAsciiTemp { public static int Value = 1; }'
        } $asciiReady -TempVariant -ShortAscii $shortAscii -ShortExists $shortExists
    } finally {
        $env:TEMP = $originalTemp; $env:TMP = $originalTmp
        if ($asciiScratch) {
            try {
                $item = Get-Item -LiteralPath $asciiScratch -Force
                if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'SCRATCH' }
                foreach ($file in @(Get-ChildItem -LiteralPath $asciiScratch -Force)) {
                    if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'SCRATCH' }
                    [IO.File]::Delete($file.FullName)
                }
                [IO.Directory]::Delete($asciiScratch, $false)
            } catch {}
        }
    }
    $null = Test-CompilerEvidence 'AddTypeViaProductHelper' {
        Invoke-BoardAddType -TypeDefinition 'public static class A2CompilerProductHelper { public static int Value = 1; }'
    } $loaded -TempVariant -ShortAscii $shortAscii -ShortExists $shortExists
}
$probeReady = Test-CompilerEvidence 'AddTypeNetworkProbe' { Initialize-NetworkProbe } $loaded
$null = Test-CompilerEvidence 'AddTypeNative' { Initialize-NativeJob } $loaded
$dataReady = Test-Evidence 'GetPhaseReleaseData' {
    $script:releaseData = Get-PhaseReleaseData @('install/endpoints.txt', 'install/mozilla-roots.txt')
} $loaded
if ($Phase -cne 'network') {
    # Do not repeat installs, WSL ownership changes or application launches.
    Write-Evidence 'SkippedMutating' $true
    exit 0
}
$null = Test-Evidence 'GetNetworkHosts' { $null = Get-NetworkHosts $releaseData.Files['install/endpoints.txt'].Bytes } $dataReady
$observed = Test-Evidence 'GetNetworkObservation' { $script:observation = @(Get-NetworkObservation $releaseData) } ($dataReady -and $probeReady)
$decided = Test-Evidence 'GetNetworkDecision' { $script:decision = Get-NetworkDecision $observation } $observed
$hostsReady = Test-Evidence 'GetEntryOptionalField' { $script:completionHosts = [string](Get-EntryOptionalField $decision 'Hosts') } $decided
$null = Test-Evidence 'GetBoardMessage' { $null = Get-BoardMessage $decision.Code @{ hosts = $completionHosts; folder = '' } } $hostsReady
$null = Test-Evidence 'GetBoardErrorMessage' { $null = Get-BoardMessage 'ENTRY_STATE' @{} } $loaded
$null = Test-Evidence 'WriteNetworkPrivateBytesStateRoot' {
    $testFile = Join-Path $stateRoot ('.a2-evidence-TEST-' + [Guid]::NewGuid().ToString('N') + '.bin')
    try { Write-NetworkPrivateBytes $testFile ([byte[]]@(1)) }
    finally { if ([IO.File]::Exists($testFile)) { [IO.File]::Delete($testFile) } }
} $rootReady
$scratchReady = Test-Evidence 'CreateScratch' {
    $script:scratch = Join-Path $stateRoot ('a2-evidence-test-' + [Guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($scratch)
    $script:first = Join-Path $scratch 'first.tmp'; $script:target = Join-Path $scratch 'test.bin'
    $script:second = Join-Path $scratch 'second.tmp'; $script:whole = Join-Path $scratch 'whole.bin'
} $rootReady
try {
    $created = Test-Evidence 'CreatePrivateFile' { $stream = [IO.File]::Open($first, 'CreateNew', 'Write', 'None'); $stream.Dispose() } $scratchReady
    $null = Test-Evidence 'SetNetworkPrivateFile' { Set-NetworkPrivateFile $first -NewFile } $created
    $written = Test-Evidence 'WriteAllBytes' { [IO.File]::WriteAllBytes($first, [byte[]]@(1, 2, 3)) } $created
    $moved = Test-Evidence 'Move' { [IO.File]::Move($first, $target) } $written
    $createdSecond = Test-Evidence 'CreateReplacement' { $stream = [IO.File]::Open($second, 'CreateNew', 'Write', 'None'); $stream.Dispose() } $scratchReady
    $null = Test-Evidence 'SetReplacementPrivateFile' { Set-NetworkPrivateFile $second -NewFile } $createdSecond
    $writtenSecond = Test-Evidence 'WriteReplacementBytes' { [IO.File]::WriteAllBytes($second, [byte[]]@(4, 5, 6)) } $createdSecond
    $null = Test-Evidence 'SetDestinationPrivateFile' { Set-NetworkPrivateFile $target } $moved
    $null = Test-Evidence 'Replace' { [IO.File]::Replace($second, $target, [NullString]::Value) } ($moved -and $writtenSecond)
    $firstWrite = Test-Evidence 'WriteNetworkPrivateBytesFirst' { Write-NetworkPrivateBytes $whole ([byte[]]@(1)) } $scratchReady
    $null = Test-Evidence 'WriteNetworkPrivateBytesSecond' { Write-NetworkPrivateBytes $whole ([byte[]]@(2)) } $firstWrite
    $copied = Test-Evidence 'CopyNetworkRecords' {
        $script:recordScratch = Join-Path $scratch 'records'
        [void][IO.Directory]::CreateDirectory($recordScratch)
        foreach ($name in @('network.json', 'filter.pem')) {
            $source = Join-Path $stateRoot $name
            if ([IO.File]::Exists($source)) { [IO.File]::Copy($source, (Join-Path $recordScratch $name), $false) }
        }
    } $scratchReady
    if (!$observed) { Write-Evidence 'SaveNetworkRecordSkippedObservation' $false }
    elseif (!$decided -or $decision.ExitCode -ne 0) { Write-Evidence 'SaveNetworkRecordSkippedDecision' $false }
    else {
        $null = Test-Evidence 'SaveNetworkRecord' {
            # A child scope redirects ONLY this call. No product file, environment
            # hook or globally installed function is changed. It cannot fall back
            # to the real root, even if the scratch directory is inaccessible.
            function Get-EntryRoot { return $recordScratch }
            if ((Get-EntryRoot) -cne $recordScratch -or !$recordScratch) { throw 'SCRATCH' }
            Save-NetworkRecord $observation
        } $copied
    }
} finally {
    $null = Test-Evidence 'RemoveScratch' { [IO.Directory]::Delete($scratch, $true) } $scratchReady
}
exit 0
`.replace('__PHASES__', Object.keys(products).map(quote).join(', '))
    .replace('__FUNCTIONS__', EVIDENCE_FUNCTIONS.map(quote).join(', '))
    .replace('__TEST_PHASES__', Object.entries(products).filter(([, kind]) => kind !== 'board').map(([phase]) => quote(phase)).join(', '))
    .replace('__NODE__', quote(node))
    .replace('__COMMIT__', quote(commit));
}
