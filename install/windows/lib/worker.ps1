# Shared worker state and foreground dispatch. No stream initialization here.
function Test-WorkerPhase {
    param([string]$Phase)
    if ($Phase -ceq 'selftest') { return ($env:CAMPAIGN_BOARD_TEST -eq '1') }
    return ($Phase -cin @('distro-install', 'distro-version', 'ca', 'provision', 'clone', 'advance', 'net-probe', 'node', 'python', 'claude-install', 'deps', 'browser', 'configure', 'doctor', 'login-wait'))
}

# Sum of sequential call bounds plus publication/native-cleanup margin.
# Keep this table audited against the bodies in win-budgets.test.ts.
function Get-WorkerPhaseTimeout {
    param([string]$Phase)
    # Cold name selection: root install/readback (600000), then at most ten
    # candidates, each passwd + group or owner (240000). Saved names skip it.
    # Provision advances through the same candidates across conflict retries;
    # it can also try one saved name outside that list (eleven user actions).
    # Other bodies: selection, owner install/readback/check, home, then work.
    # net-probe has 15 Windows/both hosts; its cleanup reserve is always usable.
    $bounds = @{
        'distro-install' = @(1200000); 'distro-version' = @(1200000); selftest = @(999000)
        ca = @(15000, 600000, 300000)
        provision = @(3000000, 600000, 1800000, 3300000, 300000)
        advance = @(1500000) # 1800 s total, including setup and publication.
        clone = @(3000000, 720000, 120000, 120000, 720000, 900000)
        'net-probe' = @(3000000, 720000, 120000, 120000, 720000, 330000, 30000)
        node = @(3000000, 720000, 120000, 900000)
        python = @(3000000, 720000, 120000, 900000)
        'claude-install' = @(3000000, 720000, 120000, 1200000)
        deps = @(3000000, 720000, 120000, 1800000)
        browser = @(3000000, 720000, 120000, 1800000)
        configure = @(3000000, 720000, 120000, 120000, 1800000)
        doctor = @(3000000, 720000, 120000, 300000)
        'login-wait' = @(600000)
    }
    if (!(Test-WorkerPhase $Phase)) { throw 'USAGE' }
    # Includes the worker's one-minute terminal-publication reserve.
    $deadline = 300000
    foreach ($bound in $bounds[$Phase]) { $deadline += $bound }
    return [int]$deadline
}

function New-WorkerAttempt {
    $bytes = New-Object byte[] 16
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
}

function Get-WorkerCurrent {
    param([string]$Base, $Clock = $null, [long]$DeadlineMs = [long]::MaxValue,
        [ref]$ReadState, [switch]$ReservationHeld)
    $state = 'UNAVAILABLE'
    $attempt = ([string](Read-EntryText -Path "$Base.current" -Clock $Clock -DeadlineMs $DeadlineMs -ReadState ([ref]$state) -ReservationHeld:$ReservationHeld)).Trim()
    if ($state -eq 'RECORD' -and $attempt -cnotmatch '\A[0-9a-f]{32}\z') { $state = 'CORRUPT' }
    if ($ReadState) { $ReadState.Value = $state }
    if ($state -eq 'RECORD') { return $attempt }
    return ''
}

function Get-WorkerClockTicks {
    # Only used by the Linux test-mode identity path. Cache even a failed probe.
    if (!(Get-Variable -Name WorkerClockTicks -Scope Script -ErrorAction SilentlyContinue)) {
        $script:WorkerClockTicks = 100L
        $exitCode = Get-Variable -Name LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue
        $savedExitCode = if ($exitCode) { $exitCode.Value } else { $null }
        try {
            $hz = 0L
            $tickRate = & /usr/bin/getconf CLK_TCK 2>$null
            if ($LASTEXITCODE -eq 0 -and [long]::TryParse([string]$tickRate, [ref]$hz) -and $hz -gt 0) { $script:WorkerClockTicks = $hz }
        } catch {} finally {
            if ($exitCode) { $global:LASTEXITCODE = $savedExitCode }
            else { Remove-Variable -Name LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue }
        }
    }
    return $script:WorkerClockTicks
}

function Get-WorkerIdentity {
    param([int]$ProcessId, [int]$OperationTimeoutSec = 5)
    $unknown = @{ pid = $ProcessId; created = 'UNKNOWN' }
    try {
        # Non-Windows fixture shells have no Win32_Process provider.
        if (!($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:OS -ne 'Windows_NT')) {
            $process = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $ProcessId" -OperationTimeoutSec $OperationTimeoutSec -ErrorAction Stop
            if (!$process) { return $null }
            if (!$process.CreationDate) { return $unknown }
            return @{ pid = $ProcessId; created = [string]([DateTimeOffset]$process.CreationDate).UtcDateTime.Ticks }
        }
    } catch {}
    # CIM failures do not establish death. StartTime is a local fallback that
    # does not load the WMI provider. Only access denied establishes not ours.
    $process = $null
    try {
        $process = [Diagnostics.Process]::GetProcessById($ProcessId)
        if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:OS -ne 'Windows_NT' -and [IO.File]::Exists('/proc/stat')) {
            # Linux StartTime derives boot time from a fresh uptime sample and
            # jitters across processes. Kernel start ticks and btime are stable.
            $stat = [IO.File]::ReadAllText("/proc/$ProcessId/stat")
            $fields = $stat.Substring($stat.LastIndexOf(')') + 2).Trim() -split '\s+'
            $boot = [regex]::Match([IO.File]::ReadAllText('/proc/stat'), '(?m)^btime ([0-9]+)$')
            $hz = Get-WorkerClockTicks; $startTicks = 0L
            if (!$boot.Success -or $fields.Count -lt 20 -or ![long]::TryParse($fields[19], [ref]$startTicks)) { return $unknown }
            $ticks = 621355968000000000L + ([long]$boot.Groups[1].Value * 10000000L) + [long][Math]::Floor(([decimal]$startTicks * 10000000) / $hz)
            return @{ pid = $ProcessId; created = [string]$ticks }
        }
        return @{ pid = $ProcessId; created = [string]$process.StartTime.ToUniversalTime().Ticks }
    } catch [IO.FileNotFoundException] { return $null }
    catch [IO.DirectoryNotFoundException] { return $null }
    catch [UnauthorizedAccessException] { return $null }
    catch [ComponentModel.Win32Exception] {
        if ($_.Exception.NativeErrorCode -eq 5) { return $null }
        return $unknown
    } catch [ArgumentException] {
        # GetProcessById positively establishes that this PID is gone.
        return $null
    } catch { return $unknown }
    finally { if ($process) { $process.Dispose() } }
}

function Test-WorkerIdentity {
    param($Owner, [int]$OperationTimeoutSec = 5, [string]$OwnerPath = '')
    # Validate persisted metadata before querying. Malformed owners are stale;
    # a well-formed owner whose OS identity cannot be read remains unknown.
    $processId = 0; $created = 0L
    $savedPid = [string](Get-EntryOptionalField $Owner 'pid')
    if ($savedPid -cnotmatch '\A[1-9][0-9]*\z' -or ![int]::TryParse($savedPid, [ref]$processId)) { return $false }
    # Read the field directly so an empty array is not unrolled into null.
    $savedCreated = $null
    if ($Owner -is [Collections.IDictionary]) { $savedCreated = $Owner['created'] }
    elseif ($Owner.PSObject.Properties['created']) { $savedCreated = $Owner.created }
    # Missing creation time still permits proving death or PID reuse. A live
    # process predating the owner file cannot establish a matching identity.
    $unknownCreated = $null -eq $savedCreated -or ($savedCreated -is [string] -and $savedCreated -ceq 'UNKNOWN')
    if (!$unknownCreated) {
        if ($savedCreated -isnot [string] -and $savedCreated -isnot [ValueType]) { return $false }
        if (![long]::TryParse([string]$savedCreated, [ref]$created) -or $created -le 0 -or $created -gt [DateTime]::MaxValue.Ticks) { return $false }
    }
    $writtenTicks = 0L
    if ($unknownCreated -and $OwnerPath) {
        try {
            $written = [IO.File]::GetLastWriteTimeUtc($OwnerPath)
            if ($written.Year -gt 1601) { $writtenTicks = $written.Ticks }
        } catch {}
    }
    try {
        $identity = Get-WorkerIdentity $processId $OperationTimeoutSec
        if ($null -eq $identity) { return $false }
        if (!$identity.created -or [string]$identity.created -ceq 'UNKNOWN') { return $null }
        if ($unknownCreated) {
            # Process creation and NTFS last-write times need a separate 2 s margin.
            if ($writtenTicks -gt 0 -and [decimal]$identity.created -gt ([decimal]$writtenTicks + 20000000)) { return $false }
            return $null
        }
        # CIM may round rather than truncate StartTime's final tick digit.
        return ([Math]::Abs(([decimal]$identity.created - [decimal]$created) / 10) -le 1)
    } catch [UnauthorizedAccessException] { return $false }
    catch [ComponentModel.Win32Exception] {
        if ($_.Exception.NativeErrorCode -eq 5) { return $false }
        return $null
    } catch { return $null }
}

function Open-WorkerLock {
    param([string]$Base, [switch]$ExistingOnly)
    $mode = if ($ExistingOnly) { 'Open' } else { 'OpenOrCreate' }
    try { return [IO.File]::Open("$Base.lock", $mode, 'ReadWrite', 'None') }
    catch [IO.IOException] { return $null }
    catch [UnauthorizedAccessException] { return $null }
}

function Read-WorkerOwner {
    param($Lock, $Clock = $null, [long]$DeadlineMs = [long]::MaxValue, [ref]$ReadState, [ref]$RawText)
    # The caller already holds FileShare.None. Torn/oversized metadata is stale.
    $state = 'UNAVAILABLE'
    $text = $null
    $record = Read-EntryJson -Stream $Lock -Clock $Clock -DeadlineMs $DeadlineMs -ReadState ([ref]$state) -RawText ([ref]$text)
    if ($ReadState) { $ReadState.Value = $state }
    if ($RawText) { $RawText.Value = $text }
    return $record
}

function Get-WorkerValueKey {
    param($Value)
    # Exact keys avoid JSON serialization cost inside the counter commit window.
    # Non-scalars give $null.
    if ($null -eq $Value) { return 'null' }
    if ($Value -is [string]) { return ('s:' + $Value) }
    # Floating point by exact bits; dates and other value types use the raw text.
    if ($Value -is [double]) { return ('v:System.Double:' + [BitConverter]::DoubleToInt64Bits($Value).ToString([Globalization.CultureInfo]::InvariantCulture)) }
    if ($Value -is [float]) { return ('v:System.Single:' + [BitConverter]::ToString([BitConverter]::GetBytes([float]$Value))) }
    if ($Value -is [bool] -or $Value -is [decimal] -or $Value -is [byte] -or $Value -is [sbyte] -or $Value -is [int16] -or
        $Value -is [uint16] -or $Value -is [int] -or $Value -is [uint32] -or $Value -is [long] -or $Value -is [uint64] -or $Value -is [Numerics.BigInteger]) {
        return ('v:' + $Value.GetType().FullName + ':' + [Convert]::ToString($Value, [Globalization.CultureInfo]::InvariantCulture))
    }
    return $null
}

function Get-WorkerOwnerFieldJson {
    param($Owner, [string]$Field, [string]$RawText)
    # Structured identity fields are malformed. Compare their exact file
    # snapshots instead of truncating them through depth-limited serialization.
    $value = $null
    if ($Owner -is [Collections.IDictionary]) { $value = $Owner[$Field] }
    elseif ($null -ne $Owner -and $Owner.PSObject.Properties[$Field]) { $value = $Owner.PSObject.Properties[$Field].Value }
    $key = Get-WorkerValueKey $value
    if ($null -eq $key) { return ('raw:' + $RawText) }
    return $key
}

function Write-WorkerOwner {
    param($Lock, $Owner)
    # Never persist an ambiguous null creation time, even from a launch hook.
    if ($Owner -is [Collections.IDictionary]) {
        if ($null -eq $Owner['created']) { $Owner['created'] = 'UNKNOWN' }
    } else {
        $property = $Owner.PSObject.Properties['created']
        if (!$property -or $null -eq $property.Value) { $Owner | Add-Member -NotePropertyName created -NotePropertyValue 'UNKNOWN' -Force }
    }
    $bytes = (New-Object Text.UTF8Encoding $false).GetBytes(($Owner | ConvertTo-Json -Depth 20 -Compress))
    for ($retry = 0; $retry -lt 20; $retry++) {
        try {
            $Lock.Position = 0; $Lock.SetLength(0)
            $Lock.Write($bytes, 0, $bytes.Length); $Lock.Flush($true)
            return
        } catch [IO.IOException] { if ($retry -eq 19) { throw } }
        catch [UnauthorizedAccessException] { if ($retry -eq 19) { throw } }
        Start-Sleep -Milliseconds 50
    }
}

function Test-WorkerTerminal {
    param($Record, [string]$Attempt)
    return ($Record -and (Get-EntryOptionalField $Record 'attempt') -ceq $Attempt -and (Get-EntryOptionalField $Record 'status') -cne 'running')
}

function New-WorkerResult {
    param([string]$Phase, [string]$Attempt, [string]$Status, [string]$Code, [int]$ExitCode, [string]$Hosts = '', [bool]$UpdateWarning = $false, [string]$Item = '', [string]$StageRetained = '')
    $line = "@@board step=$Phase status=$Status code=$Code"
    if ($Attempt) { $line += " attempt=$Attempt" }
    if ($Hosts) { $line += " hosts=$Hosts" }
    return @{ stageRetained = $StageRetained; item = $Item; updateWarning = $UpdateWarning; hosts = $Hosts; phase = $Phase; attempt = $Attempt; status = $Status; code = $Code; exitCode = $ExitCode; lastLine = $line }
}

function ConvertTo-WorkerResult {
    param($Record, [string]$Phase, [string]$Attempt, [ref]$Valid)
    if ($Valid) { $Valid.Value = $false }
    $invalid = New-WorkerResult $Phase $Attempt 'fail' 'STEP_NO_RESULT' 20
    $status = Get-EntryOptionalField $Record 'status'
    $code = Get-EntryOptionalField $Record 'code'
    $line = Get-EntryOptionalField $Record 'lastLine'
    $item = Get-EntryOptionalField $Record 'item'
    if ($null -ne $item -and ($item -isnot [string] -or ($item -and ($Phase -cne 'advance' -or $code -cne 'UPDATE_FOLDER_IN_USE' -or $item.Length -gt 80 -or $item -cmatch '[@\p{Cc}\p{Cf}]')))) { return $invalid }
    $stageRetained = Get-EntryOptionalField $Record 'stageRetained'
    if ($null -ne $stageRetained -and ($stageRetained -isnot [string] -or ($stageRetained -and ($Phase -cne 'advance' -or $stageRetained -cnotmatch '\A/(?:[A-Za-z0-9._-]+/)*\.campaign-board-upd-tmp-[A-Za-z0-9]{8}\z')))) { return $invalid }
    $warning = Get-EntryOptionalField $Record 'updateWarning'
    if ($null -ne $warning -and ($warning -isnot [bool] -or ($warning -and ($Phase -cne 'doctor' -or $code -cne 'DOCTOR_OK' -or $status -cne 'ok')))) { return $invalid }
    $hostsText = Get-EntryOptionalField $Record 'hosts'
    if ($null -ne $hostsText -and ($hostsText -isnot [string] -or ($hostsText -and $hostsText -cnotmatch '\A[a-z0-9]+(?:[.-][a-z0-9]+)*(?:,[a-z0-9]+(?:[.-][a-z0-9]+)*)*\z'))) { return $invalid }
    if ($status -isnot [string] -or $status -cnotin @('ok', 'skip', 'need-user', 'fail', 'lost') -or
        (Get-EntryOptionalField $Record 'phase') -cne $Phase -or
        (Get-EntryOptionalField $Record 'attempt') -cne $Attempt -or
        $code -isnot [string] -or $code -cnotmatch '\A[A-Z][A-Z0-9_]{1,63}\z') { return $invalid }
    $exitCode = switch -CaseSensitive ($status) { 'ok' { 0 }; 'skip' { 0 }; 'need-user' { 10 }; default { 20 } }
    $recordedExit = Get-EntryOptionalField $Record 'exitCode'
    if ($null -eq $recordedExit -or $recordedExit -is [bool] -or
        $recordedExit -is [string] -or $recordedExit -ne $exitCode) { return $invalid }
    $printedStatus = if ($status -ceq 'lost') { 'fail' } else { $status }
    if ($line -isnot [string] -or $line -cnotmatch '\A@@board step=([a-z-]+) status=(ok|skip|need-user|fail) code=([A-Z][A-Z0-9_]{1,63})(?: attempt=([0-9a-f]{32}))?(?: hosts=([a-z0-9.,-]+))?\z') { return $invalid }
    if ($Matches[1] -cne $Phase -or $Matches[2] -cne $printedStatus -or $Matches[3] -cne $code -or
        ($Matches[4] -and $Matches[4] -cne $Attempt) -or [string]$Matches[5] -cne [string]$hostsText) { return $invalid }
    try { $null = Get-BoardMessage $code } catch { return $invalid }
    if ($Valid) { $Valid.Value = $true }
    return (New-WorkerResult $Phase $Attempt $printedStatus $code $exitCode -Hosts ([string]$hostsText) -UpdateWarning:([bool]$warning) -Item ([string]$item) -StageRetained ([string]$stageRetained))
}

function Read-WorkerRecord {
    param([string]$Base, $Clock = $null, [long]$DeadlineMs = [long]::MaxValue,
        [ref]$ReadState, [switch]$ReservationHeld)
    $state = 'UNAVAILABLE'
    $record = Read-EntryJson "$Base.json" -Clock $Clock -DeadlineMs $DeadlineMs -ReadState ([ref]$state) -ReservationHeld:$ReservationHeld
    if ($state -eq 'RECORD') {
        $phase = [IO.Path]::GetFileName($Base)
        $attempt = [string](Get-EntryOptionalField $record 'attempt')
        $status = Get-EntryOptionalField $record 'status'
        $valid = $attempt -cmatch '\A[0-9a-f]{32}\z'
        if ($status -ceq 'running') {
            $valid = $valid -and (Get-EntryOptionalField $record 'phase') -ceq $phase -and
                (Get-EntryOptionalField $record 'code') -ceq 'WORKER_RUNNING' -and
                (Get-EntryOptionalField $record 'exitCode') -is [ValueType] -and
                (Get-EntryOptionalField $record 'exitCode') -isnot [bool] -and
                (Get-EntryOptionalField $record 'exitCode') -eq 30 -and
                (Get-EntryOptionalField $record 'lastLine') -ceq "@@board step=$phase status=running code=WORKER_RUNNING attempt=$attempt"
        } else {
            $terminalValid = $false
            $null = ConvertTo-WorkerResult $record $phase $attempt -Valid ([ref]$terminalValid)
            $valid = $valid -and $terminalValid
        }
        if (!$valid) { $state = 'CORRUPT' }
    }
    if ($ReadState) { $ReadState.Value = $state }
    return $record
}

function Write-WorkerRecord {
    param([string]$Base, [string]$Phase, [string]$Attempt, [string]$Status, [string]$Code, [int]$ExitCode, $StartedAt = $null, $Clock = $null, [long]$DeadlineMs = [long]::MaxValue, [string]$Hosts = '', [bool]$UpdateWarning = $false, [string]$Item = '', [string]$StageRetained = '')
    if ((Get-WorkerCurrent $Base -Clock $Clock -DeadlineMs $DeadlineMs -ReservationHeld) -cne $Attempt) { return }
    $record = New-WorkerResult $Phase $Attempt $Status $Code $ExitCode -Hosts $Hosts -UpdateWarning:$UpdateWarning -Item $Item -StageRetained $StageRetained
    $record.startedAt = $StartedAt
    $record.endedAt = if ($Status -eq 'running') { $null } else { [DateTime]::UtcNow.ToString('o') }
    if ($Status -eq 'lost') { $record.lastLine = "@@board step=$Phase status=fail code=$Code attempt=$Attempt" }
    $record.message = Get-BoardMessage $Code @{ hosts = $Hosts; item = $Item }
    Write-AtomicUtf8 "$Base.json" ($record | ConvertTo-Json -Depth 20) -AllowAclFallback -Clock $Clock -DeadlineMs $DeadlineMs
}

function Set-WorkerLost {
    param([string]$Base, [string]$Phase, [string]$Attempt, [ref]$Reconciled, $Clock = $null, [long]$DeadlineMs = [long]::MaxValue)
    if ($Reconciled) { $Reconciled.Value = $false }
    if (!$Attempt) { if ($Reconciled) { $Reconciled.Value = $true }; return }
    $state = 'UNAVAILABLE'
    $record = Read-WorkerRecord $Base -Clock $Clock -DeadlineMs $DeadlineMs -ReadState ([ref]$state) -ReservationHeld
    if ($state -eq 'UNAVAILABLE') { return }
    if ($state -ne 'RECORD' -or !(Test-WorkerTerminal $record $Attempt)) {
        $started = if ($record -and (Get-EntryOptionalField $record 'attempt') -ceq $Attempt) { Get-EntryOptionalField $record 'startedAt' } else { $null }
        Write-WorkerRecord $Base $Phase $Attempt 'lost' 'WORKER_LOST' 20 $started -Clock $Clock -DeadlineMs $DeadlineMs
        Remove-WorkerTask "CampaignBoard-$Phase-$Attempt" -Clock $Clock -DeadlineMs $DeadlineMs
    }
    if ($Reconciled) { $Reconciled.Value = $true }
}

function Get-WorkerDirectory {
    return [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../..'))
}

function Get-WorkerEncodedCommand {
    param([string]$Phase, [string]$Attempt, [string]$TaskName = '', [string]$RegisteredUser = '', [switch]$StopBoard)
    if ($TaskName -and $TaskName -cnotmatch '\ACampaignBoard-(selftest|distro-install|distro-version|ca|provision|clone|advance|net-probe|node|python|claude-install|deps|browser|configure|doctor|login-wait)-[0-9a-f]{32}\z') { throw 'ENTRY_STATE' }
    if ($TaskName -and !$RegisteredUser) {
        try {
            $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
            try { $RegisteredUser = $identity.Name } finally { $identity.Dispose() }
        } catch {}
    }
    # CIM and Task Scheduler do not inherit the caller's environment. Carry only
    # the state root and explicitly gated test settings, encoded as inert JSON.
    $settings = @{ LOCALAPPDATA = $env:LOCALAPPDATA }
    if ($env:CAMPAIGN_BOARD_TEST -eq '1') {
        foreach ($item in Get-ChildItem Env:CAMPAIGN_BOARD_*) { $settings[$item.Name] = $item.Value }
    }
    $config = @{ script = (Join-Path (Split-Path $PSScriptRoot -Parent) 'worker.ps1'); phase = $Phase; attempt = $Attempt
        arguments = @(); environment = $settings; directory = (Get-WorkerDirectory); task = $TaskName; registeredUser = $RegisteredUser }
    if ($StopBoard) { $config.arguments = @('--stop-board') }
    $payload = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($config | ConvertTo-Json -Depth 20 -Compress)))
    $command = @'
$ProgressPreference = 'SilentlyContinue'
function Test-WorkerTaskOwner { OWNER_HELPER_TOKEN }
$ErrorActionPreference = 'Stop'
$result = 20
$registeredUser = ''
try {
    $config = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('PAYLOAD_TOKEN')) | ConvertFrom-Json
    $registeredUser = [string]$config.registeredUser
    foreach ($item in $config.environment.PSObject.Properties) { [Environment]::SetEnvironmentVariable($item.Name, [string]$item.Value, 'Process') }
    [Environment]::CurrentDirectory = $config.directory
    Set-Location -LiteralPath $config.directory
    $workerArguments = @($config.phase, $config.attempt) + @($config.arguments)
    & $config.script @workerArguments
    $result = $LASTEXITCODE
} finally {
    # The task token remains available even if decoding or Set-Location fails.
    if ('TASK_TOKEN') {
        $session = $null
        try {
            $session = New-CimSession -OperationTimeoutSec 20 -ErrorAction Stop
            $task = Get-ScheduledTask -TaskName 'TASK_TOKEN' -TaskPath '\' -CimSession $session -ErrorAction Stop
            if (Test-WorkerTaskOwner $task -RegisteredUser $registeredUser) {
                Unregister-ScheduledTask -TaskName 'TASK_TOKEN' -TaskPath '\' -CimSession $session -Confirm:$false -ErrorAction Stop | Out-Null
            }
        } catch {} finally { if ($session) { $session.Dispose() } }
    }
}
exit $result
'@
    return [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command.Replace('OWNER_HELPER_TOKEN', ${function:Test-WorkerTaskOwner}.ToString()).Replace('PAYLOAD_TOKEN', $payload).Replace('TASK_TOKEN', $TaskName)))
}

function Start-WorkerProcess {
    param([string]$EncodedCommand, $Clock = $null)
    if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_WORKER_START_HOOK) {
        return (& $env:CAMPAIGN_BOARD_WORKER_START_HOOK -EncodedCommand $EncodedCommand)
    }
    # CREATE_NEW_CONSOLE with a hidden window, pending supervisor confirmation.
    $startup = Get-CimClass -ClassName Win32_ProcessStartup -OperationTimeoutSec 20 -ErrorAction Stop | New-CimInstance -ClientOnly -OperationTimeoutSec 20 -Property @{ CreateFlags = [uint32]16; ShowWindow = [uint16]0 }
    $executable = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
    $command = (ConvertTo-WindowsArgument $executable) + ' -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + $EncodedCommand
    $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $command; ProcessStartupInformation = $startup; CurrentDirectory = (Get-WorkerDirectory) } -OperationTimeoutSec 20 -ErrorAction Stop
    if ($created.ReturnValue -ne 0) { return $null }
    if ($Clock) {
        try { return (Get-AdmissionIdentity ([int]$created.ProcessId) $Clock) }
        catch {
            if ($_.Exception.Message -cne 'UPDATE_BUSY') { throw }
            # Create succeeded. Preserve the PID even when its identity lookup
            # exhausted admission, so the next start cannot assume it is dead.
            return @{ pid = [int]$created.ProcessId; created = 'UNKNOWN' }
        }
    }
    return (Get-WorkerIdentity ([int]$created.ProcessId))
}

function Start-WorkerTask {
    param([string]$Phase, [string]$Attempt, [string]$TaskName, [switch]$StopBoard)
    $encoded = Get-WorkerEncodedCommand $Phase $Attempt $TaskName -StopBoard:$StopBoard
    if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_WORKER_TASK_HOOK) {
        return (& $env:CAMPAIGN_BOARD_WORKER_TASK_HOOK -EncodedCommand $encoded -TaskName $TaskName)
    }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try { $user = $identity.Name } finally { $identity.Dispose() }
    $encoded = Get-WorkerEncodedCommand $Phase $Attempt $TaskName -StopBoard:$StopBoard -RegisteredUser $user
    $session = $null
    try {
        # ScheduledTasks cmdlets expose their operation timeout via CimSession.
        $session = New-CimSession -OperationTimeoutSec 20 -ErrorAction Stop
        $executable = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
        $action = New-ScheduledTaskAction -Execute $executable -Argument ('-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand ' + $encoded) -WorkingDirectory (Get-WorkerDirectory) -CimSession $session -ErrorAction Stop
        $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited -CimSession $session -ErrorAction Stop
        $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds ((Get-WorkerPhaseTimeout $Phase) / 1000)) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -CimSession $session -ErrorAction Stop
        $null = Register-ScheduledTask -TaskName $TaskName -Action $action -Principal $principal -Settings $settings -CimSession $session -ErrorAction Stop
        Start-ScheduledTask -TaskName $TaskName -CimSession $session -ErrorAction Stop
    } finally { if ($session) { $session.Dispose() } }
    return $null
}

function Test-WorkerTaskOwner {
    param($Task, [switch]$SkipNameResolution, [string]$RegisteredUser = '')
    $identity = $null; $resolver = $null; $pending = $null
    try {
        $userId = [string]$Task.Principal.UserId
        if (!$userId) { return $false }
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        if ($userId -match '^S-1-') {
            return ([Security.Principal.SecurityIdentifier]::new($userId).Value -eq $identity.User.Value)
        }
        # Only the exact-task wrapper supplies the name used at registration.
        if ($RegisteredUser -and $userId -ieq $RegisteredUser) { return $true }
        if ($SkipNameResolution) { return $false }
        $hook = ''
        if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_WORKER_TRANSLATE_HOOK) { $hook = $env:CAMPAIGN_BOARD_WORKER_TRANSLATE_HOOK }
        $resolver = [PowerShell]::Create()
        $null = $resolver.AddScript({
            param($Name, $Hook)
            if ($Hook) { return (& $Hook $Name) }
            return ([Security.Principal.NTAccount]::new($Name)).Translate([Security.Principal.SecurityIdentifier]).Value
        }).AddArgument($userId).AddArgument($hook)
        $pending = $resolver.BeginInvoke()
        if (!$pending.AsyncWaitHandle.WaitOne(5000)) {
            # Synchronous Stop/Dispose can wait for a blocked native lookup.
            # Request cancellation without waiting; process exit reclaims it.
            $null = $resolver.BeginStop($null, $null)
            $resolver = $null
            return $false
        }
        $resolved = @($resolver.EndInvoke($pending))
        return ($resolved.Count -eq 1 -and [string]$resolved[0] -eq $identity.User.Value)
    } catch { return $false }
    finally {
        if ($resolver) { $resolver.Dispose() }
        if ($identity) { $identity.Dispose() }
    }
}

function Remove-WorkerTask {
    param([string]$TaskName = '', $Clock = $null, [long]$DeadlineMs = [long]::MaxValue, [switch]$SkipNameResolution)
    if ($Clock -and $Clock.ElapsedMilliseconds -ge $DeadlineMs) { return }
    $pattern = '\ACampaignBoard-(selftest|distro-install|distro-version|ca|provision|clone|advance|net-probe|node|python|claude-install|deps|browser|configure|doctor|login-wait)-[0-9a-f]{32}\z'
    if ($TaskName -and $TaskName -cnotmatch $pattern) { return }
    if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_WORKER_TASK_HOOK) {
        $operation = if ($TaskName) { 'remove' } else { 'clean' }
        $null = & $env:CAMPAIGN_BOARD_WORKER_TASK_HOOK -Operation $operation -TaskName $TaskName
        return
    }
    $session = $null
    try {
        $timeout = if ($Clock) { 1 } else { 20 }
        $session = New-CimSession -OperationTimeoutSec $timeout -ErrorAction Stop
        if ($Clock -and $Clock.ElapsedMilliseconds -ge $DeadlineMs) { return }
        $filter = if ($TaskName) { $TaskName } else { 'CampaignBoard-*' }
        foreach ($task in @(Get-ScheduledTask -TaskName $filter -TaskPath '\' -CimSession $session -ErrorAction Stop)) {
            if ($Clock -and $Clock.ElapsedMilliseconds -ge $DeadlineMs) { return }
            if ($task.TaskName -cmatch $pattern -and $task.State -notin @('Running', 'Queued') -and (Test-WorkerTaskOwner $task -SkipNameResolution:($SkipNameResolution -or $null -ne $Clock))) {
                if ($Clock -and $Clock.ElapsedMilliseconds -ge $DeadlineMs) { return }
                try { Unregister-ScheduledTask -TaskName $task.TaskName -TaskPath '\' -CimSession $session -Confirm:$false -ErrorAction Stop | Out-Null } catch {}
            }
        }
    } catch {} finally { if ($session) { $session.Dispose() } }
}

function Wait-WorkerMarker {
    param([string]$Base, [string]$Attempt)
    $budget = 20000
    if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_WORKER_MARKER_MS -match '\A[1-9][0-9]{0,4}\z') { $budget = [Math]::Min(20000, [int]$env:CAMPAIGN_BOARD_WORKER_MARKER_MS) }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $marker = Read-EntryJson "$Base.started.json"
        if ($marker -and [string]::Equals((Get-WorkerOwnerFieldJson $marker 'attempt'), (Get-WorkerValueKey $Attempt), [StringComparison]::Ordinal)) { return $true }
        Start-Sleep -Milliseconds ([Math]::Min(50, [Math]::Max(1, $budget - $clock.ElapsedMilliseconds)))
    } while ($clock.ElapsedMilliseconds -lt $budget)
    return $false
}

# Called only while admission.lock is held. A held reservation or an owner whose
# pid/creation time is live (or unknown) blocks admission, including queued tasks.
function Get-AdmissionIdentity {
    param([int]$ProcessId, $Clock)
    $remaining = 15000 - $Clock.ElapsedMilliseconds
    if ($remaining -lt 1000) { throw 'UPDATE_BUSY' }
    $seconds = [int][Math]::Min(5, [Math]::Floor($remaining / 1000))
    $owner = Get-WorkerIdentity $ProcessId -OperationTimeoutSec $seconds
    if ($Clock.ElapsedMilliseconds -ge 15000) { throw 'UPDATE_BUSY' }
    return $owner
}

function Test-AdmissionOwner {
    param($Owner, [string]$OwnerPath, $Clock, [int]$Deadline)
    # Do not begin a provider call unless its whole timeout fits. Unknown or
    # over-budget identity fails closed, with at most fifteen seconds in total.
    $remaining = $Deadline - $Clock.ElapsedMilliseconds
    if ($remaining -lt 1000) { return $null }
    $seconds = [int][Math]::Min(5, [Math]::Floor($remaining / 1000))
    $alive = Test-WorkerIdentity $Owner -OperationTimeoutSec $seconds -OwnerPath $OwnerPath
    if ($Clock.ElapsedMilliseconds -ge $Deadline) { return $null }
    return $alive
}

function Test-WorkerAdmission {
    param([string]$Phases, [string]$Phase, [switch]$IncludeSelf, $Clock = $null)
    if (!$Clock) { $Clock = [Diagnostics.Stopwatch]::StartNew() }
    $deadline = 15000
    $names = if ($Phase -ceq 'advance') {
        @('selftest', 'distro-install', 'distro-version', 'ca', 'provision', 'clone', 'advance', 'net-probe', 'node', 'python', 'claude-install', 'deps', 'browser', 'configure', 'doctor', 'login-wait')
    } else { @('advance') }
    foreach ($name in $names) {
        if (!$IncludeSelf -and $name -ceq $Phase) { continue }
        if ($Clock.ElapsedMilliseconds -ge $deadline) { return $false }
        $base = Join-Path $Phases $name
        $reservation = $null; $ownerLock = $null
        try {
            $reservation = [IO.File]::Open("$base.entry.lock", 'OpenOrCreate', 'ReadWrite', 'None')
            if ([IO.File]::Exists("$base.lock")) {
                $ownerLock = Open-WorkerLock $base -ExistingOnly
                if (!$ownerLock) { return $false }
                $state = 'UNAVAILABLE'
                $owner = Read-WorkerOwner $ownerLock -Clock $Clock -DeadlineMs $deadline -ReadState ([ref]$state)
                if ($state -eq 'UNAVAILABLE' -or (Test-AdmissionOwner $owner "$base.lock" $Clock $deadline) -ne $false) { return $false }
            }
            $state = 'UNAVAILABLE'
            $marker = Read-EntryJson "$base.started.json" -Clock $Clock -DeadlineMs $deadline -ReadState ([ref]$state) -ReservationHeld
            if ($state -eq 'UNAVAILABLE' -or (Test-AdmissionOwner $marker "$base.started.json" $Clock $deadline) -ne $false) { return $false }
        } catch { return $false }
        finally { if ($ownerLock) { $ownerLock.Dispose() }; if ($reservation) { $reservation.Dispose() } }
    }
    return ($Clock.ElapsedMilliseconds -lt $deadline)
}

function Start-BoardWorker {
    param([string]$Phases, [string]$Phase, [switch]$StopBoard, $Clock = $null)
    $base = Join-Path $Phases $Phase
    $admissionClock = if ($Clock) { $Clock } else { [Diagnostics.Stopwatch]::StartNew() }
    try { $admission = Open-EntryLock $Phases 'admission.lock' }
    catch { return (New-WorkerResult $Phase '' 'need-user' 'UPDATE_BUSY' 10) }
    if (!(Test-WorkerAdmission $Phases $Phase -IncludeSelf -Clock $admissionClock)) {
        $admission.Dispose()
        return (New-WorkerResult $Phase '' 'need-user' 'UPDATE_BUSY' 10)
    }
    $entry = $null; $lock = $null; $created = $null
    try {
        $entry = Open-EntryLock $Phases "$Phase.entry.lock"
        $lock = Open-WorkerLock $base
        $state = 'UNAVAILABLE'
        $attempt = Get-WorkerCurrent $base -Clock $admissionClock -DeadlineMs 15000 -ReadState ([ref]$state) -ReservationHeld
        if ($state -eq 'UNAVAILABLE') { return (New-WorkerResult $Phase '' 'running' 'WORKER_RUNNING' 30) }
        if (!$lock) { return (New-WorkerResult $Phase $attempt 'running' 'WORKER_RUNNING' 30) }
        $owner = Read-WorkerOwner $lock -Clock $admissionClock -DeadlineMs 15000 -ReadState ([ref]$state)
        if (15000 - $admissionClock.ElapsedMilliseconds -lt 1000) { return (New-WorkerResult $Phase $attempt 'need-user' 'UPDATE_BUSY' 10) }
        $alive = Test-AdmissionOwner $owner -OwnerPath "$base.lock" -Clock $admissionClock -Deadline 15000
        if ($admissionClock.ElapsedMilliseconds -ge 15000) { return (New-WorkerResult $Phase $attempt 'need-user' 'UPDATE_BUSY' 10) }
        if ($state -eq 'UNAVAILABLE' -or $alive -ne $false) { return (New-WorkerResult $Phase $attempt 'running' 'WORKER_RUNNING' 30) }
        $state = 'UNAVAILABLE'
        $null = Read-WorkerRecord $base -Clock $admissionClock -DeadlineMs 15000 -ReadState ([ref]$state) -ReservationHeld
        if ($state -eq 'UNAVAILABLE') { return (New-WorkerResult $Phase $attempt 'running' 'WORKER_RUNNING' 30) }
        $reconciled = $false
        Set-WorkerLost $base $Phase $attempt -Clock $admissionClock -DeadlineMs 15000 -Reconciled ([ref]$reconciled)
        if (!$reconciled) { return (New-WorkerResult $Phase $attempt 'running' 'WORKER_RUNNING' 30) }
        # No valid current means Set-WorkerLost cannot publish a terminal guard.
        # Both locks are held and the saved owner is gone, so remove corruption
        # here before launching. The worker itself must stop on corrupt status.
        if (!$attempt -and $state -eq 'CORRUPT') {
            try { [IO.File]::Delete("$base.json") }
            catch [IO.IOException] { return (New-WorkerResult $Phase '' 'running' 'WORKER_RUNNING' 30) }
            catch [UnauthorizedAccessException] { return (New-WorkerResult $Phase '' 'running' 'WORKER_RUNNING' 30) }
        }
        $owner = Get-AdmissionIdentity $PID $admissionClock
        $attempt = New-WorkerAttempt
        Write-AtomicUtf8 "$base.current" $attempt -AllowAclFallback
        # Publish the launcher's identity until Create returns. A killed launcher
        # releases both handles; a queued worker still checks current on entry.
        if (!$owner) { $owner = @{ pid = $PID; created = 'UNKNOWN' } }
        $owner.attempt = $attempt
        Write-WorkerOwner $lock $owner
        try { $created = Start-WorkerProcess (Get-WorkerEncodedCommand $Phase $attempt -StopBoard:$StopBoard) -Clock $admissionClock } catch { if ($_.Exception.Message -cin @('ADDTYPE_TEMP', 'NATIVE_UNAVAILABLE')) { throw }; $created = $null }
        $owner = @{ attempt = $attempt; pid = $null; created = $null }
        if ($created) { $owner.pid = $created.pid; $owner.created = Get-EntryOptionalField $created 'created' }
        Write-WorkerOwner $lock $owner
        # If Create succeeded, retain its identity through the marker wait even
        # when the identity lookup exhausted the admission budget.
    } catch {
        if ($_.Exception.Message -ceq 'UPDATE_BUSY') { return (New-WorkerResult $Phase '' 'need-user' 'UPDATE_BUSY' 10) }
        throw
    } finally { if ($lock) { $lock.Dispose() }; if ($entry) { $entry.Dispose() }; if ($admission) { $admission.Dispose(); $admission = $null } }
    if (Wait-WorkerMarker $base $attempt) { return (New-WorkerResult $Phase $attempt 'start' 'WORKER_STARTED' 0) }
    # Keep the process identity returned by Create: never discover a substitute.
    if ((Test-WorkerIdentity $created) -ne $false) { return (New-WorkerResult $Phase $attempt 'running' 'WORKER_RUNNING' 30) }
    $admissionClock = if ($Clock) { $Clock } else { [Diagnostics.Stopwatch]::StartNew() }
    try { $admission = Open-EntryLock $Phases 'admission.lock' }
    catch { return (New-WorkerResult $Phase '' 'need-user' 'UPDATE_BUSY' 10) }
    if (!(Test-WorkerAdmission $Phases $Phase -Clock $admissionClock)) {
        $admission.Dispose()
        return (New-WorkerResult $Phase '' 'need-user' 'UPDATE_BUSY' 10)
    }
    $entry = $null; $lock = $null
    $taskName = ''; $replacement = ''; $taskCreated = $null
    try {
        $entry = Open-EntryLock $Phases "$Phase.entry.lock"
        if ((Get-WorkerCurrent $base -Clock $admissionClock -DeadlineMs 15000 -ReservationHeld) -cne $attempt) { return (New-WorkerResult $Phase (Get-WorkerCurrent $base -Clock $admissionClock -DeadlineMs 15000 -ReservationHeld) 'running' 'WORKER_RUNNING' 30) }
        $lock = Open-WorkerLock $base
        if (!$lock) { return (New-WorkerResult $Phase $attempt 'running' 'WORKER_RUNNING' 30) }
        $state = 'UNAVAILABLE'
        $owner = Read-WorkerOwner $lock -Clock $admissionClock -DeadlineMs 15000 -ReadState ([ref]$state)
        if (15000 - $admissionClock.ElapsedMilliseconds -lt 1000) { return (New-WorkerResult $Phase $attempt 'need-user' 'UPDATE_BUSY' 10) }
        $alive = Test-AdmissionOwner $owner -OwnerPath "$base.lock" -Clock $admissionClock -Deadline 15000
        if ($admissionClock.ElapsedMilliseconds -ge 15000) { return (New-WorkerResult $Phase $attempt 'need-user' 'UPDATE_BUSY' 10) }
        if ($state -eq 'UNAVAILABLE' -or $alive -ne $false) { return (New-WorkerResult $Phase $attempt 'running' 'WORKER_RUNNING' 30) }
        $state = 'UNAVAILABLE'
        $record = Read-WorkerRecord $base -Clock $admissionClock -DeadlineMs 15000 -ReadState ([ref]$state) -ReservationHeld
        if ($state -eq 'UNAVAILABLE') { return (New-WorkerResult $Phase '' 'running' 'WORKER_RUNNING' 30) }
        if ($state -eq 'RECORD' -and (Test-WorkerTerminal $record $attempt)) { return (ConvertTo-WorkerResult $record $Phase $attempt) }
        if ($record -and (Get-EntryOptionalField $record 'attempt') -ceq $attempt) {
            $reconciled = $false
            Set-WorkerLost $base $Phase $attempt -Clock $admissionClock -DeadlineMs 15000 -Reconciled ([ref]$reconciled)
            if (!$reconciled) { return (New-WorkerResult $Phase $attempt 'running' 'WORKER_RUNNING' 30) }
            return (New-WorkerResult $Phase $attempt 'fail' 'WORKER_LOST' 20)
        }
        $reconciled = $false
        Set-WorkerLost $base $Phase $attempt -Clock $admissionClock -DeadlineMs 15000 -Reconciled ([ref]$reconciled)
        if (!$reconciled) { return (New-WorkerResult $Phase $attempt 'running' 'WORKER_RUNNING' 30) }
        $owner = Get-AdmissionIdentity $PID $admissionClock
        $replacement = New-WorkerAttempt
        Write-AtomicUtf8 "$base.current" $replacement -AllowAclFallback
        $taskName = "CampaignBoard-$Phase-$replacement"
        if (!$owner) { $owner = @{ pid = $PID; created = 'UNKNOWN' } }
        $owner.attempt = $replacement
        Write-WorkerOwner $lock $owner
        try { $taskCreated = Start-WorkerTask $Phase $replacement $taskName -StopBoard:$StopBoard } catch { if ($_.Exception.Message -cin @('ADDTYPE_TEMP', 'NATIVE_UNAVAILABLE')) { throw }; $taskCreated = $null }
        # The task can be queued without a PID. The launcher reserves ownership
        # until its bounded marker wait finishes, preventing a competing start.
        if ($taskCreated) { $taskCreated.attempt = $replacement; Write-WorkerOwner $lock $taskCreated }
    } catch {
        if ($_.Exception.Message -ceq 'UPDATE_BUSY') { return (New-WorkerResult $Phase '' 'need-user' 'UPDATE_BUSY' 10) }
        throw
    } finally { if ($lock) { $lock.Dispose() }; if ($entry) { $entry.Dispose() }; if ($admission) { $admission.Dispose(); $admission = $null } }
    if (Wait-WorkerMarker $base $replacement) { return (New-WorkerResult $Phase $replacement 'start' 'WORKER_STARTED' 0) }
    if ((Test-WorkerIdentity $taskCreated) -ne $false) { return (New-WorkerResult $Phase $replacement 'running' 'WORKER_RUNNING' 30) }
    $entry = Open-EntryLock $Phases "$Phase.entry.lock"; $lock = $null
    try {
        if ((Get-WorkerCurrent $base -ReservationHeld) -cne $replacement) { return (New-WorkerResult $Phase (Get-WorkerCurrent $base -ReservationHeld) 'running' 'WORKER_RUNNING' 30) }
        $lock = Open-WorkerLock $base
        if (!$lock) { return (New-WorkerResult $Phase $replacement 'running' 'WORKER_RUNNING' 30) }
        $state = 'UNAVAILABLE'
        $record = Read-WorkerRecord $base -ReadState ([ref]$state) -ReservationHeld
        if ($state -eq 'UNAVAILABLE') { return (New-WorkerResult $Phase '' 'running' 'WORKER_RUNNING' 30) }
        if ($state -eq 'RECORD' -and (Test-WorkerTerminal $record $replacement)) { return (ConvertTo-WorkerResult $record $Phase $replacement) }
        Write-WorkerRecord $base $Phase $replacement 'need-user' 'WORKER_BLOCKED' 10
        Write-WorkerOwner $lock @{ attempt = $replacement; pid = $null; created = $null }
        Remove-WorkerTask $taskName
        return (New-WorkerResult $Phase $replacement 'need-user' 'WORKER_BLOCKED' 10)
    } finally { if ($lock) { $lock.Dispose() }; if ($entry) { $entry.Dispose() }; if ($admission) { $admission.Dispose(); $admission = $null } }
}

function Wait-BoardWorker {
    param([string]$Phases, [string]$Phase)
    $base = Join-Path $Phases $Phase
    $budget = 110000
    if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_WAIT_MS -match '\A[1-9][0-9]{0,5}\z') { $budget = [Math]::Min(110000, [int]$env:CAMPAIGN_BOARD_WAIT_MS) }
    # Reserve two seconds for an in-flight operation. Tiny fixture budgets use
    # the full test window so the final-sleep race can be exercised quickly.
    $deadline = if ($budget -gt 2000) { $budget - 2000 } else { $budget }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $timing = @{ Clock = $clock; DeadlineMs = $deadline }
    $unknownOnly = $true; $unknownAttempt = ''; $unknownOwner = $null; $unknownText = $null
    $waitToken = New-WorkerAttempt; $counterStarted = $false; $previousCount = 0; $previousAttempt = ''
    while ($clock.ElapsedMilliseconds -lt $deadline) {
        $entry = $null; $lock = $null; $observedUnknown = $false; $cut = $false; $queried = $false
        try {
            # Every break leaves this iteration through finally and the bounded
            # polling sleep. Unavailable records never become absent records.
            do {
                try { $entry = Open-EntryLock $Phases "$Phase.entry.lock" 100 @timing }
                catch [IO.IOException] {
                    if ($clock.ElapsedMilliseconds -ge $deadline) { $cut = $true }
                    break
                }
                if ($clock.ElapsedMilliseconds -ge $deadline) { $cut = $true; break }
                if (!$entry) { break }
                if (!$counterStarted) {
                    $counterState = 'UNAVAILABLE'
                    $counter = Read-EntryJson "$base.unknown.json" @timing -ReadState ([ref]$counterState) -ReservationHeld
                    if ($counterState -eq 'UNAVAILABLE') { $unknownOnly = $false }
                    $count = 0
                    $previousAttempt = [string](Get-EntryOptionalField $counter 'attempt')
                    if ([int]::TryParse([string](Get-EntryOptionalField $counter 'count'), [ref]$count) -and $count -ge 0 -and $count -le 3) { $previousCount = $count }
                    # An interrupted, overlapping, or non-unknown wait breaks the
                    # consecutive sequence. Only this wait token can commit it.
                    # A failed read also interrupts the sequence. Replacement
                    # may still succeed, so always attempt the zero-count claim.
                    try { Write-AtomicUtf8 "$base.unknown.json" (@{ attempt = $previousAttempt; count = 0; token = $waitToken } | ConvertTo-Json -Depth 20 -Compress) -AllowAclFallback @timing }
                    catch [IO.IOException] { $unknownOnly = $false }
                    catch [UnauthorizedAccessException] { $unknownOnly = $false }
                    $counterStarted = $true
                }
                $currentState = 'UNAVAILABLE'; $recordState = 'UNAVAILABLE'
                $attempt = Get-WorkerCurrent $base @timing -ReadState ([ref]$currentState) -ReservationHeld
                if ($clock.ElapsedMilliseconds -ge $deadline) { $cut = $true; break }
                if ($currentState -eq 'UNAVAILABLE') { break }
                $record = Read-WorkerRecord $base @timing -ReadState ([ref]$recordState) -ReservationHeld
                if ($clock.ElapsedMilliseconds -ge $deadline) { $cut = $true; break }
                if ($recordState -eq 'UNAVAILABLE') { break }
                if ($recordState -eq 'RECORD' -and $attempt -and (Test-WorkerTerminal $record $attempt)) { return (ConvertTo-WorkerResult $record $Phase $attempt) }
                $lock = Open-WorkerLock $base
                if ($clock.ElapsedMilliseconds -ge $deadline) { $cut = $true; break }
                if (!$lock) { break }
                $ownerState = 'UNAVAILABLE'; $ownerText = $null
                $owner = Read-WorkerOwner $lock @timing -ReadState ([ref]$ownerState) -RawText ([ref]$ownerText)
                if ($clock.ElapsedMilliseconds -ge $deadline) { $cut = $true; break }
                if ($ownerState -eq 'UNAVAILABLE') { break }
                # Workers must be able to take the phase lock during a slow CIM
                # query. The entry reservation still prevents a competing start.
                $lock.Dispose(); $lock = $null
                $queried = $true
                $alive = Test-WorkerIdentity $owner -OperationTimeoutSec 1 -OwnerPath "$base.lock"
                if ($null -eq $alive -and $attempt) {
                    $observedUnknown = $true
                    if ($unknownAttempt -and $unknownAttempt -cne $attempt) { $unknownOnly = $false }
                    if ($previousAttempt -cne $attempt) { $previousCount = 0 }
                    $unknownAttempt = $attempt; $unknownOwner = $owner; $unknownText = $ownerText
                }
                if ($clock.ElapsedMilliseconds -ge $deadline -or $alive -ne $false) { break }
                $lock = Open-WorkerLock $base
                if (!$lock -or $clock.ElapsedMilliseconds -ge $deadline) { break }
                $latestText = $null
                $latestOwner = Read-WorkerOwner $lock @timing -ReadState ([ref]$ownerState) -RawText ([ref]$latestText)
                if ($ownerState -eq 'UNAVAILABLE' -or $clock.ElapsedMilliseconds -ge $deadline) { break }
                $changed = $false
                foreach ($field in @('pid', 'created', 'attempt')) {
                    if (![string]::Equals((Get-WorkerOwnerFieldJson $latestOwner $field $latestText), (Get-WorkerOwnerFieldJson $owner $field $ownerText), [StringComparison]::Ordinal)) { $changed = $true }
                }
                if ($changed) { break }
                # Reconcile both files under both reservations after querying.
                # This closes ACL fallback gaps and protects terminal publication.
                $current = Get-WorkerCurrent $base @timing -ReadState ([ref]$currentState) -ReservationHeld
                if ($clock.ElapsedMilliseconds -ge $deadline -or $currentState -eq 'UNAVAILABLE') { break }
                if ($currentState -notin @('ABSENT', 'CORRUPT') -and $current -cne $attempt) { break }
                $record = Read-WorkerRecord $base @timing -ReadState ([ref]$recordState) -ReservationHeld
                if ($clock.ElapsedMilliseconds -ge $deadline -or $recordState -eq 'UNAVAILABLE') { break }
                if ($recordState -eq 'RECORD' -and $attempt -and (Test-WorkerTerminal $record $attempt)) { return (ConvertTo-WorkerResult $record $Phase $attempt) }
                $recordAttempt = [string](Get-EntryOptionalField $record 'attempt')
                $corrupt = $currentState -eq 'CORRUPT' -or ($recordState -eq 'CORRUPT' -and
                    ($recordAttempt -cnotmatch '\A[0-9a-f]{32}\z' -or $recordAttempt -ceq $attempt))
                $resultCode = if ($corrupt) { 'STEP_NO_RESULT' } else { 'WORKER_LOST' }
                $resultStatus = if ($corrupt) { 'fail' } else { 'lost' }
                if ($currentState -eq 'RECORD') {
                    $started = Get-EntryOptionalField $record 'startedAt'
                    try { Write-WorkerRecord $base $Phase $attempt $resultStatus $resultCode 20 $started @timing }
                    catch [IO.IOException] { if ($clock.ElapsedMilliseconds -ge $deadline) { break }; throw }
                    if ($clock.ElapsedMilliseconds -ge $deadline) { break }
                }
                # Loss is now reconciled and guarded by current/terminal state.
                # Task cleanup also uses CIM, so release both reservations first.
                $lock.Dispose(); $lock = $null
                $entry.Dispose(); $entry = $null
                if ($attempt) { Remove-WorkerTask "CampaignBoard-$Phase-$attempt" @timing -SkipNameResolution }
                if ($clock.ElapsedMilliseconds -ge $deadline) { break }
                return (New-WorkerResult $Phase $attempt 'fail' $resultCode 20)
            } while ($false)
        } catch [IO.IOException] {
            if ($clock.ElapsedMilliseconds -lt $deadline) { throw }
            if (!$queried) { $cut = $true }
        } finally {
            # A pass cut short before its identity query made no observation.
            if (!$observedUnknown -and !$cut) { $unknownOnly = $false }
            if ($lock) { $lock.Dispose() }; if ($entry) { $entry.Dispose() }
        }
        $remaining = $deadline - $clock.ElapsedMilliseconds
        if ($remaining -gt 0) { Start-Sleep -Milliseconds ([Math]::Min(200, $remaining)) }
    }
    if ($unknownOnly -and $unknownAttempt -and $counterStarted) {
        # Use the reserved tail only to commit the counter, never for another
        # identity lookup. Production budgets keep their two-second reserve here;
        # small fixtures get a bounded one-second window (Windows PowerShell 5.1
        # on a loaded runner needed more than 200 ms).
        $finish = @{ Clock = $clock; DeadlineMs = [Math]::Max($budget, $deadline + 1000) }
        $entry = $null; $lock = $null
        try {
            $entry = Open-EntryLock $Phases "$Phase.entry.lock" 100 @finish
            $currentState = 'UNAVAILABLE'
            $current = Get-WorkerCurrent $base @finish -ReadState ([ref]$currentState) -ReservationHeld
            if ($currentState -eq 'RECORD' -and $current -ceq $unknownAttempt) {
                $recordState = 'UNAVAILABLE'
                $record = Read-WorkerRecord $base @finish -ReadState ([ref]$recordState) -ReservationHeld
                if ($recordState -eq 'RECORD' -and (Test-WorkerTerminal $record $current)) { return (ConvertTo-WorkerResult $record $Phase $current) }
                $lock = Open-WorkerLock $base
                if ($lock -and $recordState -ne 'UNAVAILABLE') {
                    $ownerState = 'UNAVAILABLE'; $latestText = $null
                    $latest = Read-WorkerOwner $lock @finish -ReadState ([ref]$ownerState) -RawText ([ref]$latestText)
                    $same = $ownerState -eq 'RECORD'
                    foreach ($field in @('pid', 'created', 'attempt')) {
                        if (![string]::Equals((Get-WorkerOwnerFieldJson $latest $field $latestText), (Get-WorkerOwnerFieldJson $unknownOwner $field $unknownText), [StringComparison]::Ordinal)) { $same = $false }
                    }
                    $counter = Read-EntryJson "$base.unknown.json" @finish -ReservationHeld
                    if ($same -and (Get-EntryOptionalField $counter 'token') -ceq $waitToken) {
                        $count = [Math]::Min(3, $previousCount + 1)
                        Write-AtomicUtf8 "$base.unknown.json" (@{ attempt = $current; count = $count; token = $waitToken } | ConvertTo-Json -Depth 20 -Compress) -AllowAclFallback @finish
                        if ($count -ge 3) { return (New-WorkerResult $Phase $current 'need-user' 'WORKER_STUCK' 10) }
                    }
                }
            }
        } catch [IO.IOException] {} catch [UnauthorizedAccessException] {}
        finally { if ($lock) { $lock.Dispose() }; if ($entry) { $entry.Dispose() } }
    }
    # Current may have changed during the final sleep. Never echo a cached ID.
    return (New-WorkerResult $Phase '' 'running' 'WORKER_RUNNING' 30)
}

function Clear-BoardWorkers {
    param([string]$Phases)
    Remove-WorkerTask
    foreach ($phase in @('selftest', 'distro-install', 'distro-version', 'ca', 'provision', 'clone', 'advance', 'net-probe', 'node', 'python', 'claude-install', 'deps', 'browser', 'configure', 'doctor', 'login-wait')) {
        $base = Join-Path $Phases $phase
        $exists = $false
        foreach ($suffix in @('.entry.lock', '.lock', '.current', '.json', '.started.json', '.unknown.json')) {
            if ([IO.File]::Exists("$base$suffix")) { $exists = $true }
        }
        if (!$exists) { continue }
        $entry = $null; $lock = $null; $inactive = $false
        try {
            try { $entry = Open-EntryLock $Phases "$phase.entry.lock" 100 } catch [IO.IOException] { continue }
            if ([IO.File]::Exists("$base.current") -or [IO.File]::Exists("$base.lock")) {
                $lock = Open-WorkerLock $base
                if (!$lock) { continue }
                $state = 'UNAVAILABLE'
                $owner = Read-WorkerOwner $lock -ReadState ([ref]$state)
                if ($state -eq 'UNAVAILABLE' -or (Test-WorkerIdentity $owner -OwnerPath "$base.lock") -ne $false) { continue }
            }
            $state = 'UNAVAILABLE'
            $marker = Read-EntryJson "$base.started.json" -ReadState ([ref]$state) -ReservationHeld
            if ($state -eq 'UNAVAILABLE' -or (Test-WorkerIdentity $marker -OwnerPath "$base.started.json") -ne $false) { continue }
            # Current is the delayed worker's first gate. Preserve every other
            # guard unless invalidating it succeeds, then continue other phases.
            try { [IO.File]::Delete("$base.current") }
            catch [IO.IOException] { continue } catch [UnauthorizedAccessException] { continue }
            $inactive = $true
            foreach ($suffix in @('.json', '.started.json', '.unknown.json')) {
                try { [IO.File]::Delete("$base$suffix") }
                catch [IO.IOException] {} catch [UnauthorizedAccessException] {}
            }
            if ($lock) { $lock.Dispose(); $lock = $null }
            try { [IO.File]::Delete("$base.lock") }
            catch [IO.IOException] {} catch [UnauthorizedAccessException] {}
        } catch [IO.IOException] {} catch [UnauthorizedAccessException] {}
        finally {
            if ($lock) { $lock.Dispose() }
            if ($entry) { $entry.Dispose() }
            # Windows refuses deletion if a concurrent start already opened it.
            if ($inactive) {
                try { [IO.File]::Delete("$base.entry.lock") }
                catch [IO.IOException] {} catch [UnauthorizedAccessException] {}
            }
        }
    }
    return (New-WorkerResult 'worker-clean' '' 'ok' 'WORKER_CLEAN' 0)
}
