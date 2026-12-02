[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$OutputEncoding = New-Object Text.UTF8Encoding $false
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib/native.ps1')
. (Join-Path $PSScriptRoot 'lib/entry.ps1')
. (Join-Path $PSScriptRoot 'lib/worker.ps1')
. (Join-Path $PSScriptRoot 'lib/phases.ps1')
. (Join-Path $PSScriptRoot 'lib/network.ps1')
$phase = if ($args.Count -eq 1 -and $args[0] -cin @('status', 'enable-wsl', 'wait-enable-wsl', 'distro', 'network', 'update-check', 'claude-status', 'claude-login', 'worker-clean')) { $args[0] } else { 'board' }

function Complete-Board {
    param([string]$Status, [string]$Code, [int]$ExitCode, [string]$Attempt = '', [string]$RepairPhase = '', [string]$Hosts = '', [string]$Folder = '')
    Write-Output (Get-BoardMessage $Code @{ hosts = $Hosts; folder = $Folder })
    $line = "@@board step=$phase status=$Status code=$Code"
    if ($Attempt -cmatch '\A[0-9a-f]{32}\z') { $line += " attempt=$Attempt" }
    if ($RepairPhase) { $line += " phase=$RepairPhase" }
    if ($Hosts) { $line += " hosts=$Hosts" }
    Write-Output $line
    exit $ExitCode
}

if ($args.Count -gt 0 -and $args[0] -ceq 'answers-ready') {
    $phase = 'answers-ready'
    if ($args.Count -gt 2 -or ($args.Count -eq 2 -and $args[1] -cne '--replace')) { Complete-Board 'fail' 'USAGE' 2 }
    $result = Invoke-PhaseAnswersReady -Replace:($args.Count -eq 2)
    Complete-Board $result.Status $result.Code $result.ExitCode
}

if ($args.Count -gt 0 -and $args[0] -ceq 'source') {
    $phase = 'source'
    if ($args.Count -ne 3) { Complete-Board 'fail' 'USAGE' 20 }
    $result = Save-PhaseSource $args[1] $args[2]
    Complete-Board $result.Status $result.Code $result.ExitCode
}

if ($args.Count -in @(1, 2) -and $args[0] -cin @('shortcut', 'first-start')) {
    $phase = $args[0]
    $name = if ($args.Count -eq 2) { [string]$args[1] } else { '' }
    $result = if ($phase -ceq 'shortcut') { Invoke-PhaseShortcut $name } else { Invoke-PhaseFirstStart $name }
    Complete-Board $result.Status $result.Code $result.ExitCode -Folder ([string](Get-EntryOptionalField $result 'Folder'))
}

$stopBoard = $args.Count -eq 3 -and $args[0] -ceq 'start' -and $args[1] -ceq 'advance' -and $args[2] -ceq '--stop-board'
$workerCommand = ($args.Count -eq 2 -or $stopBoard) -and $args[0] -cin @('start', 'wait') -and (Test-WorkerPhase $args[1])
if (!$workerCommand -and ($args.Count -ne 1 -or $args[0] -cnotin @('status', 'enable-wsl', 'wait-enable-wsl', 'distro', 'network', 'update-check', 'claude-status', 'claude-login', 'worker-clean'))) { Complete-Board 'fail' 'USAGE' 2 }

try {
    if ($phase -ceq 'update-check') {
        $result = Invoke-PhaseUpdate -Operation 'check'
        Complete-Board $result.Status $result.Code $result.ExitCode
    }
    if ($phase -cin @('claude-status', 'claude-login')) {
        $result = if ($phase -ceq 'claude-status') { Invoke-PhaseLinuxStep 'claude-status' } else { Invoke-PhaseClaudeLogin }
        Complete-Board $result.Status $result.Code $result.ExitCode
    }
    if ($phase -ceq 'network') {
        $result = Invoke-PhaseNetwork
        Complete-Board $result.Status $result.Code $result.ExitCode -Hosts ([string](Get-EntryOptionalField $result 'Hosts'))
    }
    $state = Get-EntryRoot
    $phases = Join-Path $state 'phases'
    [void][IO.Directory]::CreateDirectory($phases)
    if ($workerCommand -or $phase -eq 'worker-clean') {
        if ($workerCommand) {
            $phase = [string]$args[1]
            $outcome = if ($args[0] -ceq 'start') { Start-BoardWorker $phases $phase -StopBoard:$stopBoard } else { Wait-BoardWorker $phases $phase }
        } else { $outcome = Clear-BoardWorkers $phases }
        if (Get-EntryOptionalField $outcome 'updateWarning') {
            Write-Output (Get-BoardMessage 'doctor.update_journal')
            Write-Output '@@warning code=UPDATE_JOURNAL'
        }
        $retained = [string](Get-EntryOptionalField $outcome 'stageRetained')
        if ($retained) {
            Write-Output (Get-BoardMessage 'UPDATE_STAGE_RETAINED')
            Write-Output ('@@warning code=UPDATE_STAGE_RETAINED path=' + $retained)
        }
        Write-Output (Get-BoardMessage $outcome.code @{ hosts = [string](Get-EntryOptionalField $outcome 'hosts'); item = [string](Get-EntryOptionalField $outcome 'item') })
        Write-Output $outcome.lastLine
        exit $outcome.exitCode
    }
    $recordPath = Join-Path $phases 'enable-wsl.json'
    $requestPath = Join-Path $phases 'enable-wsl.request.json'
    $currentPath = Join-Path $phases 'enable-wsl.current'
    $pointer = Read-EntryJson (Join-Path $state 'current.json')
    if ($pointer -and ($pointer.commit -cnotmatch '\A[0-9a-f]{40}\z' -or $pointer.zipSha256 -cnotmatch '\A[0-9a-f]{64}\z')) { throw 'ENTRY_STATE' }

    if ($pointer) {
        if ($null -eq $pointer.PSObject.Properties['manifestSha256']) { Complete-Board 'need-user' 'BOOT_RERUN' 10 }
        $manifestHash = Get-EntryOptionalField $pointer 'manifestSha256'
        if ($manifestHash -isnot [string] -or $manifestHash -cnotmatch '\A[0-9a-f]{64}\z') { throw 'ENTRY_STATE' }
    }

    if ($phase -eq 'status') {
        $lock = Open-EntryLock $phases
        try {
            $record = Read-EntryJson $recordPath
            if ($record) {
                if (![IO.File]::Exists($currentPath) -or $record.attempt -cne ([string](Read-EntryText $currentPath)).Trim()) { Complete-Board 'fail' 'ATTEMPT_MISMATCH' 20 }
                switch ($record.state) {
                    'requested' { Complete-Board 'ok' 'STATUS_RUNNING' 0 }
                    'cancelled' { Complete-Board 'ok' 'STATUS_CANCELLED' 0 }
                    'failed' { Complete-Board 'ok' 'STATUS_FAILED' 0 }
                    'ok' { Complete-Board 'ok' 'STATUS_ENABLED' 0 }
                    default { throw 'ENTRY_STATE' }
                }
            }
            if ([IO.File]::Exists($requestPath)) { Complete-Board 'ok' 'STATUS_RUNNING' 0 }
            if ($pointer) { Complete-Board 'ok' 'STATUS_READY' 0 }
            Complete-Board 'ok' 'STATUS_EMPTY' 0
        } finally { $lock.Dispose() }
    }

    if ($phase -eq 'enable-wsl' -or $phase -eq 'distro') {
        $wsl = Invoke-NativeWslCommand -Arguments @('--status')
        if ((Get-EntryOptionalField $wsl 'Code') -ceq 'NATIVE_UNAVAILABLE') { Complete-Board 'fail' 'NATIVE_UNAVAILABLE' 20 }
        $usable = !$wsl.TimedOut -and $wsl.ExitCode -eq 0
        $distributions = @()
        if ($usable) { $distributions = @(Get-EntryDistributions | Where-Object { $_.DistributionName -ceq 'Ubuntu-24.04' }) }
        if ($phase -eq 'distro') {
            if (!$usable) { Complete-Board 'need-user' 'WSL_MISSING' 10 }
            # The caller starts the named repair, waits, then reruns distro.
            if ($distributions.Count -eq 0) { Complete-Board 'need-user' 'DISTRO_REPAIR' 10 '' 'distro-install' }
            if ($distributions[0].State -ne 1) { Complete-Board 'need-user' 'DISTRO_NOT_READY' 10 }
            if ($distributions[0].Version -ne 2) { Complete-Board 'need-user' 'DISTRO_REPAIR' 10 '' 'distro-version' }
            $version = Invoke-Wsl -User root -Arguments @('/usr/bin/cat', '/etc/os-release') -TimeoutMs 120000
            if ((Get-EntryOptionalField $version 'Code') -ceq 'NATIVE_UNAVAILABLE') { Complete-Board 'fail' 'NATIVE_UNAVAILABLE' 20 }
            if ($version.TimedOut) { Complete-Board 'need-user' 'DISTRO_FIRST_RUN' 10 }
            if ($version.ExitCode -ne 0 -or $version.Stdout -cnotmatch '(?m)^VERSION_ID=(?:"24\.04"|24\.04)\r?$') { Complete-Board 'fail' 'DISTRO_VERSION' 20 }
            $probeTimeout = 120000
            if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_PROBE_TIMEOUT_MS -match '\A[1-9][0-9]{0,5}\z') { $probeTimeout = [int]$env:CAMPAIGN_BOARD_PROBE_TIMEOUT_MS }
            $probe = Invoke-Wsl -User root -Arguments @('/bin/true') -TimeoutMs $probeTimeout
            if ((Get-EntryOptionalField $probe 'Code') -ceq 'NATIVE_UNAVAILABLE') { Complete-Board 'fail' 'NATIVE_UNAVAILABLE' 20 }
            if ($probe.TimedOut) { Complete-Board 'need-user' 'DISTRO_FIRST_RUN' 10 }
            if ($probe.ExitCode -ne 0) { Complete-Board 'fail' 'DISTRO_FAILED' 20 }
            Complete-Board 'ok' 'DISTRO_OK' 0
        }
        if ($usable -and @($distributions | Where-Object { $_.State -eq 1 }).Count -gt 0) { Complete-Board 'skip' 'WSL_PRESENT' 0 }
        if (!(Test-EntryAdministrator)) { Complete-Board 'need-user' 'ADMIN_REQUIRED' 10 }
        if (!$pointer) { throw 'ENTRY_STATE' }
        $release = Join-Path (Join-Path $state 'releases') $pointer.commit
        if ([IO.Path]::GetFullPath((Join-Path $release 'install/windows')) -ine [IO.Path]::GetFullPath($PSScriptRoot)) { throw 'ENTRY_STATE' }
        $lock = Open-EntryLock $phases
        try {
            $previous = Read-EntryJson $requestPath
            $record = Read-EntryJson $recordPath
            if ($previous -and (!$record -or $record.state -eq 'requested')) {
                $age = (Get-EntryNowUnix) - [long]$previous.startedAtUnix
                $previousPid = Get-EntryOptionalField $previous 'elevatedPid'
                $active = if ($previousPid) { (Test-EntryElevatedProcess $previous) -ne $false } else { $age -lt 900 }
                if ($active) {
                    if (!$previousPid) { Complete-Board 'running' 'UAC_WAITING' 30 $previous.attempt }
                    Complete-Board 'running' 'WSL_INSTALLING' 30 $previous.attempt
                }
            }
            $bytes = New-Object byte[] 16
            $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
            try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
            $attempt = [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
            # Fixed executable text: the only substituted token is validated random hex.
            $command = @'
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$local = $env:LOCALAPPDATA
if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and (Test-Path Env:CAMPAIGN_BOARD_LOCALAPPDATA)) { $local = $env:CAMPAIGN_BOARD_LOCALAPPDATA }
$state = Join-Path $local 'CampaignBoard'
RECORD_READERS_TOKEN
$current = Read-EntryJson (Join-Path $state 'current.json')
if ($current.commit -cnotmatch '\A[0-9a-f]{40}\z') { exit 20 }
$release = Join-Path (Join-Path $state 'releases') $current.commit
& (Join-Path $release 'install/windows/elevated-wsl-install.ps1') -Attempt 'ATTEMPT_TOKEN'
'@
            $readers = "function Read-EntryText { ${function:Read-EntryText} }`nfunction Read-EntryJson { ${function:Read-EntryJson} }"
            $command = $command.Replace('RECORD_READERS_TOKEN', $readers).Replace('ATTEMPT_TOKEN', $attempt)
            $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
            $request = @{ attempt = $attempt; startedAtUnix = (Get-EntryNowUnix); encodedCommand = $encoded; elevatedPid = $null; elevatedCreatedUnix = $null }
            Write-AtomicUtf8 -Path $currentPath -Text $attempt
            Write-AtomicUtf8 -Path $requestPath -Text ($request | ConvertTo-Json -Depth 20)
            Write-EntryRecord $phases $request 'requested' $null
        } finally { $lock.Dispose() }
        try {
            if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_ELEVATE) {
                $process = & $env:CAMPAIGN_BOARD_ELEVATE -EncodedCommand $encoded
            } else {
                $powerShell = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
                $psi = New-Object Diagnostics.ProcessStartInfo $powerShell
                $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -EncodedCommand ' + $encoded
                $psi.Verb = 'runas'
                $psi.UseShellExecute = $true
                $psi.WindowStyle = 'Hidden'
                $process = [Diagnostics.Process]::Start($psi)
            }
        } catch {
            $errorValue = $_.Exception; $cancelled = $false
            $cancelMessage = (New-Object ComponentModel.Win32Exception 1223).Message
            while ($errorValue) {
                if ($errorValue -is [ComponentModel.Win32Exception] -and $errorValue.NativeErrorCode -eq 1223) { $cancelled = $true }
                if ($errorValue.Message.Contains($cancelMessage)) { $cancelled = $true }
                $errorValue = $errorValue.InnerException
            }
            $lock = Open-EntryLock $phases
            try {
                if ($cancelled) { Write-EntryRecord $phases $request 'cancelled' 10 }
                else { Write-EntryRecord $phases $request 'failed' 20 }
            } finally { $lock.Dispose() }
            if ($cancelled) { Complete-Board 'need-user' 'UAC_CANCELLED' 10 $attempt }
            Complete-Board 'fail' 'WSL_INSTALL_FAILED' 20 $attempt
        }
        if ($process) {
            try {
                $request.elevatedPid = [int]$process.Id
                $request.elevatedCreatedUnix = Get-EntryElevatedCreatedUnix $request.elevatedPid
                $lock = Open-EntryLock $phases
                try {
                    if (([string](Read-EntryText $currentPath)).Trim() -cne $attempt) { throw 'ATTEMPT_MISMATCH' }
                    Write-AtomicUtf8 -Path $requestPath -Text ($request | ConvertTo-Json -Depth 20)
                } finally { $lock.Dispose() }
            } finally { if ($process -is [Diagnostics.Process]) { $process.Dispose() } }
        }
        Complete-Board 'running' 'UAC_STARTED' 30 $attempt
    }

    $lock = Open-EntryLock $phases
    try { $request = Read-EntryJson $requestPath } finally { $lock.Dispose() }
    if (!$request -or $request.attempt -cnotmatch '\A[0-9a-f]{32}\z') { throw 'ENTRY_STATE' }
    $attempt = $request.attempt
    $budget = 540000
    if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_WAIT_MS -match '\A[1-9][0-9]{0,5}\z') { $budget = [int]$env:CAMPAIGN_BOARD_WAIT_MS }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $lock = Open-EntryLock $phases
        try {
            if (([string](Read-EntryText $currentPath)).Trim() -cne $attempt) { Complete-Board 'fail' 'ATTEMPT_MISMATCH' 20 $attempt }
            $record = Read-EntryJson $recordPath
            if (([string](Read-EntryText $currentPath)).Trim() -cne $attempt) { Complete-Board 'fail' 'ATTEMPT_MISMATCH' 20 $attempt }
            if ($record -and $record.attempt -cne $attempt) { Complete-Board 'fail' 'ATTEMPT_MISMATCH' 20 $attempt }
            $request = Read-EntryJson $requestPath
            if (!$request -or $request.attempt -cne $attempt) { Complete-Board 'fail' 'ATTEMPT_MISMATCH' 20 $attempt }
            $alive = $true
            $elevatedPid = Get-EntryOptionalField $request 'elevatedPid'
            if ($elevatedPid -and (!$record -or $record.state -eq 'requested')) { $alive = (Test-EntryElevatedProcess $request) -ne $false }
        } finally { $lock.Dispose() }
        if ($record) {
            switch ($record.state) {
                'ok' {
                    if (Test-EntryRestart $record) { Complete-Board 'need-user' 'RESTART_REQUIRED' 10 $attempt }
                    Complete-Board 'ok' 'WSL_ENABLED' 0 $attempt
                }
                'failed' {
                    if ((Get-EntryOptionalField $record 'code') -ceq 'ADDTYPE_TEMP') { Complete-Board 'fail' 'ADDTYPE_TEMP' 20 $attempt }
                    if ((Get-EntryOptionalField $record 'code') -ceq 'NATIVE_UNAVAILABLE') { Complete-Board 'fail' 'NATIVE_UNAVAILABLE' 20 $attempt }
                    if (Test-EntryRestart $record) { Complete-Board 'need-user' 'RESTART_REQUIRED' 10 $attempt }
                    Complete-Board 'fail' 'WSL_INSTALL_FAILED' 20 $attempt
                }
                'cancelled' { Complete-Board 'need-user' 'UAC_CANCELLED' 10 $attempt }
                'requested' {}
                default { throw 'ENTRY_STATE' }
            }
        }
        $age = (Get-EntryNowUnix) - [long]$request.startedAtUnix
        if ($elevatedPid) {
            if (!$alive) { Complete-Board 'fail' 'WSL_INSTALL_LOST' 20 $attempt }
        } elseif ($age -ge 900) { Complete-Board 'need-user' 'UAC_PENDING' 10 $attempt }
        $remaining = $budget - [int]$clock.ElapsedMilliseconds
        if ($remaining -le 0) { break }
        Start-Sleep -Milliseconds ([Math]::Min(5000, $remaining))
    } while ($clock.ElapsedMilliseconds -lt $budget)
    if (!$elevatedPid) { Complete-Board 'running' 'UAC_WAITING' 30 $attempt }
    Complete-Board 'running' 'WSL_INSTALLING' 30 $attempt
} catch {
    if ($_.Exception.Message -ceq 'ADDTYPE_TEMP') { Complete-Board 'fail' 'ADDTYPE_TEMP' 20 }
    # Invoke-Native returns this as .Code today; the thrown form is defensive for a future rethrow.
    if ($_.Exception.Message -ceq 'NATIVE_UNAVAILABLE') { Complete-Board 'fail' 'NATIVE_UNAVAILABLE' 20 }
    if ($_.Exception.Message -eq 'ATTEMPT_MISMATCH') { Complete-Board 'fail' 'ATTEMPT_MISMATCH' 20 }
    Complete-Board 'fail' 'ENTRY_STATE' 20
}
