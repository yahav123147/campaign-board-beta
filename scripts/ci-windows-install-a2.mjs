// Job A2: fixed requests, one in-memory credential, a separate Windows profile.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  refusal, runInstallation, productCommand, productEnvironment, assertProductEnvironment,
  createCapture, stageBootstrap, fakeCurlSource, parseBootstrapTokens, verifyWslConf, doctorWithoutLogin,
  WORKER_TIMEOUT_MS, doctorAllPass, standInLoginCommand, SHORTCUT_CHECK, ANSWERS, BOARD_MARKER, probeBoard,
} from './ci-windows-install.mjs';
import { scripts as probeScripts } from './ci-windows-a2-probe.mjs';
import { evidenceScript, evidenceLines, stageEvidenceSnapshot } from './ci-windows-a2-evidence.mjs';

const MINUTE = 60000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const ps = value => "'" + value.replaceAll("'", "''") + "'";
const ensure = (condition, code = 'CI_A2_FAILED') => { if (!condition) throw new Error(code); };
const full = (pattern, value) => typeof value === 'string' && !/[\r\n]/.test(value) && pattern.test(value);
const PRODUCTS = Object.freeze({ bootstrap: 'bootstrap', network: 'board', 'enable-wsl': 'board', distro: 'board', source: 'board',
  'linux-name': 'phase', 'claude-status': 'phase', 'answers-ready': 'board', shortcut: 'board',
  ...Object.fromEntries(Object.keys(WORKER_TIMEOUT_MS).map(step => [step, 'board'])) });
const NAMED = new Set(['claude-status', 'shortcut']);
const REQUESTS = Object.freeze(Object.fromEntries(Object.entries(PRODUCTS).flatMap(([step, kind]) =>
  Object.hasOwn(WORKER_TIMEOUT_MS, step)
    ? ['start', 'wait'].map(operation => [`${operation}-${step}`, { kind, step, operation }])
    : [[step, { kind, step, operation: '' }]])));
export const A2_STEPS = Object.freeze([...Object.keys(REQUESTS),
  ...Object.keys(PRODUCTS).flatMap(step => [`evidence-${step}`, `runner-evidence-${step}`]), 'identity', 'stage-bootstrap', 'runner-install', 'runner-export', 'import', 'record-distro',
  'seed-original', 'seed-wslconf', 'linux-user', 'check-wslconf', 'answers', 'answers-gone', 'doctor-log', 'native-desktop', 'check-shortcut',
  'launch-gate', 'stand-in-login', 'launch-start', 'launch-status', 'launch-evidence', 'fetch-board', 'stop-board', 'cleanup']);
export function requestLine(id, step, timeoutMs) {
  ensure(Number.isSafeInteger(id) && id > 0 && id <= 10000 && A2_STEPS.includes(step)
    && Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60 * MINUTE, 'CI_A2_REQUEST');
  return `${id} ${step} ${timeoutMs}\n`;
}
function validateConfig({ repository, commit, node }) {
  ensure(full(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/, repository) && !['.', '..'].includes(repository.split('/')[1]));
  ensure(full(/^[a-f0-9]{40}$/, commit));
  // Bootstrap's fake curl contract already requires ASCII tokens with no spaces.
  ensure(full(/^[A-Za-z]:[\/][A-Za-z0-9._:/=@+,-]+$/, node));
}

// Immutable scripts are installed before the controller starts. Requests cannot
// supply command text, paths, environment, credentials or even a Linux username.
export function a2Scripts(config) {
  validateConfig(config);
  const common = probeScripts()['common.ps1'] + String.raw`
# PID files belong to the second account; never trust them as admin kill targets.
function Stop-A2Worker([string]$PidFile, [string]$OwnerSid, [datetime]$Started) {
    try { [IO.File]::WriteAllText($PidFile + '.cancel', '') } catch {}
    $result = 'absent'
    try {
        if (![IO.File]::Exists($PidFile)) { return }
        $result = 'skipped'
        $workerId = 0
        if (![int]::TryParse([IO.File]::ReadAllText($PidFile), [ref]$workerId) -or $workerId -le 0) { return }
        $process = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $workerId) -OperationTimeoutSec 5
        if (!$process -or $process.Name -ine 'powershell.exe' -or $process.CreationDate.ToUniversalTime() -lt $Started) { return }
        $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid -OperationTimeoutSec 5
        if ($owner.ReturnValue -ne 0 -or !$OwnerSid -or $owner.Sid -cne $OwnerSid) { return }
        Stop-Tree $workerId
        $result = 'stopped'
    } catch { $result = 'skipped' }
    finally {
        try { [IO.File]::WriteAllText($PidFile + '.stop', $result) } catch {}
        try { Remove-Item -LiteralPath $PidFile -Force -ErrorAction Stop } catch {}
    }
}
`;

  const productCases = Object.entries(REQUESTS).map(([request, { step, kind, operation }]) => {
    const args = step === 'source' ? [config.repository, config.commit] : NAMED.has(step) ? ['a2_linux_name'] : [];
    const command = productCommand(kind, operation || step, operation ? [step] : args).command;
    return `    ${ps(request)} {
        $env:CAMPAIGN_BOARD_CI_RUNNER = '1'
        ${['bootstrap', 'phase'].includes(kind) ? "$env:CAMPAIGN_BOARD_TEST = '1'" : ''}
        ${kind === 'bootstrap' ? `$env:CAMPAIGN_BOARD_CURL_EXE = ${ps(config.node)}; $env:CAMPAIGN_BOARD_CURL_PREFIX = (Join-Path $PSScriptRoot 'fake-curl.mjs').Replace([char]92, [char]47)` : ''}
        $command = ${ps(command)}
        ${NAMED.has(step) ? "$command = $command.Replace('a2_linux_name', (Linux-Name))" : ''}
        $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
        & $powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand $encoded
        exit $LASTEXITCODE
    }`;
  }).join('\n');
  const evidenceCases = Object.keys(PRODUCTS).map(step => `    ${ps('evidence-' + step)} {
        & (Join-Path $PSScriptRoot 'evidence.ps1') -Phase ${ps(step)}
        exit $LASTEXITCODE
    }`).join('\n');
  const worker = String.raw`
param([string]$Step, [string]$Id)
. (Join-Path $PSScriptRoot 'common.ps1')
if ($Id -cnotmatch '\A[1-9][0-9]{0,4}\z') { exit 125 }
$shared = Join-Path $PSScriptRoot 'shared'
$log = Join-Path $shared $Id
[IO.File]::WriteAllText($log + '.pid', [string]$PID)
try {
if ([IO.File]::Exists($log + '.pid.cancel')) { exit 124 }
$account = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'account.json') -Raw | ConvertFrom-Json
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($identity.User.Value -cne $account.sid) { throw 'IDENTITY' }
# Resolve profile values from the loaded account, not secondary-logon's
# inherited runner environment. Do this before any product or compiler runs.
$profileKey = Get-Item -LiteralPath ('HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\' + $identity.User.Value)
$profile = [Environment]::ExpandEnvironmentVariables($profileKey.GetValue('ProfileImagePath', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames))
$username = -join @([char]1491, [char]1504, [char]1492, [char]32, [char]1499, [char]1492, [char]1503)
if ([Environment]::UserName -cne $username -or !$profile -or !$profile.Contains($username) -or $profile -cnotmatch '\A[A-Za-z]:\\') { throw 'PROFILE' }
$profile = [IO.Path]::GetFullPath($profile).TrimEnd([char]92)
$env:USERPROFILE = $profile; $env:USERNAME = $username
$env:HOMEDRIVE = [IO.Path]::GetPathRoot($profile).TrimEnd([char]92)
$env:HOMEPATH = $profile.Substring($env:HOMEDRIVE.Length)
$shellFolders = Get-Item -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders'
$local = [Environment]::ExpandEnvironmentVariables($shellFolders.GetValue('Local AppData', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames))
$appData = [Environment]::ExpandEnvironmentVariables($shellFolders.GetValue('AppData', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames))
function Under-Profile([string]$Value) {
    return ($Value -and $Value -notmatch '%' -and [IO.Path]::IsPathRooted($Value) -and [IO.Path]::GetFullPath($Value).StartsWith($profile + '\', [StringComparison]::OrdinalIgnoreCase))
}
if (!(Under-Profile $local) -or !(Under-Profile $appData) -or ![IO.Directory]::Exists($profile) -or ![IO.Directory]::Exists($local)) { throw 'PROFILE' }
$env:LOCALAPPDATA = $local; $env:APPDATA = $appData
$userEnvironment = Get-Item -LiteralPath 'HKCU:\Environment'
foreach ($name in @('TEMP', 'TMP')) {
    $raw = $userEnvironment.GetValue($name, (Join-Path $local 'Temp'), [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $value = [Environment]::ExpandEnvironmentVariables($raw)
    if (!(Under-Profile $value)) { throw 'PROFILE' }
    [Environment]::SetEnvironmentVariable($name, $value, 'Process')
    [void][IO.Directory]::CreateDirectory($value)
}
$tempUser = [int]((Under-Profile $env:TEMP) -and (Under-Profile $env:TMP))
foreach ($entry in @(Get-ChildItem Env:)) {
    if ($entry.Name -match '^CAMPAIGN_BOARD_|^(WSL_UTF8|WSLENV)$') { Remove-Item -LiteralPath ('Env:' + $entry.Name) }
}
$env:CAMPAIGN_BOARD_CI_RUNNER = '1'
$state = Join-Path $local 'CampaignBoard'
$wsl = Join-Path ([Environment]::SystemDirectory) 'wsl.exe'
$powershell = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
$utf8 = New-Object Text.UTF8Encoding $false
[Console]::OutputEncoding = $utf8
function Linux-Name {
    $name = (Get-Content -LiteralPath (Join-Path $state 'linux-user.json') -Raw -Encoding UTF8 | ConvertFrom-Json).name
    if ($name -cnotmatch '\A[a-z_][a-z0-9_-]{0,31}\z') { throw 'LINUX_NAME' }
    return $name
}
function Registered {
    $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
    if (!(Test-Path -LiteralPath $key)) { return $false }
    return [bool](@(Get-ChildItem -LiteralPath $key | Get-ItemProperty | Where-Object { $_.DistributionName -ceq 'Ubuntu-24.04' }).Count)
}
function Wsl([string[]]$Arguments, [int]$Seconds = 120) {
    $code = Invoke-NativeProbe $wsl $Arguments ($log + '.native') $Seconds $null
    if ($code -ne 0) { throw 'WSL_FAILED' }
    return [IO.File]::ReadAllText($log + '.native.stdout', $utf8)
}
function Shell([string]$Name, [string]$Script) {
    return (Wsl @('-d', 'Ubuntu-24.04', '-u', $Name, '--exec', '/usr/bin/env', '-i', '/usr/bin/bash', '--norc', '-c', $Script))
}
function Desktop {
    [void][IO.Directory]::CreateDirectory((Join-Path $profile 'Desktop'))
    $desktop = [Environment]::GetFolderPath('Desktop')
    if ($desktop -ine (Join-Path $profile 'Desktop')) { throw 'DESKTOP' }
}
function Shortcut {
__SHORTCUT__
    Desktop
    $nameText = Get-BoardMessage 'SHORTCUT_NAME'
    if ([IO.Path]::GetFileName($record.Path) -cne ($nameText + '.lnk')) { throw 'SHORTCUT_NAME' }
    return $link
}
function Board-Alive {
    $record = Get-Content -LiteralPath (Join-Path $shared 'board-process.json') -Raw | ConvertFrom-Json
    $p = Get-Process -Id $record.pid -ErrorAction Stop
    if ($p.StartTime.ToUniversalTime().Ticks -ne $record.ticks -or $p.HasExited) { throw 'LAUNCH_EXITED' }
    return $p
}
function Fetch([int]$Port) {
    try {
        $response = Invoke-WebRequest -Uri ('http://127.0.0.1:' + $Port + '/') -UseBasicParsing -TimeoutSec 2 -MaximumRedirection 0
        return ($response.StatusCode -eq 200 -and $response.Content.Contains('__BOARD_MARKER__') -and $response.Content.Contains('--font-heebo') -and $response.Content.Contains('/_next/'))
    } catch { return $false }
}
switch -CaseSensitive ($Step) {
__PRODUCTS__
__EVIDENCE__
    'identity' { if (Registered) { throw 'DISTRO_PREEXISTING' }; [Console]::Write(('1 ' + $tempUser)) }
    'stage-bootstrap' {
        [void][IO.Directory]::CreateDirectory($state)
        [IO.File]::Copy((Join-Path $PSScriptRoot 'bootstrap.ps1'), (Join-Path $state 'bootstrap.ps1'), $false)
    }
    'import' {
        if (Registered) { throw 'DISTRO_PREEXISTING' }
        $destination = Join-Path $local 'A2Install\Ubuntu-24.04'
        [void][IO.Directory]::CreateDirectory($destination)
        # Record the attempt after absence, including a partial registration.
        [IO.File]::WriteAllText((Join-Path $shared 'user-owned'), '1')
        $null = Wsl @('--import', 'Ubuntu-24.04', $destination, (Join-Path $PSScriptRoot 'ubuntu.tar'), '--version', '2') 450
        $null = Wsl @('-d', 'Ubuntu-24.04', '-u', 'root', '--', '/usr/bin/true') 90
    }
    'record-distro' { if (!(Registered) -or ![IO.File]::Exists((Join-Path $shared 'user-owned'))) { throw 'OWNERSHIP' } }
    'seed-original' { [Console]::Write((Shell 'root' 'if [ -f /etc/wsl.conf ]; then base64 -w0 /etc/wsl.conf; fi')) }
    'seed-wslconf' { $null = Shell 'root' 'printf ''# Job A preserves this comment byte-for-byte\n[automount]\nenabled=true\n'' >> /etc/wsl.conf' }
    'linux-user' { [Console]::Write((Linux-Name)) }
    'check-wslconf' { [Console]::Write((Shell 'root' 'base64 -w0 /etc/wsl.conf')) }
    'answers' { [IO.File]::WriteAllText((Join-Path $state 'answers.json'), ('__ANSWERS__' + [char]10), $utf8) }
    'answers-gone' { if ([IO.File]::Exists((Join-Path $state 'answers.json'))) { throw 'ANSWERS_LEFT' } }
    'doctor-log' { [Console]::Write((Shell (Linux-Name) 'account=$(/usr/bin/id -un); home=$(/usr/bin/getent passwd "$account" | /usr/bin/cut -d: -f6); log="$home/.campaign-board/logs/doctor.log"; if [ -f "$log" ]; then /usr/bin/cat "$log"; fi')) }
    'native-desktop' { Desktop }
    'check-shortcut' { $null = Shortcut }
    'stand-in-login' { $null = Shell (Linux-Name) '__STAND_IN__' }
    'launch-gate' {
        $link = Shortcut
        $current = Get-Content -LiteralPath (Join-Path $state 'current.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        $catalog = Get-Content -LiteralPath (Join-Path (Join-Path (Join-Path $state 'releases') $current.commit) 'install/messages-he.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        $p = Start-Process -FilePath $link.TargetPath -ArgumentList $link.Arguments -WorkingDirectory $link.WorkingDirectory -WindowStyle Hidden -RedirectStandardOutput ($log + '.board.stdout') -RedirectStandardError ($log + '.board.stderr') -PassThru
        $null = $p.Handle
        try {
            if (!$p.WaitForExit(300000)) { throw 'LAUNCH_TIMEOUT' }
            $p.WaitForExit()
            $text = [IO.File]::ReadAllText($log + '.board.stdout', $utf8)
            if ($p.ExitCode -ne 20 -or !$catalog.'launcher.doctor' -or !$text.Contains($catalog.'launcher.doctor')) { throw 'LAUNCH_GATE' }
            # Probe in this logon session. Even a non-board HTTP answer is red.
            foreach ($port in 4310..4319) {
                $answered = $false
                try { $null = Invoke-WebRequest -Uri ('http://127.0.0.1:' + $port + '/') -UseBasicParsing -TimeoutSec 2 -MaximumRedirection 0; $answered = $true }
                catch { if ($_.Exception.Response) { $answered = $true } }
                if ($answered) { throw 'PORT_ANSWERED' }
            }
            [Console]::Write('20 1 0')
        } finally { if (!$p.HasExited) { Stop-Tree $p.Id }; $p.Dispose() }
    }
    'launch-start' {
        $link = Shortcut
        $p = Start-Process -FilePath $link.TargetPath -ArgumentList $link.Arguments -WorkingDirectory $link.WorkingDirectory -WindowStyle Hidden -RedirectStandardOutput (Join-Path $shared 'board.stdout') -RedirectStandardError (Join-Path $shared 'board.stderr') -PassThru
        $null = $p.Handle
        Save-Result (Join-Path $shared 'board-process.json') @{ pid = $p.Id; ticks = $p.StartTime.ToUniversalTime().Ticks }
        if ($p.HasExited) { throw 'LAUNCH_EXITED' }
        $p.Dispose()
    }
    'launch-status' { $null = Board-Alive }
    'launch-evidence' {
        $current = Get-Content -LiteralPath (Join-Path $state 'current.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        $catalog = Get-Content -LiteralPath (Join-Path (Join-Path (Join-Path $state 'releases') $current.commit) 'install/messages-he.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        $keys = @('doctor', 'timeout', 'failed', 'ports', 'already_starting', 'win.opened', 'win.url', 'win.keep_open')
        $watch = [Diagnostics.Stopwatch]::StartNew()
        do {
            $text = [IO.File]::ReadAllText((Join-Path $shared 'board.stdout'), $utf8)
            $flags = @($keys | ForEach-Object {
                $message = $catalog.('launcher.' + $_)
                if (!$message -or !$message.Split('{')[0]) { throw 'CATALOG' }
                [int]$text.Contains($message.Split('{')[0])
            })
            if ($flags[5] -or $flags[6]) { break }
            try { $null = Board-Alive } catch { break }
            Start-Sleep -Milliseconds 500
        } while ($watch.Elapsed.TotalSeconds -lt 15)
        [Console]::Write(($flags -join ' '))
    }
    'fetch-board' {
        $watch = [Diagnostics.Stopwatch]::StartNew(); $found = 0
        while ($watch.Elapsed.TotalSeconds -lt 300 -and !$found) {
            $null = Board-Alive
            foreach ($port in 4310..4319) { if (Fetch $port) { $found = $port; break } }
            if (!$found) { Start-Sleep -Milliseconds 500 }
        }
        $null = Board-Alive
        if (!$found -or !(Fetch $found)) { throw 'HTTP_UNSTABLE' }
        $null = Board-Alive
        [Console]::Write([string]$found)
    }
    'stop-board' {
        $p = Board-Alive
        $kill = Invoke-NativeProbe (Join-Path ([Environment]::SystemDirectory) 'taskkill.exe') @('/PID', ([string]$p.Id), '/T', '/F') ($log + '.kill') 10 $null
        $watch = [Diagnostics.Stopwatch]::StartNew(); $answered = $false
        do {
            $answered = $false
            foreach ($port in 4310..4319) {
                if ($watch.Elapsed.TotalSeconds -ge 30) { break }
                try { $null = Invoke-WebRequest -Uri ('http://127.0.0.1:' + $port + '/') -UseBasicParsing -TimeoutSec 1 -MaximumRedirection 0; $answered = $true }
                catch { if ($_.Exception.Response) { $answered = $true } }
            }
            if (!$answered) { break }
            Start-Sleep -Milliseconds 500
        } while ($watch.Elapsed.TotalSeconds -lt 30)
        [Console]::Write(([string]$kill + ' ' + [string][int]$answered))
    }
    'cleanup' {
        if ([IO.File]::Exists((Join-Path $shared 'board-process.json'))) {
            try { $p = Board-Alive; Stop-Tree $p.Id } catch {}
        }
        if ([IO.File]::Exists((Join-Path $shared 'user-owned'))) { $null = Wsl @('--terminate', 'Ubuntu-24.04') 30 }
    }
    default { throw 'REQUEST' }
}
exit 0
} catch {
    $codes = @{ IDENTITY = 101; PROFILE = 102; DESKTOP = 103; WSL_FAILED = 104; LAUNCH_GATE = 105; PORT_ANSWERED = 106; HTTP_UNSTABLE = 107; LINUX_NAME = 108; LAUNCH_EXITED = 109; LAUNCH_TIMEOUT = 110; DISTRO_PREEXISTING = 111; OWNERSHIP = 112; SHORTCUT_NAME = 113; CATALOG = 114; REQUEST = 115; CI_SHORTCUT_PATH = 116; CI_SHORTCUT_TARGET = 117; ANSWERS_LEFT = 118 }
    $code = $codes[$_.Exception.Message]
    if ($null -ne $code) { exit $code }
    exit 125
}
finally { Remove-Item -LiteralPath ($log + '.pid') -Force -ErrorAction SilentlyContinue }
`.replace('__PRODUCTS__', productCases).replace('__EVIDENCE__', evidenceCases).replace('__SHORTCUT__', SHORTCUT_CHECK)
    .replace('__BOARD_MARKER__', BOARD_MARKER.replaceAll("'", "''"))
    .replace('__ANSWERS__', JSON.stringify(ANSWERS).replaceAll("'", "''"))
    .replace('__STAND_IN__', standInLoginCommand('board').at(-1).replaceAll("'", "''"));
  const controller = String.raw`
. (Join-Path $PSScriptRoot 'common.ps1')
$shared = Join-Path $PSScriptRoot 'shared'
$wsl = Join-Path ([Environment]::SystemDirectory) 'wsl.exe'
$powershell = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
$allowed = @(__STEPS__)
$watch = [Diagnostics.Stopwatch]::StartNew()
$credential = $null; $secure = $null; $runnerOwned = $false
function Run-User([string]$Step, [string]$Id, [int]$Milliseconds) {
    $started = [DateTime]::UtcNow
    $ownerSid = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'account.json') -Raw | ConvertFrom-Json).sid
    $state = [hashtable]::Synchronized(@{ Pid = 0 })
    $ps = [PowerShell]::Create()
    $body = {
    param($root, $shared, $powershell, $credential, $Step, $Id, $Milliseconds, $state, $ownerSid, $started)
    . (Join-Path $root 'common.ps1')
    $log = Join-Path $shared $Id
    $workerArgs = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $root 'worker.ps1'), '-Step', $Step, '-Id', $Id)
    $command = (@($workerArgs | ForEach-Object { Quote-Argument $_ }) -join ' ')
    $process = $null
    try {
        if ([IO.File]::Exists($log + '.pid.cancel')) { return 124 }
        $process = Start-Process -FilePath $powershell -ArgumentList $command -Credential $credential -LoadUserProfile -WorkingDirectory $shared -PassThru -RedirectStandardOutput ($log + '.stdout') -RedirectStandardError ($log + '.stderr')
        $null = $process.Handle
        $state.Pid = $process.Id
        if (!$process.WaitForExit($Milliseconds)) { Stop-Tree $process.Id; return 124 }
        $process.WaitForExit()
        if ($null -eq $process.ExitCode) { return 125 }
        return $process.ExitCode
    } catch { return 125 }
    finally {
        Stop-A2Worker ($log + '.pid') $ownerSid $started
        if ($process) { if (!$process.HasExited) { Stop-Tree $process.Id }; $process.Dispose() }
    }
    }
    [void]$ps.AddScript($body.ToString()).AddArgument($PSScriptRoot).AddArgument($shared).AddArgument($powershell).AddArgument($credential).AddArgument($Step).AddArgument($Id).AddArgument($Milliseconds).AddArgument($state).AddArgument($ownerSid).AddArgument($started)
    $async = $ps.BeginInvoke()
    if ($async.AsyncWaitHandle.WaitOne($Milliseconds + 1000)) {
        try {
            $values = @($ps.EndInvoke($async))
            if ($values.Count -ne 1) { return 125 }
            return [int]$values[0]
        } catch { return 125 } finally { $ps.Dispose() }
    }
    # A blocked Start-Process must not prevent credential-owned cleanup.
    [void]$ps.BeginStop($null, $null)
    Stop-A2Worker ((Join-Path $shared $Id) + '.pid') $ownerSid $started
    Stop-Tree $state.Pid
    return 124
}
function Runner-Registered {
    $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
    if (!(Test-Path -LiteralPath $key)) { return $false }
    return [bool](@(Get-ChildItem -LiteralPath $key | Get-ItemProperty | Where-Object { $_.DistributionName -ceq 'Ubuntu-24.04' }).Count)
}
try {
    if (Runner-Registered) { throw 'DISTRO_PREEXISTING' }
    $username = -join @([char]1491, [char]1504, [char]1492, [char]32, [char]1499, [char]1492, [char]1503)
    $secure = New-Object Security.SecureString
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    $bytes = New-Object byte[] 48
    $rng.GetBytes($bytes)
    foreach ($c in 'Aa9!'.ToCharArray()) { $secure.AppendChar($c) }
    foreach ($b in $bytes) { $secure.AppendChar([char](33 + ($b % 94))) }
    [Array]::Clear($bytes, 0, $bytes.Length); $rng.Dispose(); $secure.MakeReadOnly()
    $credential = New-Object Management.Automation.PSCredential (($env:COMPUTERNAME + '\' + $username), $secure)
    $user = New-LocalUser -Name $username -Password $credential.Password -AccountNeverExpires
    Save-Result (Join-Path $PSScriptRoot 'account.json') @{ sid = $user.SID.Value }
    # Only the runner/admins/SYSTEM can replace code or requests. The second
    # account may write capture/fixture files in shared, and its own profile.
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in @([Security.Principal.WindowsIdentity]::GetCurrent().User, (New-Object Security.Principal.SecurityIdentifier 'S-1-5-18'), (New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-544'))) {
        $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule ($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
    }
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule ($user.SID, 'ReadAndExecute', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
    Set-Acl -LiteralPath $PSScriptRoot -AclObject $acl
    $acl = Get-Acl -LiteralPath $shared
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule ($user.SID, 'Modify', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
    Set-Acl -LiteralPath $shared -AclObject $acl
    $users = Get-LocalGroup -SID 'S-1-5-32-545'
    try { Add-LocalGroupMember -Group $users -Member $user } catch { if ($_.FullyQualifiedErrorId -notlike 'MemberExists*') { throw } }
    foreach ($group in Get-LocalGroup) {
        $member = @(Get-LocalGroupMember -Group $group | Where-Object { $_.SID.Value -eq $user.SID.Value })
        if ($member.Count -and $group.SID.Value -ne 'S-1-5-32-545') { throw 'GROUP' }
    }
    $sequence = 0; $exported = $false
    $evidencePhase = ''; $evidenceUserDone = $false; $evidenceRunnerDone = $false
    while ($watch.Elapsed.TotalMinutes -lt 52) {
        if ([IO.File]::Exists((Join-Path $PSScriptRoot 'stop'))) { break }
        $request = Join-Path $PSScriptRoot 'request.txt'
        if (![IO.File]::Exists($request)) { Start-Sleep -Milliseconds 100; continue }
        $line = [IO.File]::ReadAllText($request)
        Remove-Item -LiteralPath $request -Force
        if ($line -cnotmatch '\A([1-9][0-9]{0,4}) ([a-z-]+) ([1-9][0-9]{0,6})\n\z') { throw 'REQUEST' }
        $id = $Matches[1]; $step = $Matches[2]; $milliseconds = [int]$Matches[3]
        if ([int]$id -gt 10000 -or [int]$id -ne ($sequence + 1) -or $step -cnotin $allowed -or $milliseconds -gt 3600000) { throw 'REQUEST' }
        $sequence++
        $milliseconds = [int][Math]::Min($milliseconds, [Math]::Max(1, 52 * 60000 - $watch.ElapsedMilliseconds))
        $code = 125
        if ($step.StartsWith('evidence-') -or $step.StartsWith('runner-evidence-')) {
            $isRunner = $step.StartsWith('runner-evidence-')
            $failedPhase = if ($isRunner) { $step.Substring(16) } else { $step.Substring(9) }
            if (!$evidencePhase) { $evidencePhase = $failedPhase }
            if ($failedPhase -cne $evidencePhase -or ($isRunner -and $evidenceRunnerDone) -or (!$isRunner -and $evidenceUserDone)) { throw 'REQUEST' }
            $milliseconds = [int][Math]::Min($milliseconds, 120000)
            if ($isRunner) {
                if (!$evidenceUserDone) { throw 'REQUEST' }
                $evidenceRunnerDone = $true
                $code = Invoke-NativeProbe $powershell @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $PSScriptRoot 'evidence.ps1'), '-Phase', $failedPhase, '-Runner') (Join-Path $shared $id) ([int][Math]::Max(1, [Math]::Floor($milliseconds / 1000))) $null
            } else {
                $evidenceUserDone = $true
                $code = Run-User $step $id $milliseconds
            }
        } elseif ($step -eq 'runner-install') {
            if (Runner-Registered) { throw 'DISTRO_PREEXISTING' }
            $runnerOwned = $true
            [IO.File]::WriteAllText((Join-Path $PSScriptRoot 'runner-owned'), '1')
            $code = Invoke-NativeProbe $wsl @('--install', '-d', 'Ubuntu-24.04', '--no-launch', '--web-download') (Join-Path $shared $id) ([int][Math]::Max(1, [Math]::Floor($milliseconds / 1000))) $null
        } elseif ($step -eq 'runner-export') {
            if (!$runnerOwned -or !(Runner-Registered)) { throw 'OWNERSHIP' }
            $temporary = Join-Path $PSScriptRoot 'ubuntu.tar.tmp'
            $code = Invoke-NativeProbe $wsl @('--export', 'Ubuntu-24.04', $temporary) (Join-Path $shared $id) ([int][Math]::Max(1, [Math]::Floor($milliseconds / 1000))) $null
            if ($code -eq 0) { [IO.File]::Move($temporary, (Join-Path $PSScriptRoot 'ubuntu.tar')); $exported = $true }
        } else {
            if ($step -eq 'import' -and !$exported) { throw 'EXPORT_REQUIRED' }
            $code = Run-User $step $id $milliseconds
        }
        $result = Join-Path $PSScriptRoot ($id + '.result')
        [IO.File]::WriteAllText($result + '.tmp', ([string]$code + [char]10))
        [IO.File]::Move($result + '.tmp', $result)
    }
} catch { exit 125 }
finally {
    # The credential remains in this process for per-user cleanup, even when
    # Node stops requesting work or a product step fails.
    $userCleanup = 125; $runnerCleanup = 0
    if ($credential) { $userCleanup = Run-User 'cleanup' '99999' 45000 }
    if ($runnerOwned) { $runnerCleanup = Invoke-NativeProbe $wsl @('--terminate', 'Ubuntu-24.04') (Join-Path $shared 'runner-cleanup') 30 $null }
    [IO.File]::WriteAllText((Join-Path $PSScriptRoot 'cleanup.result'), ([string]$userCleanup + ' ' + [string]$runnerCleanup + [char]10))
    if ($secure) { $secure.Dispose() }
    [Environment]::Exit(0)
}
`.replace('__STEPS__', A2_STEPS.map(ps).join(', '));
  return { 'common.ps1': common, 'worker.ps1': worker, 'controller.ps1': controller, 'evidence.ps1': evidenceScript(PRODUCTS, config.node, config.commit) };
}

async function boundedRead(file) {
  const handle = await fs.open(file, 'r');
  try {
    const size = (await handle.stat()).size;
    const buffer = Buffer.alloc(Math.min(size, 1024 * 1024));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return { stdout: buffer.subarray(0, bytesRead).toString('utf8'), truncated: size > bytesRead };
  } finally { await handle.close(); }
}

/** @param {any} options */
export async function createController({ directory, env, spawnProcess = spawn, clock = { now: Date.now, sleep }, timeoutMs = 54 * MINUTE }) {
  await fs.mkdir(path.join(directory, 'shared'), { recursive: true });
  const out = await fs.open(path.join(directory, 'controller.stdout'), 'wx');
  const err = await fs.open(path.join(directory, 'controller.stderr'), 'wx');
  let child, code = null, sequence = 0, busy = false, stopped = false;
  let finish;
  const exited = new Promise(resolve => { finish = resolve; });
  const deadline = clock.now() + timeoutMs;
  let forced = false, killing;
  const waitForExit = async milliseconds => {
    const until = clock.now() + milliseconds;
    while (code === null && clock.now() < until) await Promise.race([exited, clock.sleep(100)]);
    return code !== null;
  };
  const kill = () => {
    if (killing) return killing;
    if (code !== null) return Promise.resolve();
    forced = true;
    killing = (async () => {
      let killer, killerCode = null;
      if (child?.pid) {
        try {
          killer = spawnProcess('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          killer.once('error', () => { killerCode = -1; });
          killer.once('exit', value => { killerCode = Number.isInteger(value) ? value : -1; });
          const until = clock.now() + 5000;
          // A successful taskkill is not evidence that the controller exited.
          while (code === null && (killerCode === null || killerCode === 0) && clock.now() < until) {
            await Promise.race([exited, clock.sleep(100)]);
          }
        } catch { killerCode = -1; }
        if (killer && killerCode === null) {
          try { killer.kill(); } catch {}
          killer.unref?.();
        }
      }
      if (code === null) {
        try { child?.kill(); } catch {}
        if (!await waitForExit(5000)) {
          // Do not let an unkillable child keep the failed CI driver alive.
          child?.unref?.();
          throw new Error('CI_A2_CONTROLLER_TERMINATION');
        }
      }
    })();
    return killing;
  };
  let watchdog;
  try {
    child = spawnProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(directory, 'controller.ps1')],
      { cwd: directory, env: productEnvironment(env, 'board'), windowsHide: true, stdio: ['ignore', out.fd, err.fd] });
    const ended = value => { if (code !== null) return; code = Number.isInteger(value) ? value : -1; clearTimeout(watchdog); finish(); };
    child.once('error', () => { if (!child.pid) ended(-1); }); child.once('exit', ended);
    watchdog = setTimeout(() => { void kill().catch(() => {}); }, timeoutMs);
  } catch (error) { await out.close(); await err.close(); throw error; }
  const request = async (step, milliseconds) => {
    ensure(!busy && !stopped && code === null, 'CI_A2_CONTROLLER');
    ensure(step === 'cleanup' || clock.now() < deadline - 90000, 'CI_A2_TIMEOUT');
    const id = sequence + 1;
    requestLine(id, step, milliseconds);
    const budget = Math.min(milliseconds, Math.max(1, Math.floor(deadline - clock.now() - 90000)));
    const line = requestLine(id, step, budget);
    sequence = id; busy = true;
    try {
      await fs.writeFile(path.join(directory, 'request.tmp'), line, { flag: 'wx' });
      await fs.rename(path.join(directory, 'request.tmp'), path.join(directory, 'request.txt'));
      const until = Math.min(deadline, clock.now() + budget + 20000);
      while (clock.now() < until) {
        const result = await fs.readFile(path.join(directory, `${id}.result`), 'utf8').catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        if (result !== null) {
          ensure(/^-?[0-9]{1,10}\n$/.test(result), 'CI_A2_RESULT');
          const exitCode = Number(result.trim());
          ensure(Number.isSafeInteger(exitCode) && exitCode >= -2147483648 && exitCode <= 4294967295, 'CI_A2_RESULT');
          const stdoutFile = path.join(directory, 'shared', `${id}.stdout`);
          const stderrFile = path.join(directory, 'shared', `${id}.stderr`);
          const output = await boundedRead(stdoutFile);
          return { ...output, stderr: '', exitCode, timedOut: exitCode === 124, stdoutFile, stderrFile };
        }
        ensure(code === null, 'CI_A2_CONTROLLER');
        await clock.sleep(100);
      }
      // Refuse further work after an unacknowledged request. Closing asks the
      // live controller to enter its credential-owning finally block.
      stopped = true;
      throw new Error('CI_A2_TIMEOUT');
    } finally { busy = false; }
  };
  return { request, close: async () => {
    stopped = true;
    try {
      if (code === null) {
        await fs.writeFile(path.join(directory, 'stop'), '1');
        const until = Math.min(deadline, clock.now() + 90000);
        while (code === null && clock.now() < until) await Promise.race([exited, clock.sleep(100)]);
        if (code === null) await kill();
      }
      const result = await fs.readFile(path.join(directory, 'cleanup.result'), 'utf8').catch(() => '');
      const valid = /^-?[0-9]{1,10} -?[0-9]{1,10}\n$/.test(result);
      const [user, runner] = valid ? result.trim().split(' ').map(Number) : [-1, -1];
      return { user, runner, complete: valid && code === 0 && !forced };
    } finally { clearTimeout(watchdog); await out.close(); await err.close(); }
  } };
}

/** @param {any} options */
export function createA2Actions({ bridge, directory, root, env, capture, emit, request = fetch, clock = { now: Date.now, sleep } }) {
  let original, baseline, selectedName, boardPort;
  let evidenceDone = false;
  const checked = async (step, ms = 2 * MINUTE) => {
    const result = await bridge.request(step, ms);
    if (Number.isInteger(result.exitCode) && result.exitCode !== 0) emit(`@@ci a2-worker-exit=${result.exitCode}`);
    ensure(!result.timedOut && result.exitCode === 0
      && (!result.truncated || ['runner-install', 'runner-export', 'import'].includes(step)));
    return result.stdout;
  };
  const decode = text => {
    const encoded = text.trim(); ensure(full(/^[A-Za-z0-9+/]*={0,2}$/, encoded)); return Buffer.from(encoded, 'base64');
  };
  return async (action, context) => {
    switch (action) {
      case 'a2-evidence': {
        ensure(Object.hasOwn(PRODUCTS, context.failedPhase), 'CI_A2_ACTION');
        if (evidenceDone) return;
        evidenceDone = true;
        for (const runner of [false, true]) {
          const phase = context.failedPhase;
          const suffix = runner ? ' runner=1' : '';
          try {
            const result = await bridge.request(`${runner ? 'runner-' : ''}evidence-${phase}`, 2 * MINUTE);
            for (const line of evidenceLines(result.stdout, phase, runner)) emit(line);
            const ok = !result.timedOut && !result.truncated && result.exitCode === 0;
            emit(`@@ci a2-evidence step=${phase} fn=EvidenceProcess ok=${Number(ok)} type=none hresult=0 line=0 file=other${suffix}`);
          } catch {
            emit(`@@ci a2-evidence step=${phase} fn=EvidenceProcess ok=0 type=none hresult=0 line=0 file=other${suffix}`);
          }
        }
        return;
      }
      case 'preflight': {
        const identity = (await checked('identity', 3 * MINUTE)).trim();
        ensure(full(/^1 [01]$/, identity));
        emit(`@@ci a2-env temp-user=${identity.at(-1)}`);
        ensure(identity === '1 1');
        emit('@@ci a2-identity=ok'); return;
      }
      case 'release': {
        // The same bounded builder as Job A, producing the same client archive.
        const result = await capture({ step: 'release-build', executable: process.execPath,
          args: [fileURLToPath(new URL('./ci-windows-install.mjs', import.meta.url)), '--build-zip'],
          timeoutMs: 10 * MINUTE, env: productEnvironment(env, 'board') });
        ensure(!result.timedOut && result.exitCode === 0);
        const built = JSON.parse(await fs.readFile(path.join(env.RUNNER_TEMP, 'job-a', 'release.json'), 'utf8'));
        const zip = path.join(directory, 'board.zip'); await fs.copyFile(built.zip, zip);
        const url = `https://github.com/${context.repository}/releases/download/ci-job-a/board.zip`;
        const template = await fs.readFile(path.join(root, 'install/windows/bootstrap.ps1'), 'utf8');
        await fs.writeFile(path.join(directory, 'bootstrap.ps1'), stageBootstrap(template, { url, sha256: built.sha256, commit: context.commit }));
        const curlPrefix = path.join(directory, 'fake-curl.mjs').replaceAll('\\', '/');
        ensure(full(/^[A-Za-z0-9._:/=@+,-]+$/, curlPrefix));
        // Same accepted curl token list as Job A, parsed from the release's bootstrap.
        await fs.writeFile(curlPrefix, fakeCurlSource(zip, url, parseBootstrapTokens(template)));
        await checked('stage-bootstrap');
        const endpoints = await fs.readFile(path.join(root, 'install/endpoints.txt'), 'utf8');
        return { curlPrefix, hostCount: endpoints.split('\n').filter(line => /^[^#\s]+ (both|windows)$/.test(line)).length };
      }
      case 'a2-import':
        await checked('runner-install', 9 * MINUTE); emit('@@ci a2-runner-install=ok');
        await checked('runner-export', 5 * MINUTE); emit('@@ci a2-runner-export=ok');
        await checked('import', 10 * MINUTE); emit('@@ci a2-user-import=ok'); return;
      case 'record-distro': await checked(action); return;
      case 'seed-wslconf':
        original = decode(await checked('seed-original'));
        ensure(!original.length || original.at(-1) === 10);
        ensure(!/^\s*\[user\]/im.test(original.toString('utf8')));
        await checked(action); emit(`@@ci a2-wslconf-bytes=${original.length}`); return;
      case 'linux-user': {
        const name = (await checked(action)).trim();
        // Emit only a constrained ASCII token; invalid names expose length only.
        if (!full(/^[a-z_][a-z0-9_-]{0,31}$/, name)) { emit(`@@ci a2-linux-name-length=${name.length}`); throw new Error('CI_A2_LINUX_NAME'); }
        ensure(name === 'board', 'CI_A2_LINUX_NAME');
        selectedName = name; emit(`@@ci a2-linux-name=${name}`); return name;
      }
      case 'check-wslconf': ensure(verifyWslConf(decode(await checked(action)), context.name, original)); return;
      case 'answers': case 'answers-gone': case 'native-desktop': case 'check-shortcut': await checked(action); return;
      case 'doctor-baseline': {
        const log = await checked('doctor-log'); ensure(log === '' || log.endsWith('\n'));
        baseline = { name: context.name, log }; return;
      }
      case 'doctor-report': {
        ensure(baseline?.name === context.name);
        const log = await checked('doctor-log'); ensure(log.startsWith(baseline.log));
        const added = log.slice(baseline.log.length); baseline = undefined;
        ensure(/^[^\r\n]+\n$/.test(added));
        ensure((context.standInLogin ? doctorAllPass : doctorWithoutLogin)(JSON.parse(added))); return;
      }
      case 'launch-gate':
        ensure((await checked(action, 6 * MINUTE)).trim() === '20 1 0'); emit('@@ci a2-launch-gate=ok'); return;
      case 'stand-in-login': await checked(action); return;
      case 'launch-board': {
        ensure(context.name === selectedName);
        await checked('launch-start');
        const checkLauncher = () => checked('launch-status', 30000);
        let runnerReached = false;
        try {
          try {
            const port = (await checked('fetch-board', 6 * MINUTE)).trim();
            ensure(full(/^431[0-9]$/, port)); boardPort = Number(port);
            emit('@@ci a2-fetch-user=1');
          } catch (error) { emit('@@ci a2-fetch-user=0'); throw error; }
          await checkLauncher();
          try {
            const runnerPort = await probeBoard({ request, clock, log: async () => {}, deadlineMs: 30000, checkLauncher });
            const response = await request(`http://127.0.0.1:${runnerPort}`, { redirect: 'error', signal: AbortSignal.timeout(10000) });
            const html = await response.text();
            runnerReached = runnerPort === boardPort && response.status === 200 && html.includes(BOARD_MARKER) && html.includes('--font-heebo') && html.includes('/_next/');
          } catch { /* WSL NAT localhost forwarding may be scoped to the user session. */ }
          await checkLauncher();
          emit(`@@ci a2-fetch-runner=${Number(runnerReached)}`);
        } finally {
          try {
            const evidence = (await checked('launch-evidence', 30000)).trim();
            ensure(full(/^[01]( [01]){7}$/, evidence));
            const flags = evidence.split(' ');
            for (const [index, key] of ['doctor', 'timeout', 'failed', 'ports', 'already-starting', 'opened', 'url', 'keep-open'].entries()) emit(`@@ci a2-launch-${key}=${flags[index]}`);
            emit(`@@ci a2-browser=${flags[5] === '1' ? 'opened' : flags[6] === '1' ? 'url' : 'none'}`);
          } catch { emit('@@ci a2-launch-evidence=failed'); }
        }
        await checkLauncher();
        emit(`@@ci a2-board-port=${boardPort}`); return;
      }
      case 'stop-board':
        // An exited launcher remains a failure, as in Job A.
        try { await checked('launch-status', 30000); } catch { throw new Error('CI_LAUNCH_EXITED'); }
        {
          const evidence = (await checked(action, MINUTE)).trim();
          ensure(full(/^-?[0-9]{1,10} [01]$/, evidence));
          const [code, answered] = evidence.split(' ');
          emit(`@@ci a2-stop-exit=${code}`); emit(`@@ci a2-stop-port-answered=${answered}`);
        }
        return;
      case 'cleanup':
        await checked(action, 45000); emit('@@ci a2-cleanup=ok'); return;
      default: throw new Error('CI_A2_ACTION');
    }
  };
}

/** @param {any} options */
export function createA2Runner({ bridge, emit }) {
  return async spec => {
    const request = spec.operation ? `${spec.operation}-${spec.step}` : spec.step;
    ensure(REQUESTS[request]?.kind === spec.kind);
    assertProductEnvironment(spec.env, spec.kind);
    const result = await bridge.request(request, Math.ceil(spec.timeoutMs));
    if (Number.isInteger(result.exitCode) && ![0, 10, 20, 30].includes(result.exitCode)) {
      emit(`@@ci a2-worker-exit step=${spec.step} code=${result.exitCode}`);
    }
    return result;
  };
}

/** @param {any} options */
export async function runA2({ platform = process.platform, env = process.env, emit = line => process.stdout.write(line + '\n'), spawnProcess = spawn, root = process.cwd() } = {}) {
  if (refusal(platform, env) || !env.RUNNER_TEMP || !env.LOCALAPPDATA) { emit('@@ci a2-refused=1'); return 2; }
  let bridge, exitCode = 1;
  try {
    const config = { repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA?.toLowerCase(), node: process.execPath.replaceAll('\\', '/') };
    validateConfig(config);
    const directory = path.join(env.RUNNER_TEMP, 'job-a2');
    ensure(full(/^[A-Za-z]:[\\/][A-Za-z0-9._:/=@+,\\-]+$/, directory));
    // A stale directory is refused rather than replaying requests or evidence.
    await fs.mkdir(directory);
    for (const [name, source] of Object.entries(a2Scripts(config))) await fs.writeFile(path.join(directory, name), source, { flag: 'wx' });
    await stageEvidenceSnapshot(directory, env.GITHUB_WORKSPACE, config.commit);
    bridge = await createController({ directory, env, spawnProcess });
    const { capture } = createCapture(directory, productEnvironment(env, 'board'));
    const actions = createA2Actions({ bridge, directory, root, env, capture, emit });
    const runner = createA2Runner({ bridge, emit });
    exitCode = await runInstallation({ mode: 'a2', platform, env, runner, actions, clock: { now: Date.now, sleep }, emit,
      record: async () => {}, diagnose: async () => {} });
  } catch { emit('@@ci a2-driver=failed'); }
  return bridge ? closeA2(bridge, exitCode, emit) : exitCode;
}

// Decide the job result only after credential-owned cleanup has completed.
export async function closeA2(bridge, exitCode, emit) {
  try {
    const { user, runner, complete } = await bridge.close();
    emit(`@@ci a2-user-cleanup=${user}`); emit(`@@ci a2-runner-cleanup=${runner}`);
    if (!complete || user !== 0 || runner !== 0) return 1;
    return exitCode;
  } catch { emit('@@ci a2-cleanup=failed'); return 1; }
}
