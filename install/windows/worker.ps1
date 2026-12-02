$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib/native.ps1')
. (Join-Path $PSScriptRoot 'lib/entry.ps1')
. (Join-Path $PSScriptRoot 'lib/worker.ps1')
. (Join-Path $PSScriptRoot 'lib/phases.ps1')
. (Join-Path $PSScriptRoot 'lib/network.ps1')
if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_WORKER_BODY_HOOK) { . $env:CAMPAIGN_BOARD_WORKER_BODY_HOOK }
$stopBoard = $args.Count -eq 3 -and $args[0] -ceq 'advance' -and $args[2] -ceq '--stop-board'
if (($args.Count -ne 2 -and !$stopBoard) -or !(Test-WorkerPhase $args[0]) -or $args[1] -cnotmatch '\A[0-9a-f]{32}\z') { exit 2 }
$phase = [string]$args[0]; $attempt = [string]$args[1]
$lock = $null; $owned = $false; $started = $null; $exitCode = 20
try {
    [Environment]::CurrentDirectory = Get-WorkerDirectory
    Set-Location -LiteralPath (Get-WorkerDirectory)
    $phases = Join-Path (Get-EntryRoot) 'phases'
    [void][IO.Directory]::CreateDirectory($phases)
    $base = Join-Path $phases $phase
    if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_WORKER_DELAY_MS -match '\A[1-9][0-9]{0,4}\z') { Start-Sleep -Milliseconds ([int]$env:CAMPAIGN_BOARD_WORKER_DELAY_MS) }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $lock = Open-WorkerLock $base
        if ($lock) { break }
        $marker = Read-EntryJson "$base.started.json"
        if ($marker -and [string]::Equals((Get-WorkerOwnerFieldJson $marker 'attempt'), (Get-WorkerValueKey (Get-WorkerCurrent $base)), [StringComparison]::Ordinal) -and (Test-WorkerIdentity $marker -OwnerPath "$base.started.json") -ne $false) { exit 30 }
        if ($clock.ElapsedMilliseconds -ge 10000) { exit 30 }
        Start-Sleep -Milliseconds 50
    } while ($true)
    if ((Get-WorkerCurrent $base) -cne $attempt) { exit 30 }
    $state = 'UNAVAILABLE'
    $previous = Read-WorkerOwner $lock -ReadState ([ref]$state)
    if ($state -eq 'UNAVAILABLE') { exit 30 }
    if ($previous -and ![string]::Equals((Get-WorkerOwnerFieldJson $previous 'attempt'), (Get-WorkerValueKey $attempt), [StringComparison]::Ordinal) -and (Test-WorkerIdentity $previous -OwnerPath "$base.lock") -ne $false) { exit 30 }
    $state = 'UNAVAILABLE'
    $record = Read-WorkerRecord $base -ReadState ([ref]$state) -ReservationHeld
    if ($state -in @('UNAVAILABLE', 'CORRUPT') -or ($state -eq 'RECORD' -and (Test-WorkerTerminal $record $attempt))) { exit 30 }
    # Recheck admission when a delayed process/task actually claims its reservation.
    # Start publishes ownership before releasing admission, so no competing phase
    # can pass between that publication and this worker taking over.
    try { $admission = Open-EntryLock $phases 'admission.lock' }
    catch { Write-WorkerRecord $base $phase $attempt 'need-user' 'UPDATE_BUSY' 10; exit 10 }
    try {
        if (!(Test-WorkerAdmission $phases $phase)) {
            Write-WorkerRecord $base $phase $attempt 'need-user' 'UPDATE_BUSY' 10
            exit 10
        }
    } finally { $admission.Dispose() }
    $owned = $true
    $started = [DateTime]::UtcNow.ToString('o')
    $owner = Get-WorkerIdentity $PID
    if (!$owner) { $owner = @{ pid = $PID; created = 'UNKNOWN' } }
    $owner.attempt = $attempt
    Write-WorkerOwner $lock $owner
    Write-AtomicUtf8 "$base.started.json" ($owner | ConvertTo-Json -Depth 20) -AllowAclFallback
    Write-WorkerRecord $base $phase $attempt 'running' 'WORKER_RUNNING' 30 $started
    $code = 'DISTRO_REPAIRED'; $status = 'ok'; $exitCode = 0; $hostsText = ''; $updateWarning = $false; $itemText = ''; $stageRetained = ''
    if ($phase -eq 'selftest') {
        $seconds = 5
        if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_SELFTEST_SECONDS -match '\A[0-9]{1,3}\z') { $seconds = [int]$env:CAMPAIGN_BOARD_SELFTEST_SECONDS }
        Start-Sleep -Seconds $seconds
        $code = 'WORKER_SELFTEST'
    } elseif ($phase -cin @('distro-install', 'distro-version')) {
        $arguments = if ($phase -eq 'distro-install') { @('--install', '-d', 'Ubuntu-24.04', '--no-launch') } else { @('--set-version', 'Ubuntu-24.04', '2') }
        $result = Invoke-NativeWslCommand -Arguments $arguments -TimeoutMs 1200000
        if ((Get-EntryOptionalField $result 'Code') -ceq 'NATIVE_UNAVAILABLE') { throw 'NATIVE_UNAVAILABLE' }
        if ($result.TimedOut -or $result.ExitCode -ne 0) { $code = 'DISTRO_FAILED'; $status = 'fail'; $exitCode = 20 }
    } else {
        # Dynamic scope shares the phase deadline with every nested native call.
        # Reserve one minute for terminal publication before the task deadline.
        $phaseWorkerBudget = @{ Clock = [Diagnostics.Stopwatch]::StartNew(); Deadline = ((Get-WorkerPhaseTimeout $phase) - 60000) }
        $result = switch -CaseSensitive ($phase) {
            'ca' { Invoke-PhaseCa }
            'provision' { Invoke-PhaseProvision }
            'clone' { Invoke-PhaseClone }
            'advance' { Invoke-PhaseUpdate -Operation 'advance' -StopBoard:$stopBoard }
            'net-probe' { Invoke-PhaseNetProbe }
            'login-wait' { Invoke-PhaseLoginWait }
            default { Invoke-PhaseLinuxStep $phase }
        }
        $stageRetained = [string](Get-EntryOptionalField $result 'StageRetained')
        if ($phaseWorkerBudget.Clock.ElapsedMilliseconds -ge $phaseWorkerBudget.Deadline -and $result.Code -cnotin @('ADDTYPE_TEMP', 'NATIVE_UNAVAILABLE')) { $result = New-PhaseResult 'fail' 'STEP_TIMEOUT' }
        $status = $result.Status; $code = $result.Code; $exitCode = $result.ExitCode
        $hostsText = [string](Get-EntryOptionalField $result 'Hosts')
        $updateWarning = [bool](Get-EntryOptionalField $result 'UpdateWarning')
        $itemText = [string](Get-EntryOptionalField $result 'Item')
    }
    Write-WorkerRecord $base $phase $attempt $status $code $exitCode $started -Hosts $hostsText -UpdateWarning:$updateWarning -Item $itemText -StageRetained $stageRetained
} catch {
    $exitCode = 20
    $failure = if ($_.Exception.Message -cin @('ADDTYPE_TEMP', 'NATIVE_UNAVAILABLE')) { $_.Exception.Message } else { 'WORKER_FAILED' }
    if ($owned) { try { Write-WorkerRecord $base $phase $attempt 'fail' $failure 20 $started } catch {} }
} finally { if ($lock) { $lock.Dispose() } }
exit $exitCode
