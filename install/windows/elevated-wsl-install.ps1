param([string]$Attempt)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib/native.ps1')
. (Join-Path $PSScriptRoot 'lib/entry.ps1')
if ($Attempt -cnotmatch '\A[0-9a-f]{32}\z') {
    Write-Output (Get-BoardMessage 'ATTEMPT_MISMATCH')
    Write-Output '@@board step=enable-wsl status=fail code=ATTEMPT_MISMATCH'
    exit 20
}
try {
    $state = Get-EntryRoot
    $phases = Join-Path $state 'phases'
    $lock = Open-EntryLock $phases
    try {
        $request = Read-EntryJson (Join-Path $phases 'enable-wsl.request.json')
        if (!$request -or $request.attempt -cne $Attempt -or ([string](Read-EntryText (Join-Path $phases 'enable-wsl.current'))).Trim() -cne $Attempt) { exit 20 }
    } finally { $lock.Dispose() }
    try { $result = Invoke-NativeWslCommand -Arguments @('--install', '-d', 'Ubuntu-24.04', '--no-launch') -TimeoutMs 3600000 }
    catch {
        # Invoke-Native returns this as .Code today; the thrown form is defensive for a future rethrow.
        $code = if ($_.Exception.Message -ceq 'ADDTYPE_TEMP') { 'ADDTYPE_TEMP' } elseif ($_.Exception.Message -ceq 'NATIVE_UNAVAILABLE') { 'NATIVE_UNAVAILABLE' } else { 'WSL_INSTALL_FAILED' }
        $result = [pscustomobject]@{ ExitCode = -1; TimedOut = $false; Stdout = ''; Stderr = ''; Code = $code }
    }
    # Retain at most 4 KiB of UTF-8, without splitting a Unicode character.
    $text = $result.Stdout + $result.Stderr
    $utf8 = New-Object Text.UTF8Encoding $false
    $bytes = $utf8.GetBytes($text)
    if ($bytes.Length -gt 4096) {
        $chars = New-Object char[] 4096
        $length = $utf8.GetDecoder().GetChars($bytes, 0, 4096, $chars, 0, $false)
        $text = -join $chars[0..($length - 1)]
    }
    $features = @()
    try {
        if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_REG_ROOT) {
            $features = @(Read-EntryJson (Join-Path $env:CAMPAIGN_BOARD_REG_ROOT 'features.json'))
            if (!$features -or !$features[0]) { $features = @('unknown') }
        } else {
            # The cmdlet accepts one feature name at a time on Windows PowerShell 5.1.
            foreach ($name in @('Microsoft-Windows-Subsystem-Linux', 'VirtualMachinePlatform')) {
                $feature = Get-WindowsOptionalFeature -Online -FeatureName $name -ErrorAction Stop
                $features += [string]$feature.State
            }
        }
    } catch { $features = @('unknown') }
    $outcome = if (!$result.TimedOut -and $result.ExitCode -eq 0) { 'ok' } else { 'failed' }
    $lock = Open-EntryLock $phases
    try { Write-EntryRecord $phases $request $outcome $result.ExitCode $features $text -FailureCode (Get-EntryOptionalField $result 'Code') }
    finally { $lock.Dispose() }
    if ($outcome -eq 'ok') { exit 0 }
    exit 20
} catch {
    # No native output or exception text escapes the elevated process.
    exit 20
}
