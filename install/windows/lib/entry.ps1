# Shared foreground/elevated state access. No console initialization here.
function Get-EntryRoot {
    $local = $env:LOCALAPPDATA
    if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and (Test-Path Env:CAMPAIGN_BOARD_LOCALAPPDATA)) { $local = $env:CAMPAIGN_BOARD_LOCALAPPDATA }
    if (!$local -or $local -match '[\x00-\x1f\x7f]|(^|[\\/])\.\.([\\/]|$)|^[\\/]{2}|^[A-Za-z]:(?![\\/])' -or
        ![IO.Path]::IsPathRooted($local) -or ($env:OS -eq 'Windows_NT' -and $local -notmatch '^[A-Za-z]:[\\/]')) { throw 'ENTRY_STATE' }
    return (Join-Path $local 'CampaignBoard')
}

function Read-EntryJson {
    param([string]$Path)
    if (![IO.File]::Exists($Path)) { return $null }
    return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json)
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
    } else { $file = Join-Path $env:SystemRoot 'System32\wsl.exe' }
    return (Invoke-Native -File $file -Arguments (@($prefix) + $Arguments) -TimeoutMs $TimeoutMs -Environment @{ WSL_UTF8 = '1'; WSLENV = '' })
}

function Get-EntryDistributions {
    if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_REG_ROOT) {
        return @(Read-EntryJson (Join-Path $env:CAMPAIGN_BOARD_REG_ROOT 'lxss.json'))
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
        $processes = @(Read-EntryJson (Join-Path $env:CAMPAIGN_BOARD_REG_ROOT 'elevated.json'))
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
    param([string]$Phases)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        try { return [IO.File]::Open((Join-Path $Phases 'enable-wsl.entry.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
        catch [IO.IOException] {
            if ($clock.ElapsedMilliseconds -ge 10000) { throw }
            Start-Sleep -Milliseconds 50
        }
    } while ($true)
}

function Write-EntryRecord {
    param([string]$Phases, $Request, [string]$State, $ExitCode, [string[]]$Features = @(), [string]$Output = '', [string]$FailureCode = '')
    $current = [IO.File]::ReadAllText((Join-Path $Phases 'enable-wsl.current')).Trim()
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
    for ($retry = 0; $retry -lt 10; $retry++) {
        try {
            $target = Join-Path $Phases 'enable-wsl.json'
            try { Write-AtomicUtf8 -Path $target -Text $json }
            catch [UnauthorizedAccessException] {
                # The caller holds enable-wsl.entry.lock. ReplaceFile can fail
                # copying an elevated owner's security descriptor to our file.
                $temp = Join-Path $Phases ('.board-' + [Guid]::NewGuid().ToString('N') + '.tmp')
                try {
                    [IO.File]::WriteAllText($temp, $json, (New-Object Text.UTF8Encoding $false))
                    [IO.File]::Delete($target)
                    [IO.File]::Move($temp, $target)
                } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
            }
            return
        }
        catch [IO.IOException] { if ($retry -eq 9) { throw }; Start-Sleep -Milliseconds 500 }
    }
}
