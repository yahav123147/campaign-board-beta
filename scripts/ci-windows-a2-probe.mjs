#!/usr/bin/env node
// Disposable CI evidence only. Codes: -1 unavailable, -2 dependency, 124 timeout.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const STEPS = Object.freeze(['create-user', 'groups-only-users', 'start-process', 'schtask', 'runner-install', 'runner-export', 'health-after-install', 'import', 'run', 'printf']);
export function refusal(platform, env) {
  return platform !== 'win32' || env.RUNNER_ENVIRONMENT !== 'github-hosted' || env.GITHUB_ACTIONS !== 'true';
}

// No -Command payloads. All credentials are created and consumed inside one
// PowerShell process. Runspaces share the SecureString in memory, never CLIXML.
export function scripts() {
  const common = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
function Quote-Argument([string]$Value) {
    # WSL preserves quotes on options: leave safe tokens bare, quote paths only.
    if ($Value -cmatch '\A[A-Za-z0-9._:/=@+,-]+\z') { return $Value }
    $q = [string][char]34
    return $q + [regex]::Replace([regex]::Replace($Value, '(\\*)' + $q, '$1$1\' + $q), '(\\+)$', '$1$1') + $q
}
function Stop-Tree([int]$ProcessId) {
    if ($ProcessId -le 0) { return }
    $p = New-Object Diagnostics.Process
    $p.StartInfo.FileName = Join-Path ([Environment]::SystemDirectory) 'taskkill.exe'
    $p.StartInfo.Arguments = '/PID ' + $ProcessId + ' /T /F'
    $p.StartInfo.WorkingDirectory = $PSScriptRoot
    $p.StartInfo.UseShellExecute = $false
    $p.StartInfo.CreateNoWindow = $true
    $p.StartInfo.RedirectStandardOutput = $true
    $p.StartInfo.RedirectStandardError = $true
    try {
        [void]$p.Start()
        $out = $p.StandardOutput.ReadToEndAsync(); $err = $p.StandardError.ReadToEndAsync()
        if (!$p.WaitForExit(5000)) { $p.Kill() }
    } catch {} finally { $p.Dispose() }
}
function Invoke-NativeProbe([string]$File, [string[]]$Arguments, [string]$Log, [int]$Seconds, $State) {
    $p = New-Object Diagnostics.Process
    $p.StartInfo.FileName = $File
    $p.StartInfo.Arguments = (@($Arguments | ForEach-Object { Quote-Argument $_ }) -join ' ')
    $p.StartInfo.WorkingDirectory = $PSScriptRoot
    $p.StartInfo.UseShellExecute = $false
    $p.StartInfo.CreateNoWindow = $true
    $p.StartInfo.RedirectStandardOutput = $true
    $p.StartInfo.RedirectStandardError = $true
    $p.StartInfo.EnvironmentVariables['WSL_UTF8'] = '1'
    $p.StartInfo.EnvironmentVariables['WSLENV'] = ''
    $stdout = $null; $stderr = $null; $started = $false
    try {
        $stdout = [IO.File]::Create($Log + '.stdout')
        $stderr = [IO.File]::Create($Log + '.stderr')
        [void]$p.Start(); $started = $true
        if ($null -ne $State) { $State.Pid = $p.Id }
        $out = $p.StandardOutput.BaseStream.CopyToAsync($stdout)
        $err = $p.StandardError.BaseStream.CopyToAsync($stderr)
        if (!$p.WaitForExit($Seconds * 1000)) { Stop-Tree $p.Id; return 124 }
        if (![Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($out, $err), 5000)) { Stop-Tree $p.Id; return 124 }
        return $p.ExitCode
    } catch { return -1 } finally {
        if ($started -and !$p.HasExited) { Stop-Tree $p.Id }
        if ($stdout) { $stdout.Dispose() }; if ($stderr) { $stderr.Dispose() }
        $p.Dispose()
        if ($null -ne $State) { $State.Pid = 0 }
    }
}
function Save-Result([string]$File, $Value) {
    $temp = $File + '.tmp'
    [IO.File]::WriteAllText($temp, ($Value | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding $false))
    Move-Item -LiteralPath $temp -Destination $File -Force
}
function Stop-Worker([string]$PidFile) {
    if (!$PidFile) { return }
    # A cancelled launch must not work if a blocked cmdlet resumes later.
    [IO.File]::WriteAllText($PidFile + '.cancel', '')
    if ([IO.File]::Exists($PidFile)) {
        $workerId = 0
        # Normal completion can remove the PID file between Exists and Read.
        try { $text = [IO.File]::ReadAllText($PidFile) } catch [IO.FileNotFoundException] { return }
        if ([int]::TryParse($text, [ref]$workerId)) { Stop-Tree $workerId }
        Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
    }
}
`;
  const worker = String.raw`
param([string]$Mode, [string]$Result)
# Publish the worker PID before loading config or invoking any native command.
[IO.File]::WriteAllText($Result + '.pid', [string]$PID)
if ([IO.File]::Exists($Result + '.pid.cancel')) {
    Remove-Item -LiteralPath ($Result + '.pid') -Force -ErrorAction SilentlyContinue
    exit 124
}
. (Join-Path $PSScriptRoot 'common.ps1')
$shared = Join-Path $PSScriptRoot 'shared'
$config = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'account.json') -Raw | ConvertFrom-Json
$wsl = Join-Path ([Environment]::SystemDirectory) 'wsl.exe'
$r = @{ ok = $false; code = -1 }
try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $sameUser = $identity.User.Value -ceq $config.sid
    if ($Mode -in @('health', 'health-after-install')) {
        $profile = [Environment]::GetFolderPath('UserProfile')
        $local = [Environment]::GetFolderPath('LocalApplicationData')
        $who = Invoke-NativeProbe (Join-Path ([Environment]::SystemDirectory) 'whoami.exe') @('/user') ($Result + '.whoami') 20 $null
        $r.whoami = $sameUser -and $who -eq 0
        $r.profile = [bool]($profile -and [IO.Directory]::Exists($profile) -and $profile -match '[^\x00-\x7F]')
        $r.localappdata = [bool]($local -and [IO.Directory]::Exists($local) -and $local.StartsWith($profile + '\', [StringComparison]::OrdinalIgnoreCase))
        $r.ok = $r.whoami -and $r.localappdata
        $r.code = if ($r.ok) { 0 } else { -1 }
        # Preserve identity before WSL calls; this file does not mean completion.
        Save-Result ($Result + '.identity') $r
        $r.status = Invoke-NativeProbe $wsl @('--status') ($Result + '.status') 45 $null
        # wsl -l -q normally exits non-zero for a user with no distros.
        $r.list = Invoke-NativeProbe $wsl @('-l', '-q') ($Result + '.list') 45 $null
    } elseif ($sameUser) {
        $local = [Environment]::GetFolderPath('LocalApplicationData')
        if (!$local -or ![IO.Directory]::Exists($local)) { throw 'PROFILE_UNAVAILABLE' }
        if ($Mode -eq 'import') {
            $destination = Join-Path $local 'A2Probe\Ubuntu-24.04'
            [void][IO.Directory]::CreateDirectory($destination)
            $r.code = Invoke-NativeProbe $wsl @('--import', 'Ubuntu-24.04', $destination, (Join-Path $shared 'ubuntu.tar'), '--version', '2') $Result 450 $null
        } elseif ($Mode -eq 'run') {
            $r.code = Invoke-NativeProbe $wsl @('-d', 'Ubuntu-24.04', '-u', 'root', '--', '/usr/bin/true') $Result 90 $null
        } elseif ($Mode -eq 'printf') {
            $r.code = Invoke-NativeProbe $wsl @('-d', 'Ubuntu-24.04', '--', '/usr/bin/printf', 'a2probe') $Result 90 $null
        }
        $r.ok = $r.code -eq 0
        if ($Mode -eq 'printf' -and $r.ok) {
            $r.ok = [IO.File]::ReadAllText($Result + '.stdout') -ceq 'a2probe'
            if (!$r.ok) { $r.code = -1 }
        }
    }
} catch { $r.ok = $false; $r.code = -1 }
Save-Result $Result $r
Remove-Item -LiteralPath ($Result + '.pid') -Force -ErrorAction SilentlyContinue
`;
  const controller = String.raw`
. (Join-Path $PSScriptRoot 'common.ps1')
$root = $PSScriptRoot
$shared = Join-Path $root 'shared'
$username = -join @([char]1491, [char]1504, [char]1492, [char]32, [char]1499, [char]1492, [char]1503)
# A random password never exists in Node, argv, environment, JSON or a script.
$secure = New-Object Security.SecureString
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
$bytes = New-Object byte[] 48
$rng.GetBytes($bytes)
foreach ($c in 'Aa9!'.ToCharArray()) { $secure.AppendChar($c) }
foreach ($b in $bytes) { $secure.AppendChar([char](33 + ($b % 94))) }
[Array]::Clear($bytes, 0, $bytes.Length); $rng.Dispose(); $secure.MakeReadOnly()
$credential = New-Object Management.Automation.PSCredential (($env:COMPUTERNAME + '\' + $username), $secure)
$context = @{ Root = $root; Shared = $shared; Username = $username; Credential = $credential; Method = '' }
$results = @{}
# Each runspace receives objects directly, including the credential. There is
# no child-process serialization. Cmdlet hangs cannot block independent steps.
function Invoke-Step([string]$Name, [int]$Seconds, [scriptblock]$Body) {
    $state = [hashtable]::Synchronized(@{ ok = $false; code = -1; Pid = 0; WorkerPidFile = ''; Detail = $null })
    # Freeze inputs before an abandoned runspace can resume.
    $stepContext = $context.Clone()
    $ps = [PowerShell]::Create()
    [void]$ps.AddScript('param($context, $state, $body); . (Join-Path $context.Root ''common.ps1''); . (Join-Path $context.Root ''launch.ps1''); try { & ([scriptblock]::Create($body)) } catch { $state.ok = $false; $state.code = -1 }')
    [void]$ps.AddArgument($stepContext).AddArgument($state).AddArgument($Body.ToString())
    $async = $ps.BeginInvoke()
    if ($async.AsyncWaitHandle.WaitOne($Seconds * 1000)) {
        try { [void]$ps.EndInvoke($async) } catch { $state.ok = $false; $state.code = -1 }
        $ps.Dispose()
    } else {
        # BeginStop is intentionally asynchronous: Stop/Dispose can hang on a
        # blocked native cmdlet. Process exit reaps abandoned runspaces.
        [void]$ps.BeginStop($null, $null)
        Stop-Worker $state.WorkerPidFile
        Stop-Tree $state.Pid
        $state.ok = $false; $state.code = 124
    }
    $code = if ($null -eq $state.code) { -1 } else { [long]$state.code }
    $r = @{ ok = [bool]$state.ok; code = $code; detail = $state.Detail }
    $results[$Name] = $r
    Save-Result (Join-Path $root ($Name + '.json')) $r
}
Invoke-Step 'create-user' 90 {
    $user = New-LocalUser -Name $context.Username -Password $context.Credential.Password -AccountNeverExpires
    Save-Result (Join-Path $context.Root 'account.json') @{ sid = $user.SID.Value }
    # Scripts/config are read-only to the probe user; only shared is writable.
    foreach ($item in @($context.Root, $context.Shared)) {
        $acl = Get-Acl -LiteralPath $item
        $rights = if ($item -eq $context.Shared) { 'Modify' } else { 'ReadAndExecute' }
        $rule = New-Object Security.AccessControl.FileSystemAccessRule ($user.SID, $rights, 'ContainerInherit,ObjectInherit', 'None', 'Allow')
        $acl.AddAccessRule($rule); Set-Acl -LiteralPath $item -AclObject $acl
    }
    $users = Get-LocalGroup -SID 'S-1-5-32-545'
    try { Add-LocalGroupMember -Group $users -Member $user } catch {
        if ($_.FullyQualifiedErrorId -notlike 'MemberExists*') { throw }
    }
    $state.ok = $true; $state.code = 0
}
# Account creation is already persisted; enumeration has its own deadline/result.
Invoke-Step 'groups-only-users' 30 {
    if (![IO.File]::Exists((Join-Path $context.Root 'account.json'))) { $state.code = -2; return }
    $account = Get-Content -LiteralPath (Join-Path $context.Root 'account.json') -Raw | ConvertFrom-Json
    foreach ($group in Get-LocalGroup) {
        $member = @(Get-LocalGroupMember -Group $group | Where-Object { $_.SID.Value -eq $account.sid })
        if ($member.Count -and $group.SID.Value -ne 'S-1-5-32-545') { throw 'GROUP_UNEXPECTED' }
    }
    $state.ok = $true; $state.code = 0
}
foreach ($method in @('start-process', 'schtask')) {
    $context.Method = $method
    Invoke-Step $method 240 {
        if (![IO.File]::Exists((Join-Path $context.Root 'account.json'))) { $state.code = -2; return }
        $state.Detail = Invoke-User 'health' $context.Method $context $state 220
        $state.ok = $state.Detail.ok; $state.code = $state.Detail.code
    }
}
# Install/export are independent of both secondary logon methods.
Invoke-Step 'runner-install' 510 {
    $wsl = Join-Path ([Environment]::SystemDirectory) 'wsl.exe'
    $state.code = Invoke-NativeProbe $wsl @('--install', '-d', 'Ubuntu-24.04', '--no-launch', '--web-download') (Join-Path $context.Root 'runner-install') 480 $state
    $state.ok = $state.code -eq 0
}
Invoke-Step 'runner-export' 270 {
    $wsl = Join-Path ([Environment]::SystemDirectory) 'wsl.exe'
    $temporary = Join-Path $context.Shared 'ubuntu.tar.tmp'
    $state.code = Invoke-NativeProbe $wsl @('--export', 'Ubuntu-24.04', $temporary) (Join-Path $context.Root 'runner-export') 240 $state
    if ($state.code -eq 0) { [IO.File]::Move($temporary, (Join-Path $context.Shared 'ubuntu.tar')) }
    $state.ok = $state.code -eq 0
}
$context.ExportOk = $results['runner-export'].ok -and $results['runner-export'].code -eq 0
# Prefer a successful method with working WSL status, then any successful logon.
$context.Method = ''
foreach ($requireStatus in @($true, $false)) {
    foreach ($method in @('start-process', 'schtask')) {
        if ($results[$method].detail.whoami -eq $true -and $results[$method].detail.localappdata -eq $true -and (!$requireStatus -or $results[$method].detail.status -eq 0)) { $context.Method = $method; break }
    }
    if ($context.Method) { break }
}
Invoke-Step 'health-after-install' 240 {
    if (!$context.Method) { $state.code = -2; return }
    $state.Detail = Invoke-User 'health-after-install' $context.Method $context $state 220
    $state.ok = $state.Detail.ok; $state.code = $state.Detail.code
}
foreach ($mode in @('import', 'run', 'printf')) {
    $context.Mode = $mode
    $context.ImportOk = $results['import'] -and $results['import'].ok -and $results['import'].code -eq 0
    Invoke-Step $mode $(if ($mode -eq 'import') { 540 } else { 130 }) {
        if (!$context.Method -or !$context.ExportOk -or ![IO.File]::Exists((Join-Path $context.Shared 'ubuntu.tar'))) { $state.code = -2; return }
        if ($context.Mode -ne 'import' -and !$context.ImportOk) { $state.code = -2; return }
        $state.Detail = Invoke-User $context.Mode $context.Method $context $state $(if ($context.Mode -eq 'import') { 500 } else { 110 })
        $state.ok = $state.Detail.ok; $state.code = $state.Detail.code
    }
}
$secure.Dispose()
# Do not wait for abandoned runspace threads during PowerShell shutdown.
[Environment]::Exit(0)
`;
  const launch = String.raw`
function Read-UserFailure([string]$Result, [long]$Code) {
    $failure = @{ ok = $false; code = $Code }
    if ([IO.File]::Exists($Result + '.identity')) {
        $identity = Get-Content -LiteralPath ($Result + '.identity') -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($key in @('whoami', 'profile', 'localappdata')) { $failure[$key] = $identity.$key }
    }
    return $failure
}
function Invoke-User([string]$Mode, [string]$Method, $Context, $State, [int]$Seconds) {
    $result = Join-Path $Context.Shared ($Method + '-' + $Mode + '.json')
    $State.WorkerPidFile = $result + '.pid'
    $workerArgs = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $Context.Root 'worker.ps1'), '-Mode', $Mode, '-Result', $result)
    $command = (@($workerArgs | ForEach-Object { Quote-Argument $_ }) -join ' ')
    $exe = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
    $taskName = 'A2Probe-' + $Mode
    $process = $null
    $clock = [Diagnostics.Stopwatch]::StartNew()
    try {
        if ([IO.File]::Exists($result + '.pid.cancel')) { return (Read-UserFailure $result 124) }
        if ($Method -eq 'start-process') {
            $process = Start-Process -FilePath $exe -ArgumentList $command -Credential $Context.Credential -LoadUserProfile -WorkingDirectory $Context.Shared -PassThru -RedirectStandardOutput ($result + '.launcher.stdout') -RedirectStandardError ($result + '.launcher.stderr')
            $null = $process.Handle
            $State.Pid = $process.Id
        } else {
            $action = New-ScheduledTaskAction -Execute $exe -Argument $command -WorkingDirectory $Context.Shared
            # On-demand starts bypass ExecutionTimeLimit. PID cleanup below,
            # the outer step deadline, and Node's final cleanup bound this task.
            $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
            # The API requires a managed string, used only for this in-process call.
            $plain = $Context.Credential.GetNetworkCredential().Password
            try {
                $null = Register-ScheduledTask -TaskName $taskName -Action $action -Settings $settings -User $Context.Credential.UserName -Password $plain -RunLevel Limited -Force
            } catch {
                return (Read-UserFailure $result ([int]$_.Exception.HResult))
            } finally { $plain = $null }
            if ([IO.File]::Exists($result + '.pid.cancel')) { return (Read-UserFailure $result 124) }
            Start-ScheduledTask -TaskName $taskName
        }
        while ($clock.Elapsed.TotalSeconds -lt $Seconds) {
            if ([IO.File]::Exists($result)) { return (Get-Content -LiteralPath $result -Raw -Encoding UTF8 | ConvertFrom-Json) }
            if ([IO.File]::Exists($result + '.identity')) {
                $State.Detail = Get-Content -LiteralPath ($result + '.identity') -Raw -Encoding UTF8 | ConvertFrom-Json
            }
            $exited = $false; $code = -1
            if ($process) {
                $exited = $process.HasExited
                if ($exited -and $null -ne $process.ExitCode) { $code = $process.ExitCode }
            } else {
                $taskCode = (Get-ScheduledTaskInfo -TaskName $taskName).LastTaskResult
                $taskState = (Get-ScheduledTask -TaskName $taskName).State
                if ($taskState -notin @('Running', 'Queued') -and $null -ne $taskCode -and $taskCode -notin @(267009, 267011, 267045)) {
                    $exited = $true; $code = [long]$taskCode
                }
            }
            if ($exited) {
                # The worker may have published between the first check and exit.
                if ([IO.File]::Exists($result)) { return (Get-Content -LiteralPath $result -Raw -Encoding UTF8 | ConvertFrom-Json) }
                return (Read-UserFailure $result $code)
            }
            Start-Sleep -Milliseconds 250
        }
        if ([IO.File]::Exists($result)) { return (Get-Content -LiteralPath $result -Raw -Encoding UTF8 | ConvertFrom-Json) }
        return (Read-UserFailure $result 124)
    } finally {
        try {
            Stop-Worker $State.WorkerPidFile
            if ($process) { if (!$process.HasExited) { Stop-Tree $process.Id }; $process.Dispose() }
            $State.Pid = 0
        } finally {
            if ($Method -eq 'schtask') {
                try { Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue } finally {
                    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
                }
            }
        }
    }
}
`;
  const cleanup = String.raw`
param([string]$Mode)
. (Join-Path $PSScriptRoot 'common.ps1')
try {
    foreach ($method in @('start-process', 'schtask')) {
        Stop-Worker (Join-Path $PSScriptRoot ('shared\' + $method + '-' + $Mode + '.json.pid'))
    }
} finally {
    try { Stop-ScheduledTask -TaskName ('A2Probe-' + $Mode) -ErrorAction SilentlyContinue } finally {
        Unregister-ScheduledTask -TaskName ('A2Probe-' + $Mode) -Confirm:$false -ErrorAction SilentlyContinue
    }
}
`;
  return { 'common.ps1': common, 'worker.ps1': worker, 'launch.ps1': launch, 'controller.ps1': controller, 'cleanup.ps1': cleanup };
}

/**
 * @param {string} executable
 * @param {string[]} args
 * @param {{directory: string, env: Object.<string, string|undefined>, timeoutMs: number, logName?: string, spawnProcess?: Function}} options
 */
export async function capture(executable, args, { directory, env, timeoutMs, logName = 'controller', spawnProcess = spawn }) {
  const stdout = await fs.open(path.join(directory, logName + '.stdout'), 'wx');
  const stderr = await fs.open(path.join(directory, logName + '.stderr'), 'wx');
  try {
    return await new Promise((resolve, reject) => {
      let child, timer, killTimer;
      const clear = () => { clearTimeout(timer); clearTimeout(killTimer); };
      const finish = (code) => { clear(); resolve(code); };
      try { child = spawnProcess(executable, args, { cwd: directory, env, stdio: ['ignore', stdout.fd, stderr.fd], windowsHide: true }); }
      catch (error) { reject(error); return; }
      child.once('error', error => { clear(); reject(error); });
      let timedOut = false;
      child.once('exit', code => { if (!timedOut) finish(code ?? -1); });
      timer = setTimeout(() => {
        timedOut = true;
        // runProbe's finally separately reaps workers launched by Task Scheduler.
        let killer;
        try {
          killer = spawnProcess('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, cwd: directory, env });
          killer.once('error', () => {});
        } catch { /* Still attempt direct termination after the bounded grace. */ }
        killTimer = setTimeout(() => { killer?.kill(); child.kill(); finish(124); }, 5000);
      }, timeoutMs);
    });
  } finally { await stdout.close(); await stderr.close(); }
}

const validCode = value => Number.isSafeInteger(value) && value >= -2147483648 && value <= 4294967295;
export function evidence(step, result) {
  const code = validCode(result?.code) ? result.code : -1;
  return `@@a2 step=${step} ok=${Number(result?.ok === true && code === 0)} code=${code}`;
}
/**
 * @param {{platform?: string, env?: Object.<string, string|undefined>, spawnProcess?: Function, emit?: (line: string) => void, timeoutMs?: number}} options
 */
export async function runProbe({ platform = process.platform, env = process.env, spawnProcess = spawn,
  emit = line => { process.stdout.write(line + '\n'); }, timeoutMs = 41 * 60000 } = {}) {
  if (refusal(platform, env)) { emit('@@a2 step=refused ok=0 code=2'); return 2; }
  const results = {};
  let exitCode = 0;
  try {
    if (!env.RUNNER_TEMP || !path.isAbsolute(env.RUNNER_TEMP)) throw new Error('TEMP_REQUIRED');
    const directory = path.join(env.RUNNER_TEMP, 'a2');
    // Refuse stale evidence, existing scripts and previous accounts from reruns.
    await fs.mkdir(directory);
    await fs.mkdir(path.join(directory, 'shared'));
    for (const [name, text] of Object.entries(scripts())) {
      if (/[^\x00-\x7f]/.test(text)) throw new Error('ASCII_REQUIRED');
      await fs.writeFile(path.join(directory, name), text, { flag: 'wx' });
    }
    // Step deadlines total 2420 s; timeout cleanup adds overhead and can exceed
    // the 2460 s controller cap. That cap + 5 s kill grace + 25 s parallel
    // cleanup bounds the probe at 2490 s (41:30), excluding setup overhead.
    let code;
    try {
      code = await capture('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(directory, 'controller.ps1')],
        { directory, env, spawnProcess, timeoutMs });
    } finally {
      // Independent of the controller/runspaces, including crashes and timeouts.
      // Separate bounded processes keep one stuck scheduler cmdlet from blocking
      // cleanup of the other tasks. No credential is needed by the runner here.
      await Promise.all(['health', 'health-after-install', 'import', 'run', 'printf'].map(async mode => {
        try {
          const cleanupCode = await capture('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(directory, 'cleanup.ps1'), '-Mode', mode],
            { directory, env, spawnProcess, timeoutMs: 20000, logName: 'cleanup-' + mode });
          if (cleanupCode !== 0) exitCode = 1;
        } catch { exitCode = 1; }
      }));
    }
    if (code !== 0) exitCode = 1;
    for (const step of STEPS) {
      try {
        const text = await fs.readFile(path.join(directory, step + '.json'), 'utf8');
        if (text.length <= 8192) results[step] = JSON.parse(text);
      } catch { /* Missing evidence is a failed observation, never log raw text. */ }
      emit(evidence(step, results[step]));
      if (['start-process', 'schtask', 'health-after-install'].includes(step)) {
        const detail = results[step]?.detail;
        for (const check of ['whoami', 'profile', 'localappdata']) {
          emit(evidence(`${step}-${check}`, { ok: detail?.[check] === true, code: detail?.[check] === true ? 0 : -1 }));
        }
        for (const [check, key] of [['wsl-status', 'status'], ['wsl-list', 'list']]) {
          const label = check === 'wsl-status' && step !== 'health-after-install' ? 'wsl-status-before-install' : check;
          emit(evidence(`${step}-${label}`, { ok: detail?.[key] === 0, code: detail?.[key] }));
        }
      }
    }
  } catch { exitCode = 1; }
  if (exitCode) emit('@@a2 step=driver ok=0 code=1');
  const ok = step => Number(results[step]?.ok === true && results[step]?.code === 0);
  const status = ok('health-after-install') && results['health-after-install']?.detail?.status === 0;
  emit(`@@a2 summary start-process=${ok('start-process')} schtask=${ok('schtask')} wsl-status=${Number(status)} import=${ok('import')} run=${Number(Boolean(ok('import') && ok('run') && ok('printf')))}`);
  return exitCode;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runProbe().then(code => { process.exitCode = code; }).catch(() => {
    process.stdout.write('@@a2 step=driver ok=0 code=1\n');
    process.exitCode = 1;
  });
}
