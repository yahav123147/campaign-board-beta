# Shared foreground/elevated state access. No console initialization here.
function Get-EntryRoot {
    $local = $env:LOCALAPPDATA
    if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and (Test-Path Env:CAMPAIGN_BOARD_LOCALAPPDATA)) { $local = $env:CAMPAIGN_BOARD_LOCALAPPDATA }
    if (!$local -or $local -match '[\x00-\x1f\x7f]|(^|[\\/])\.\.([\\/]|$)|^[\\/]{2}|^[A-Za-z]:(?![\\/])' -or
        ![IO.Path]::IsPathRooted($local) -or ($env:OS -eq 'Windows_NT' -and $local -notmatch '^[A-Za-z]:[\\/]')) { throw 'ENTRY_STATE' }
    return (Join-Path $local 'CampaignBoard')
}

# All mutable records share this reader. A supplied stream remains owned by the
# caller (the exclusive phase lock); path readers permit atomic replacement.
function Read-EntryText {
    param([string]$Path, $Stream = $null, $Clock = $null, [long]$DeadlineMs = [long]::MaxValue,
        [ref]$ReadState, [switch]$ReservationHeld)
    # The optional state keeps older callers compatible while distinguishing a
    # confirmed missing file from a read that must be retried by worker callers.
    if ($ReadState) { $ReadState.Value = 'UNAVAILABLE' }
    for ($retry = 0; $retry -lt 5; $retry++) {
        if ($Clock -and $Clock.ElapsedMilliseconds -ge $DeadlineMs) { return $null }
        $handle = $Stream; $missing = $false
        try {
            if (!$handle) { $handle = [IO.File]::Open($Path, 'Open', 'Read', ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)) }
            $handle.Position = 0
            if ($Stream -and $handle.Length -gt 4096) {
                if ($ReadState) { $ReadState.Value = 'CORRUPT' }
                return $null
            }
            $reader = [IO.StreamReader]::new($handle, [Text.Encoding]::UTF8, $true, 4096, $true)
            try {
                $text = $reader.ReadToEnd()
                if ($ReadState) { $ReadState.Value = 'RECORD' }
                return $text
            } finally { $reader.Dispose() }
        } catch [IO.FileNotFoundException] { $missing = $true }
        catch [IO.DirectoryNotFoundException] { $missing = $true }
        catch [IO.IOException] {}
        catch [UnauthorizedAccessException] {}
        finally { if ($handle -and !$Stream) { $handle.Dispose() } }
        if ($missing) {
            # An ACL fallback deletes before moving while holding a reservation.
            # Without that reservation, a missing worker file is only provisional.
            $reservations = @()
            try {
                if (!$ReservationHeld -and $Path -match '(selftest|distro-install|distro-version|ca|provision|clone|advance|net-probe|node|python|claude-install|deps|browser|configure|doctor|login-wait)(\.started\.json|\.current|\.json)$') {
                    $base = Join-Path ([IO.Path]::GetDirectoryName($Path)) $Matches[1]
                    foreach ($suffix in @('.entry.lock', '.lock')) {
                        try { $reservations += [IO.File]::Open("$base$suffix", 'Open', 'ReadWrite', 'None') }
                        catch [IO.FileNotFoundException] {}
                        catch [IO.DirectoryNotFoundException] {}
                    }
                }
                if ($ReadState) { $ReadState.Value = 'ABSENT' }
                return $null
            } catch [IO.IOException] {} catch [UnauthorizedAccessException] {}
            finally { foreach ($reservation in $reservations) { $reservation.Dispose() } }
        }
        if ($Stream -or $retry -eq 4) { return $null }
        $sleep = 25
        if ($Clock) { $sleep = [Math]::Min($sleep, $DeadlineMs - $Clock.ElapsedMilliseconds) }
        if ($sleep -le 0) { return $null }
        Start-Sleep -Milliseconds $sleep
    }
    return $null
}

function Read-EntryJson {
    param([string]$Path, $Stream = $null, $Clock = $null, [long]$DeadlineMs = [long]::MaxValue,
        [ref]$ReadState, [switch]$ReservationHeld, [ref]$RawText)
    $state = 'UNAVAILABLE'
    $text = Read-EntryText -Path $Path -Stream $Stream -Clock $Clock -DeadlineMs $DeadlineMs -ReadState ([ref]$state) -ReservationHeld:$ReservationHeld
    if ($RawText) { $RawText.Value = $text }
    if ($ReadState) { $ReadState.Value = $state }
    if ($Clock -and $Clock.ElapsedMilliseconds -ge $DeadlineMs) {
        if ($ReadState) { $ReadState.Value = 'UNAVAILABLE' }
        return $null
    }
    if ($state -ne 'RECORD') { return $null }
    try {
        if (!$text) { throw 'EMPTY_RECORD' }
        $record = $text | ConvertFrom-Json -ErrorAction Stop
        if ($null -eq $record) { throw 'EMPTY_RECORD' }
        return $record
    } catch {
        # Readable malformed bytes are distinct from sharing/access failures.
        if ($ReadState) { $ReadState.Value = 'CORRUPT' }
        return $null
    }
}

# Older request/result JSON can omit optional fields, even under StrictMode 2.
function Get-EntryOptionalField {
    param($Record, [string]$Name)
    if ($null -eq $Record) { return $null }
    if ($Record -is [Collections.IDictionary]) { return $Record[$Name] }
    $property = $Record.PSObject.Properties[$Name]
    if ($null -ne $property) { return $property.Value }
    return $null
}

function Invoke-NativeWslCommand {
    param([string[]]$Arguments, [int]$TimeoutMs = 120000)
    $prefix = @()
    if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_WSL_EXE) {
        $file = $env:CAMPAIGN_BOARD_WSL_EXE
        if ($env:CAMPAIGN_BOARD_WSL_PREFIX) { $prefix = @($env:CAMPAIGN_BOARD_WSL_PREFIX) }
    } else { $file = Join-Path ([Environment]::SystemDirectory) 'wsl.exe' }
    return (Invoke-Native -File $file -Arguments (@($prefix) + $Arguments) -TimeoutMs $TimeoutMs -Environment @{ WSL_UTF8 = '1'; WSLENV = '' })
}

function Get-EntryDistributions {
    if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_REG_ROOT) {
        return @(Read-EntryJson (Join-Path $env:CAMPAIGN_BOARD_REG_ROOT 'lxss.json') | Where-Object { $null -ne $_ })
    }
    if (!(Test-Path -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss')) { return @() }
    return @(Get-ChildItem -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss' | Get-ItemProperty)
}

function Test-EntryRestart {
    param($Record)
    if ($Record -and @(Get-EntryOptionalField $Record 'features') -contains 'EnablePending') { return $true }
    if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_REG_ROOT) {
        return [IO.File]::Exists((Join-Path $env:CAMPAIGN_BOARD_REG_ROOT 'RebootPending.json'))
    }
    return (Test-Path -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending')
}

function Get-EntryNowUnix {
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_NOW_OFFSET_S -match '\A-?[0-9]{1,8}\z') { $now += [long]$env:CAMPAIGN_BOARD_NOW_OFFSET_S }
    return $now
}

function Test-EntryAdministrator {
    if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_REG_ROOT) {
        return ((Read-EntryJson (Join-Path $env:CAMPAIGN_BOARD_REG_ROOT 'admin.json')) -eq $true)
    }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        $sids = @($identity.Claims | Where-Object {
            $_.Type -ceq [Security.Claims.ClaimTypes]::GroupSid -or $_.Type -ceq [Security.Claims.ClaimTypes]::DenyOnlySid
        } | ForEach-Object { $_.Value })
        return ($sids -contains 'S-1-5-32-544')
    }
    finally { $identity.Dispose() }
}

function Get-EntryElevatedProcess {
    param([int]$ElevatedPid)
    if ($ElevatedPid -le 0) { throw 'ENTRY_STATE' }
    if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_REG_ROOT) {
        $processes = @(Read-EntryJson (Join-Path $env:CAMPAIGN_BOARD_REG_ROOT 'elevated.json') | Where-Object { $null -ne $_ })
        foreach ($process in $processes) {
            if (Get-EntryOptionalField $process 'queryError') { throw 'CIM_QUERY_FAILED' }
        }
    } else {
        $processes = @(Get-CimInstance Win32_Process -Filter "ProcessId = $elevatedPid" -OperationTimeoutSec 5 -ErrorAction Stop)
    }
    foreach ($process in $processes) {
        if ($process -and $process.ProcessId -eq $ElevatedPid -and $process.Name -ieq 'powershell.exe') { return $process }
    }
    return $null
}

function ConvertTo-EntryCreatedUnix {
    param($Created)
    # CIM supplies DateTime; JSON fixtures can supply DateTime or ISO text.
    if ($Created -is [string]) { $createdTime = [DateTimeOffset]::Parse($Created, [Globalization.CultureInfo]::InvariantCulture) }
    else { $createdTime = [DateTimeOffset]$Created }
    return $createdTime.ToUnixTimeSeconds()
}

function Get-EntryElevatedCreatedUnix {
    param([int]$ElevatedPid)
    try {
        $process = Get-EntryElevatedProcess $ElevatedPid
        if ($process -and $process.CreationDate) { return (ConvertTo-EntryCreatedUnix $process.CreationDate) }
    } catch { return $null }
    return $null
}

function Test-EntryElevatedProcess {
    param($Request)
    $elevatedPid = Get-EntryOptionalField $Request 'elevatedPid'
    if (!$elevatedPid) { return $false }
    try {
        $process = Get-EntryElevatedProcess ([int]$elevatedPid)
        if (!$process) { return $false }
        $created = Get-EntryOptionalField $Request 'elevatedCreatedUnix'
        # Unknown is distinct from gone. Never learn a replacement's identity.
        if ($null -eq $created -or !$process.CreationDate) { return $null }
        return ((ConvertTo-EntryCreatedUnix $process.CreationDate) -eq [long]$created)
    } catch { return $null }
}

function Open-EntryLock {
    param([string]$Phases, [string]$Name = 'enable-wsl.entry.lock', [int]$TimeoutMs = 10000, $Clock = $null, [long]$DeadlineMs = [long]::MaxValue)
    $localClock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $remaining = $TimeoutMs - $localClock.ElapsedMilliseconds
        if ($Clock) { $remaining = [Math]::Min($remaining, $DeadlineMs - $Clock.ElapsedMilliseconds) }
        if ($remaining -le 0) { throw [IO.IOException]::new('ENTRY_LOCK_TIMEOUT') }
        try { return [IO.File]::Open((Join-Path $Phases $Name), 'OpenOrCreate', 'ReadWrite', 'None') }
        catch [IO.IOException] {
            $remaining = $TimeoutMs - $localClock.ElapsedMilliseconds
            if ($Clock) { $remaining = [Math]::Min($remaining, $DeadlineMs - $Clock.ElapsedMilliseconds) }
            if ($remaining -le 0) { throw }
            Start-Sleep -Milliseconds ([Math]::Min(50, $remaining))
        }
    } while ($true)
}

function Write-EntryRecord {
    param([string]$Phases, $Request, [string]$State, $ExitCode, [string[]]$Features = @(), [string]$Output = '', [string]$FailureCode = '')
    $current = ([string](Read-EntryText (Join-Path $Phases 'enable-wsl.current'))).Trim()
    if ($current -cne $Request.attempt) { throw 'ATTEMPT_MISMATCH' }
    $status = 'running'; $code = 'WSL_INSTALLING'; $ended = $null
    if ($State -eq 'ok') { $status = 'ok'; $code = 'WSL_ENABLED' }
    if ($State -eq 'failed') { $status = 'fail'; $code = 'WSL_INSTALL_FAILED' }
    if ($State -eq 'failed' -and $FailureCode -ceq 'ADDTYPE_TEMP') { $code = 'ADDTYPE_TEMP'; $ExitCode = 20 }
    if ($State -eq 'failed' -and $FailureCode -ceq 'NATIVE_UNAVAILABLE') { $code = 'NATIVE_UNAVAILABLE'; $ExitCode = 20 }
    if ($State -eq 'cancelled') { $status = 'need-user'; $code = 'UAC_CANCELLED' }
    if ($State -ne 'requested') { $ended = [DateTime]::UtcNow.ToString('o') }
    $record = @{ state = $State; attempt = $Request.attempt; status = $status; code = $code; exitCode = $ExitCode
        startedAt = [DateTimeOffset]::FromUnixTimeSeconds([long]$Request.startedAtUnix).UtcDateTime.ToString('o'); startedAtUnix = [long]$Request.startedAtUnix; endedAt = $ended; features = @($Features); output = $Output
        last = "@@board step=enable-wsl status=$status code=$code attempt=$current" }
    $json = $record | ConvertTo-Json -Depth 20
    Write-AtomicUtf8 -Path (Join-Path $Phases 'enable-wsl.json') -Text $json -AllowAclFallback
}
