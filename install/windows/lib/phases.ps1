# Foreground bodies only. Load native.ps1 and entry.ps1 first.
# A body returns exactly one result; captured child output never reaches a console.
function New-PhaseResult {
    param([string]$Status, [string]$Code, [string]$LastLine = '')
    $exitCode = 20
    if ($Status -cin @('ok', 'skip')) { $exitCode = 0 }
    elseif ($Status -ceq 'need-user') { $exitCode = 10 }
    return [pscustomobject]@{ Status = $Status; Code = $Code; ExitCode = $exitCode; LastLine = $LastLine }
}

function Get-PhaseTimeout {
    param([int]$Milliseconds)
    if ($env:CAMPAIGN_BOARD_TEST -ceq '1' -and $env:CAMPAIGN_BOARD_PHASE_TIMEOUT_MS -cmatch '\A[1-9][0-9]{0,7}\z') {
        $Milliseconds = [Math]::Min($Milliseconds, [int]$env:CAMPAIGN_BOARD_PHASE_TIMEOUT_MS)
    }
    # The polling body supplies a dynamically scoped budget. Every nested
    # owner/home/status native call must share its remaining wall-clock time.
    $budget = Get-Variable -Name phaseLoginBudget -ValueOnly -ErrorAction SilentlyContinue
    if ($null -ne $budget) {
        $remaining = $budget.Deadline - $budget.Clock.ElapsedMilliseconds
        if ($remaining -le 0) { throw 'CLAUDE_LOGIN_TIMEOUT' }
        $Milliseconds = [int][Math]::Min($Milliseconds, $remaining)
    }
    $workerBudget = Get-Variable -Name phaseWorkerBudget -ValueOnly -ErrorAction SilentlyContinue
    if ($null -ne $workerBudget) {
        $remaining = $workerBudget.Deadline - $workerBudget.Clock.ElapsedMilliseconds
        if ($remaining -le 0) { throw 'STEP_TIMEOUT' }
        $Milliseconds = [int][Math]::Min($Milliseconds, $remaining)
    }
    return $Milliseconds
}

function Convert-PhaseResult {
    param($Native, [string]$Step, [string]$TimeoutCode = 'STEP_TIMEOUT')
    if ($Native.Code -ceq 'NATIVE_UNAVAILABLE') { return (New-PhaseResult 'fail' 'NATIVE_UNAVAILABLE') }
    if ($Native.TimedOut) { return (New-PhaseResult 'fail' $TimeoutCode) }
    if ($Native.Code -or $Native.StdoutTruncated) { return (New-PhaseResult 'fail' 'PROTOCOL_ERROR') }
    $last = ''
    foreach ($line in ($Native.Stdout -split '\r?\n')) { if ($line.Length -gt 0) { $last = $line } }
    if ($last -cnotmatch '\A@@board step=([a-z0-9][a-z0-9-]{0,39}) status=(ok|skip|fail|need-user|running) code=([A-Z][A-Z0-9_]{0,39})\z') {
        return (New-PhaseResult 'fail' 'PROTOCOL_ERROR')
    }
    $actualStep = $Matches[1]; $status = $Matches[2]; $code = $Matches[3]
    if ($actualStep -cne $Step) { return (New-PhaseResult 'fail' 'PROTOCOL_ERROR') }
    # Linux's busy lock is actionable, not a terminal success or a new worker.
    if ($status -ceq 'running') {
        if ($code -ceq 'STEP_BUSY' -and $Native.ExitCode -eq 30) { return (New-PhaseResult 'need-user' $code $last) }
        return (New-PhaseResult 'fail' 'PROTOCOL_ERROR')
    }
    $result = New-PhaseResult $status $code $last
    if ($Native.ExitCode -ne $result.ExitCode) { return (New-PhaseResult 'fail' 'PROTOCOL_ERROR') }
    if ($Step -ceq 'advance' -and $code -ceq 'UPDATE_FOLDER_IN_USE') {
        $template = Get-BoardMessage 'UPDATE_FOLDER_IN_USE'
        $pattern = '\A' + [regex]::Escape($template).Replace([regex]::Escape('{item}'), '([^@\p{Cc}\p{Cf}]{1,80})') + '\z'
        foreach ($line in ($Native.Stdout -split '\r?\n')) {
            if ($line -cmatch $pattern) { $result | Add-Member -NotePropertyName Item -NotePropertyValue $Matches[1]; break }
        }
    }
    if ($Step -ceq 'doctor' -and $code -ceq 'DOCTOR_OK' -and $Native.Stdout -cmatch '(?m)^@@warning code=UPDATE_JOURNAL\r?$') {
        $result | Add-Member -NotePropertyName UpdateWarning -NotePropertyValue $true
    }
    return $result
}

function Test-PhaseLinuxName {
    param([string]$Name)
    $denied = @('root', 'daemon', 'bin', 'sys', 'sync', 'games', 'man', 'lp', 'mail', 'news', 'uucp', 'proxy', 'www-data', 'backup', 'list', 'irc', 'nobody', 'messagebus', 'syslog', 'admin', 'sudo', 'adm', 'wheel', 'staff', 'lxd', 'docker', 'plugdev', 'netdev', 'users', 'ubuntu')
    return ($Name -cmatch '\A[a-z_][a-z0-9_-]{0,31}\z' -and $Name -cnotin $denied -and !$Name.StartsWith('systemd-', [StringComparison]::Ordinal))
}

function Get-PhaseLinuxName {
    param([string[]]$Excluded = @(), [switch]$RootReady, [string]$After = '')
    try {
        $state = Get-EntryRoot
        [void][IO.Directory]::CreateDirectory($state)
        $path = Join-Path $state 'linux-user.json'
        $saved = $null
        try { $saved = Read-EntryJson $path } catch {}
        if ($saved -and (Test-PhaseLinuxName (Get-EntryOptionalField $saved 'name')) -and (Get-EntryOptionalField $saved 'name') -cnotin $Excluded) { return (New-PhaseResult 'ok' 'LINUX_NAME_SAVED') }
        $windowsName = [Environment]::UserName
        if ($env:CAMPAIGN_BOARD_TEST -ceq '1' -and (Test-Path Env:CAMPAIGN_BOARD_WINDOWS_NAME)) { $windowsName = $env:CAMPAIGN_BOARD_WINDOWS_NAME }
        $candidate = $windowsName.ToLowerInvariant()
        $names = @()
        if (Test-PhaseLinuxName $candidate) { $names += $candidate }
        $names += @('board', 'board2', 'board3', 'board4', 'board5', 'board6', 'board7', 'board8', 'board9')
        $seen = @{}
        $pastPrevious = !$After -or $After -cnotin $names
        foreach ($name in $names) {
            if (!$pastPrevious) {
                if ($name -ceq $After) { $pastPrevious = $true }
                continue
            }
            if ($seen.ContainsKey($name) -or $name -cin $Excluded) { continue }
            $seen[$name] = $true
            $probe = Invoke-Wsl -User root -Arguments @('/usr/bin/getent', 'passwd', $name) -TimeoutMs (Get-PhaseTimeout 120000)
            if ($probe.Code -ceq 'NATIVE_UNAVAILABLE') { throw 'NATIVE_UNAVAILABLE' }
            if ($probe.TimedOut) { return (New-PhaseResult 'fail' 'STEP_TIMEOUT') }
            if ($probe.Code -or $probe.StdoutTruncated -or $probe.ExitCode -notin @(0, 2)) { return (New-PhaseResult 'fail' 'LINUX_NAME_FAILED') }
            if ($probe.ExitCode -eq 0) {
                if (!$RootReady) {
                    $installed = Install-PhaseRootScript
                    if ($installed.ExitCode -ne 0) { return $installed }
                    $RootReady = $true
                }
                $ownership = Confirm-PhaseOwner $name -RootReady
                if ($ownership.Code -ceq 'USER_NOT_OURS') { continue }
                if ($ownership.ExitCode -ne 0) { return $ownership }
            } else {
                if ($probe.Stdout.Length -gt 0) { return (New-PhaseResult 'fail' 'LINUX_NAME_FAILED') }
                $group = Invoke-Wsl -User root -Arguments @('/usr/bin/getent', 'group', $name) -TimeoutMs (Get-PhaseTimeout 120000)
                if ($group.Code -ceq 'NATIVE_UNAVAILABLE') { throw 'NATIVE_UNAVAILABLE' }
                if ($group.TimedOut) { return (New-PhaseResult 'fail' 'STEP_TIMEOUT') }
                if ($group.Code -or $group.StdoutTruncated -or $group.ExitCode -notin @(0, 2)) { return (New-PhaseResult 'fail' 'LINUX_NAME_FAILED') }
                if ($group.ExitCode -eq 0) { continue }
                if ($group.Stdout.Length -gt 0) { return (New-PhaseResult 'fail' 'LINUX_NAME_FAILED') }
            }
            Write-AtomicUtf8 -Path $path -Text (@{ name = $name } | ConvertTo-Json -Depth 20 -Compress)
            return (New-PhaseResult 'ok' 'LINUX_NAME_SAVED')
        }
        return (New-PhaseResult 'need-user' 'LINUX_NAME_TAKEN')
    } catch { return (Get-PhaseReleaseFailure $_ 'ENTRY_STATE') }
}

function Resolve-PhaseName {
    param([string]$Name)
    $result = Get-PhaseLinuxName
    if ($result.ExitCode -ne 0) { return [pscustomobject]@{ Name = ''; Result = $result } }
    $saved = Read-EntryJson (Join-Path (Get-EntryRoot) 'linux-user.json')
    $chosen = [string](Get-EntryOptionalField $saved 'name')
    if (!(Test-PhaseLinuxName $chosen) -or ($Name -and $Name -cne $chosen)) {
        return [pscustomobject]@{ Name = ''; Result = (New-PhaseResult 'fail' 'USAGE') }
    }
    return [pscustomobject]@{ Name = $chosen; Result = $null }
}

function Get-PhaseReleaseData {
    param([string[]]$Files)
    $state = Get-EntryRoot
    try { $pointer = Read-EntryJson (Join-Path $state 'current.json') } catch { throw 'ENTRY_STATE' }
    $commit = Get-EntryOptionalField $pointer 'commit'
    $zipHash = Get-EntryOptionalField $pointer 'zipSha256'
    if ($commit -isnot [string] -or $zipHash -isnot [string] -or $commit -cnotmatch '\A[0-9a-f]{40}\z' -or $zipHash -cnotmatch '\A[0-9a-f]{64}\z') { throw 'ENTRY_STATE' }
    if ($null -eq $pointer.PSObject.Properties['manifestSha256']) { throw 'BOOT_RERUN' }
    $manifestHash = Get-EntryOptionalField $pointer 'manifestSha256'
    if ($manifestHash -isnot [string] -or $manifestHash -cnotmatch '\A[0-9a-f]{64}\z') { throw 'ENTRY_STATE' }
    $release = Join-Path (Join-Path $state 'releases') $commit
    $manifestPath = Join-Path $release 'MANIFEST.sha256'
    try {
        $manifestBytes = [IO.File]::ReadAllBytes($manifestPath)
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $actual = [BitConverter]::ToString($sha.ComputeHash($manifestBytes)).Replace('-', '').ToLowerInvariant() }
        finally { $sha.Dispose() }
        if ($actual -cne $manifestHash) { throw 'ENTRY_STATE' }
    } catch { throw 'ENTRY_STATE' }
    $utf8 = New-Object Text.UTF8Encoding $false, $true
    $lines = @($utf8.GetString($manifestBytes) -split '\r?\n')
    if ($lines[0] -cne "# commit $commit") { throw 'RELEASE_INVALID' }
    $hashes = New-Object 'Collections.Generic.Dictionary[string,string]' ([StringComparer]::Ordinal)
    for ($i = 1; $i -lt $lines.Count; $i++) {
        if ($i -eq $lines.Count - 1 -and $lines[$i] -ceq '') { continue }
        if ($lines[$i] -cnotmatch '\A([0-9a-f]{64})  (.+)\z') { throw 'RELEASE_INVALID' }
        $digest = $Matches[1]; $relative = $Matches[2]
        # Manifest paths are already relative to the extracted release root.
        # The archive's campaign-council/ prefix is not part of these names.
        if ($relative -match '[\x00-\x1f\x7f\\:]|^/|(^|/)\.\.?(/|$)|//$|/$' -or $hashes.ContainsKey($relative)) { throw 'RELEASE_INVALID' }
        $hashes.Add($relative, $digest)
    }
    $payload = @{}
    foreach ($file in $Files) {
        if (!$hashes.ContainsKey($file)) { throw 'RELEASE_INVALID' }
        $target = Join-Path $release $file
        $inspect = $target
        while ($inspect -and $inspect -cne [IO.Path]::GetDirectoryName($release)) {
            if ((Get-Item -LiteralPath $inspect -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'RELEASE_INVALID' }
            $inspect = [IO.Path]::GetDirectoryName($inspect)
        }
        $bytes = [IO.File]::ReadAllBytes($target)
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $actual = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() }
        finally { $sha.Dispose() }
        if ($actual -cne $hashes[$file]) { throw 'RELEASE_INVALID' }
        $payload[$file] = [pscustomobject]@{ Bytes = $bytes; Hash = $actual }
    }
    return [pscustomobject]@{ Files = $payload; Manifest = $manifestBytes; Commit = $commit }
}

function Install-PhaseRootScript {
    try { $release = Get-PhaseReleaseData @('install/wsl/root-provision.sh') }
    catch { return (Get-PhaseReleaseFailure $_ 'ROOT_SCRIPT_MISMATCH') }
    try {
        $payload = $release.Files['install/wsl/root-provision.sh']
        # Root can reopen WSL's root-owned 0600 stdin relay pipe; ordinary users must read fd 0 directly.
        $installed = Invoke-Wsl -User root -Arguments @('/usr/bin/install', '-m', '0700', '-o', 'root', '-g', 'root', '/dev/stdin', '/root/campaign-board-provision.sh') -Stdin $payload.Bytes -TimeoutMs (Get-PhaseTimeout 300000)
        if ($installed.Code -ceq 'NATIVE_UNAVAILABLE') { throw 'NATIVE_UNAVAILABLE' }
        if ($installed.TimedOut) { return (New-PhaseResult 'fail' 'PROVISION_TIMEOUT') }
        if ($installed.Code -or $installed.ExitCode -ne 0) { return (New-PhaseResult 'fail' 'ROOT_SCRIPT_MISMATCH') }
        $readback = Invoke-Wsl -User root -Arguments @('/usr/bin/sha256sum', '/root/campaign-board-provision.sh') -TimeoutMs (Get-PhaseTimeout 300000)
        if ($readback.Code -ceq 'NATIVE_UNAVAILABLE') { throw 'NATIVE_UNAVAILABLE' }
        if ($readback.TimedOut) { return (New-PhaseResult 'fail' 'PROVISION_TIMEOUT') }
        if ($readback.Code -or $readback.StdoutTruncated -or $readback.ExitCode -ne 0 -or $readback.Stdout -cnotmatch ('\A' + $payload.Hash + '  /root/campaign-board-provision\.sh\r?\n?\z')) {
            return (New-PhaseResult 'fail' 'ROOT_SCRIPT_MISMATCH')
        }
        return (New-PhaseResult 'ok' 'ROOT_SCRIPT_READY')
    } catch { return (Get-PhaseReleaseFailure $_ 'ROOT_SCRIPT_MISMATCH') }
}

function Get-PhaseReleaseFailure {
    param($ErrorRecord, [string]$Fallback)
    if ($ErrorRecord.Exception.Message -ceq 'ADDTYPE_TEMP') { return (New-PhaseResult 'fail' 'ADDTYPE_TEMP') }
    if ($ErrorRecord.Exception.Message -ceq 'NATIVE_UNAVAILABLE') { return (New-PhaseResult 'fail' 'NATIVE_UNAVAILABLE') }
    if ($ErrorRecord.Exception.Message -ceq 'BOOT_RERUN') { return (New-PhaseResult 'need-user' 'BOOT_RERUN') }
    if ($ErrorRecord.Exception.Message -ceq 'ENTRY_STATE') { return (New-PhaseResult 'fail' 'ENTRY_STATE') }
    return (New-PhaseResult 'fail' $Fallback)
}

function Invoke-PhaseRootAction {
    param([string]$Action, [string]$Name = '', [int]$TimeoutMs = 300000)
    $arguments = @('/usr/bin/env', '-i', '/usr/bin/bash', '-p', '/root/campaign-board-provision.sh', $Action)
    if ($Name) { $arguments += $Name }
    $native = Invoke-Wsl -User root -Arguments $arguments -TimeoutMs (Get-PhaseTimeout $TimeoutMs)
    return (Convert-PhaseResult $native "root-$Action" 'PROVISION_TIMEOUT')
}

function Confirm-PhaseOwner {
    param([string]$Name, [switch]$RootReady)
    if (!$RootReady) {
        $installed = Install-PhaseRootScript
        if ($installed.ExitCode -ne 0) { return $installed }
    }
    $result = Invoke-PhaseRootAction 'owner' $Name 120000
    if ($result.Code -cin @('PROVISION_TIMEOUT', 'ROOT_BUSY')) { return (New-PhaseResult 'fail' 'ROOT_WAIT') }
    if ($result.Status -ceq 'ok' -and $result.Code -ceq 'USER_OURS') { return $result }
    if ($result.ExitCode -ne 0) { return $result }
    return (New-PhaseResult 'fail' 'PROTOCOL_ERROR')
}

function Invoke-PhaseProvision {
    param([string]$Name = '')
    try {
        $account = Resolve-PhaseName $Name
        if ($account.Result) { return $account.Result }
        $installed = Install-PhaseRootScript
        if ($installed.ExitCode -ne 0) { return $installed }
        $result = Invoke-PhaseRootAction 'packages' '' 1800000
        if ($result.ExitCode -ne 0) { return $result }
        $excluded = @()
        while ($true) {
            $result = Invoke-PhaseRootAction 'user' $account.Name
            if ($result.Code -cin @('USER_NOT_OURS', 'USER_CONFLICT')) {
                $excluded += $account.Name
                [IO.File]::Delete((Join-Path (Get-EntryRoot) 'linux-user.json'))
                $selection = Get-PhaseLinuxName -Excluded $excluded -RootReady -After $account.Name
                if ($selection.ExitCode -ne 0) { return $selection }
                $saved = Read-EntryJson (Join-Path (Get-EntryRoot) 'linux-user.json')
                $account.Name = [string](Get-EntryOptionalField $saved 'name')
                continue
            }
            if ($result.ExitCode -ne 0) { return $result }
            if (!(($result.Status -ceq 'ok' -and $result.Code -ceq 'USER_CREATED') -or ($result.Status -ceq 'skip' -and $result.Code -ceq 'USER_PRESENT'))) {
                return (New-PhaseResult 'fail' 'PROTOCOL_ERROR')
            }
            return (Invoke-PhaseRootAction 'wslconf' $account.Name)
        }
    } catch { return (Get-PhaseReleaseFailure $_ 'ENTRY_STATE') }
}

function Test-PhaseSource {
    param($Source)
    $repository = Get-EntryOptionalField $Source 'repository'
    $commit = Get-EntryOptionalField $Source 'commit'
    return ($repository -is [string] -and $commit -is [string] -and $repository -cmatch '\A[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}\z' -and $commit -cmatch '\A[0-9a-f]{40}\z')
}

function Save-PhaseSource {
    param([string]$Repository, [string]$Commit)
    $source = @{ repository = $Repository; commit = $Commit }
    if (!(Test-PhaseSource $source)) { return (New-PhaseResult 'fail' 'USAGE') }
    try {
        $state = Get-EntryRoot
        [void][IO.Directory]::CreateDirectory($state)
        Write-AtomicUtf8 -Path (Join-Path $state 'source.json') -Text ($source | ConvertTo-Json -Depth 20 -Compress)
        return (New-PhaseResult 'ok' 'SOURCE_SAVED')
    } catch { return (New-PhaseResult 'fail' 'ENTRY_STATE') }
}

function Copy-WslUserBytes {
    param([string]$User, [string]$LinuxHome, [string]$Target, [byte[]]$Bytes, [int]$TimeoutMs = 120000)
    try {
        $created = Invoke-Wsl -User $User -Home $LinuxHome -Arguments @('/usr/bin/install', '-m', '0600', '/dev/null', $Target) -TimeoutMs (Get-PhaseTimeout $TimeoutMs)
        if ($created.Code -ceq 'NATIVE_UNAVAILABLE') { throw 'NATIVE_UNAVAILABLE' }
        if ($created.TimedOut -or $created.Code -or $created.ExitCode -ne 0) { return $false }
        # dd reads inherited fd 0 without reopening the root-owned WSL relay pipe.
        $filled = Invoke-Wsl -User $User -Home $LinuxHome -Arguments @('/usr/bin/dd', "of=$Target", 'conv=notrunc,nocreat', 'status=none') -Stdin $Bytes -TimeoutMs (Get-PhaseTimeout $TimeoutMs)
        if ($filled.Code -ceq 'NATIVE_UNAVAILABLE') { throw 'NATIVE_UNAVAILABLE' }
        if ($filled.TimedOut -or $filled.Code -or $filled.ExitCode -ne 0) { return $false }
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $hash = [BitConverter]::ToString($sha.ComputeHash($Bytes)).Replace('-', '').ToLowerInvariant() }
        finally { $sha.Dispose() }
        $readback = Invoke-Wsl -User $User -Home $LinuxHome -Arguments @('/usr/bin/sha256sum', $Target) -TimeoutMs (Get-PhaseTimeout $TimeoutMs)
        if ($readback.Code -ceq 'NATIVE_UNAVAILABLE') { throw 'NATIVE_UNAVAILABLE' }
        if ($readback.TimedOut -or $readback.Code -or $readback.StdoutTruncated -or $readback.ExitCode -ne 0) { return $false }
        return ($readback.Stdout -cmatch ('\A' + [regex]::Escape("$hash  $Target") + '(?:\r?\n)?\z'))
    } catch { if ($_.Exception.Message -cin @('ADDTYPE_TEMP', 'NATIVE_UNAVAILABLE')) { throw }; return $false }
}

function Invoke-PhaseClone {
    param([string]$Name = '')
    try { $source = Read-EntryJson (Join-Path (Get-EntryRoot) 'source.json') }
    catch { return (New-PhaseResult 'need-user' 'SOURCE_MISSING') }
    if (!(Test-PhaseSource $source)) { return (New-PhaseResult 'need-user' 'SOURCE_MISSING') }
    try { $release = Get-PhaseReleaseData @('install/wsl/clone.sh') }
    catch { return (Get-PhaseReleaseFailure $_ 'CLONE_MISMATCH') }
    try {
        $account = Resolve-PhaseName $Name
        if ($account.Result) { return $account.Result }
        $ownership = Confirm-PhaseOwner $account.Name
        if ($ownership.ExitCode -ne 0) { return $ownership }
        $resolved = Resolve-WslHome -User $account.Name -TimeoutMs (Get-PhaseTimeout 120000)
        if (!$resolved.Success) { return (New-PhaseResult 'fail' 'HOME_INVALID') }
        $linuxHome = $resolved.Home
        if ($linuxHome.EndsWith('/')) { $linuxHome = $linuxHome.Substring(0, $linuxHome.Length - 1) }
        if (!$linuxHome) { return (New-PhaseResult 'fail' 'HOME_INVALID') }
        $mkdir = Invoke-Wsl -User $account.Name -Home $resolved.Home -Arguments @('/usr/bin/mktemp', '-d', "$linuxHome/.campaign-board-stage-XXXXXXXX") -TimeoutMs (Get-PhaseTimeout 120000)
        if ($mkdir.Code -ceq 'NATIVE_UNAVAILABLE') { throw 'NATIVE_UNAVAILABLE' }
        if ($mkdir.TimedOut -or $mkdir.Code -or $mkdir.StdoutTruncated -or $mkdir.ExitCode -ne 0) { return (New-PhaseResult 'fail' 'CLONE_STAGE_FAILED') }
        $pattern = '\A' + [regex]::Escape("$linuxHome/.campaign-board-stage-") + '[A-Za-z0-9]{8}\r?\n?\z'
        if ($mkdir.Stdout -cnotmatch $pattern) { return (New-PhaseResult 'fail' 'CLONE_STAGE_FAILED') }
        $stage = $mkdir.Stdout.TrimEnd([char[]]"`r`n")
        foreach ($file in @('clone.sh', 'MANIFEST.sha256')) {
            $bytes = if ($file -ceq 'clone.sh') { $release.Files['install/wsl/clone.sh'].Bytes } else { $release.Manifest }
            if (!(Copy-WslUserBytes -User $account.Name -LinuxHome $resolved.Home -Target "$stage/$file" -Bytes $bytes -TimeoutMs 120000)) { return (New-PhaseResult 'fail' 'CLONE_STAGE_FAILED') }
        }
        $native = Invoke-Wsl -User $account.Name -Home $resolved.Home -Arguments @('/usr/bin/bash', '--norc', "$stage/clone.sh", $source.repository, $source.commit, $release.Commit) -TimeoutMs (Get-PhaseTimeout 900000)
        return (Convert-PhaseResult $native 'clone')
    } catch { return (Get-PhaseReleaseFailure $_ 'ENTRY_STATE') }
}

function Get-PhasePredecessors {
    param([byte[]]$Bytes)
    $text = (New-Object Text.UTF8Encoding $false, $true).GetString($Bytes)
    $known = @{}; $tags = @{}
    $lines = @($text -split '\r?\n')
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($i -eq $lines.Count - 1 -and $lines[$i] -ceq '') { continue }
        if ($lines[$i] -cnotmatch '\A(win-v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)) ([0-9a-f]{40}) ([0-9a-f]{64})\z') { throw 'UPDATE_UNKNOWN' }
        if ($tags.ContainsKey($Matches[1]) -or $known.ContainsKey($Matches[2])) { throw 'UPDATE_UNKNOWN' }
        $tags[$Matches[1]] = $true; $known[$Matches[2]] = $Matches[3]
    }
    return $known
}

function Get-PhaseOldManifest {
    param([string]$Commit, $Known)
    if (!$Known.ContainsKey($Commit)) { throw 'UPDATE_UNKNOWN' }
    $releases = Join-Path (Get-EntryRoot) 'releases'
    $release = Join-Path $releases $Commit
    $file = Join-Path $release 'MANIFEST.sha256'
    try {
        foreach ($target in @($releases, $release, $file)) {
            if ((Get-Item -LiteralPath $target -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'UPDATE_UNKNOWN' }
        }
        $bytes = [IO.File]::ReadAllBytes($file)
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $hash = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() }
        finally { $sha.Dispose() }
        if ($hash -cne $Known[$Commit]) { throw 'UPDATE_UNKNOWN' }
        return ,$bytes
    } catch { throw 'UPDATE_UNKNOWN' }
}

function Remove-PhaseUpdateStage {
    param([string]$User, [string]$LinuxHome, [string]$Stage, [string]$Identity, $Files)
    $hashes = @{}
    $sha = [Security.Cryptography.SHA256]::Create()
    try { foreach ($name in $Files.Keys) { $hashes[$name] = [BitConverter]::ToString($sha.ComputeHash($Files[$name])).Replace('-', '').ToLowerInvariant() } }
    finally { $sha.Dispose() }
    $cleanupProbe = @'
import base64, hashlib, json, os, pathlib, re, stat, sys
p = pathlib.Path(sys.argv[1]); fd = None
try:
    if not re.fullmatch(r'\.campaign-board-upd-tmp-[A-Za-z0-9]{8}', p.name): raise ValueError()
    fd = os.open(p, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    info = os.fstat(fd)
    if f'{info.st_dev}:{info.st_ino}' != sys.argv[2] or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700: raise ValueError()
    expected = json.loads(base64.b64decode(sys.argv[3], validate=True))
    allowed = {'update.py', 'update.sh', 'messages-he.json', 'MANIFEST.sha256', 'OLD-MANIFEST.sha256', 'predecessors.txt'}
    if set(expected) != allowed: raise ValueError()
    names = os.listdir(fd)
    if set(names) - allowed: raise ValueError()
    def identity(st):
        return (st.st_dev, st.st_ino, st.st_mode, st.st_uid, st.st_nlink, st.st_size, st.st_mtime_ns, st.st_ctime_ns)
    verified = {}
    for name in names:
        child = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        with os.fdopen(child, 'rb') as stream:
            st = os.fstat(stream.fileno())
            if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_nlink != 1 or st.st_size > 16 * 1024 * 1024: raise ValueError()
            if hashlib.sha256(stream.read()).hexdigest() != expected[name]: raise ValueError()
            verified[name] = st
    # No recursive removal, and no following directory entries through links.
    for name, st in verified.items():
        if identity(os.stat(name, dir_fd=fd, follow_symlinks=False)) != identity(st): raise ValueError()
        os.unlink(name, dir_fd=fd)
    current = p.lstat()
    if current.st_dev != info.st_dev or current.st_ino != info.st_ino: raise ValueError()
    os.rmdir(p)
    print('REMOVED')
except (OSError, ValueError, KeyError):
    print('RETAINED')
finally:
    if fd is not None: os.close(fd)
'@
    $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($hashes | ConvertTo-Json -Depth 20 -Compress)))
    $result = Invoke-Wsl -User $User -Home $LinuxHome -Arguments @('/usr/bin/python3', '-I', '-S', '-', $Stage, $Identity, $encoded) -Stdin ([Text.Encoding]::UTF8.GetBytes($cleanupProbe)) -TimeoutMs 15000
    return (!$result.Code -and !$result.TimedOut -and !$result.StdoutTruncated -and $result.ExitCode -eq 0 -and $result.Stdout.Trim() -ceq 'REMOVED')
}

function Invoke-PhaseUpdate {
    param([ValidateSet('check', 'advance')][string]$Operation, [string]$Name = '', [switch]$StopBoard)
    $stage = ''; $stageIdentity = ''; $outcome = $null; $files = @{}
    try {
        $source = Read-EntryJson (Join-Path (Get-EntryRoot) 'source.json')
        if (!(Test-PhaseSource $source)) { return (New-PhaseResult 'need-user' 'SOURCE_MISSING') }
        $release = Get-PhaseReleaseData @('install/wsl/update.sh', 'install/wsl/update.py', 'install/windows/predecessors.txt', 'install/messages-he.json')
        if ($source.commit -cne $release.Commit) { return (New-PhaseResult 'need-user' 'UPDATE_UNKNOWN') }
        $chain = $release.Files['install/windows/predecessors.txt'].Bytes
        $known = Get-PhasePredecessors $chain
        $account = Resolve-PhaseName $Name
        if ($account.Result) { return $account.Result }
        $ownership = Confirm-PhaseOwner $account.Name
        if ($ownership.ExitCode -ne 0) { return $ownership }
        $resolved = Resolve-WslHome -User $account.Name -TimeoutMs (Get-PhaseTimeout 120000)
        if (!$resolved.Success -or !(Test-WslHome $resolved.Home)) { return (New-PhaseResult 'fail' 'HOME_INVALID') }
        $linuxHome = $resolved.Home.TrimEnd('/')
        if ($Operation -ceq 'check') {
            # stdin executes only the authenticated NEW release bytes. The small
            # chain is inert base64 argv data. No Linux staging or journal writes.
            $native = Invoke-Wsl -User $account.Name -Home $resolved.Home -Arguments @('/usr/bin/python3', '-I', '-S', '-', 'check', $source.repository, $release.Commit, '--predecessors-base64', [Convert]::ToBase64String($chain)) -Stdin $release.Files['install/wsl/update.py'].Bytes -TimeoutMs (Get-PhaseTimeout 120000)
            return (Convert-PhaseResult $native 'update-check')
        }
        # Read detached HEAD as data, without invoking any installed checkout code.
        # Recovery stages the journal's newX manifest after exchange, otherwise plain HEAD.
        $headProbe = @'
import json, os, pathlib, re, stat, sys
h = pathlib.Path(sys.argv[1]); live = h / 'campaign-board'
def regular(p):
    if not stat.S_ISREG(p.lstat().st_mode): raise ValueError()
    return p.read_bytes()
try:
    if not os.path.lexists(live): print('NONE'); sys.exit(0)
    for p in (h, live, live / '.git'):
        if not stat.S_ISDIR(p.lstat().st_mode): raise ValueError()
    old = regular(live / '.git/HEAD').decode('ascii').removesuffix('\n')
    journal = h / '.campaign-board/update-journal.json'
    if os.path.lexists(journal):
        try:
            if not stat.S_ISDIR(journal.parent.lstat().st_mode): raise ValueError()
            j = json.loads(regular(journal))
            state = j['state']
            if state in ('swapped', 'superseded') or (state == 'swapping' and live.lstat().st_ino == j['stageInode']):
                if live.lstat().st_ino != j['stageInode'] or old != j['newX']: raise ValueError()
                old = j['newX']
            elif state == 'done':
                if old != j['newX']: raise ValueError()
            elif state not in ('planned', 'swapping', 'rolled-back') and not re.fullmatch(r'(moving|moved):[0-9]+', state):
                raise ValueError()
        except Exception:
            print('JOURNAL'); sys.exit(0)
    if not isinstance(old, str) or not re.fullmatch('[0-9a-f]{40}', old): raise ValueError()
    print('@@board step=update-check status=ok code=UPDATE_SOURCE oldX=' + old)
except Exception:
    print('UNKNOWN')
'@
        $head = Invoke-Wsl -User $account.Name -Home $resolved.Home -Arguments @('/usr/bin/python3', '-I', '-S', '-', $linuxHome) -Stdin ([Text.Encoding]::UTF8.GetBytes($headProbe)) -TimeoutMs (Get-PhaseTimeout 120000)
        if ($head.Code -ceq 'NATIVE_UNAVAILABLE') { throw 'NATIVE_UNAVAILABLE' }
        if ($head.TimedOut -or $head.Code -or $head.StdoutTruncated -or $head.ExitCode -ne 0) { throw 'UPDATE_UNKNOWN' }
        $old = $head.Stdout.TrimEnd([char[]]"`r`n")
        if ($old -ceq 'NONE') { throw 'UPDATE_UNKNOWN' }
        if ($old -ceq 'JOURNAL') { return (New-PhaseResult 'fail' 'UPDATE_JOURNAL') }
        if ($old -cnotmatch '\A@@board step=update-check status=ok code=UPDATE_SOURCE oldX=([0-9a-f]{40})\z') { throw 'UPDATE_UNKNOWN' }
        $old = $Matches[1]
        # A current-release retry may be cleaning a done journal. Otherwise the
        # only authority for retained old bytes is the new release's chain.
        $oldManifest = if ($old -ceq $release.Commit) { $release.Manifest } else { Get-PhaseOldManifest $old $known }
        $mkdir = Invoke-Wsl -User $account.Name -Home $resolved.Home -Arguments @('/usr/bin/mktemp', '-d', "$linuxHome/.campaign-board-upd-tmp-XXXXXXXX") -TimeoutMs (Get-PhaseTimeout 120000)
        if ($mkdir.Code -ceq 'NATIVE_UNAVAILABLE') { throw 'NATIVE_UNAVAILABLE' }
        if ($mkdir.TimedOut -or $mkdir.Code -or $mkdir.StdoutTruncated -or $mkdir.ExitCode -ne 0) { throw 'UPDATE_FAILED' }
        if ($mkdir.Stdout -cnotmatch ('\A' + [regex]::Escape("$linuxHome/.campaign-board-upd-tmp-") + '[A-Za-z0-9]{8}\r?\n?\z')) { throw 'UPDATE_FAILED' }
        $stage = $mkdir.Stdout.TrimEnd([char[]]"`r`n")
        $files = @{
            'update.sh' = $release.Files['install/wsl/update.sh'].Bytes
            'update.py' = $release.Files['install/wsl/update.py'].Bytes
            'messages-he.json' = $release.Files['install/messages-he.json'].Bytes
            'MANIFEST.sha256' = $release.Manifest
            'predecessors.txt' = $chain
            'OLD-MANIFEST.sha256' = $oldManifest
        }
        $identityProbe = @'
import os, stat, sys
p = os.lstat(sys.argv[1])
if not stat.S_ISDIR(p.st_mode) or p.st_uid != os.getuid() or stat.S_IMODE(p.st_mode) != 0o700: sys.exit(1)
print(f'{p.st_dev}:{p.st_ino}')
'@
        $identity = Invoke-Wsl -User $account.Name -Home $resolved.Home -Arguments @('/usr/bin/python3', '-I', '-S', '-', $stage) -Stdin ([Text.Encoding]::UTF8.GetBytes($identityProbe)) -TimeoutMs (Get-PhaseTimeout 15000)
        if ($identity.Code -or $identity.TimedOut -or $identity.StdoutTruncated -or $identity.ExitCode -ne 0 -or $identity.Stdout -cnotmatch '\A[0-9]+:[0-9]+\r?\n?\z') { throw 'UPDATE_FAILED' }
        $stageIdentity = $identity.Stdout.Trim()
        foreach ($file in $files.Keys) {
            if (!(Copy-WslUserBytes -User $account.Name -LinuxHome $resolved.Home -Target "$stage/$file" -Bytes $files[$file] -TimeoutMs 120000)) { throw 'UPDATE_FAILED' }
        }
        $arguments = @('/usr/bin/bash', '--norc', "$stage/update.sh", 'advance', $source.repository, $release.Commit, "$stage/MANIFEST.sha256", "$stage/OLD-MANIFEST.sha256", "$stage/predecessors.txt")
        if ($StopBoard) { $arguments += '--stop-board' }
        # Fixed CI fault only; neither a buyer nor an inherited WSLENV enables it.
        if ($env:CAMPAIGN_BOARD_TEST -ceq '1' -and $env:CAMPAIGN_BOARD_CI_RUNNER -ceq '1' -and $env:CAMPAIGN_BOARD_CI_UPDATE_CRASH -ceq 'after-env') {
            $arguments = @('/usr/bin/env', 'CAMPAIGN_BOARD_TEST=1', 'CAMPAIGN_BOARD_CI_RUNNER=1', 'CAMPAIGN_BOARD_CI_UPDATE_CRASH=after-env') + $arguments
        }
        # Best-effort, owner-private stderr survives stage cleanup and worker exit.
        # A diagnostic write failure must never prevent or change advance.
        $stderrLog = Join-Path (Get-EntryRoot) 'advance.stderr.log'
        try { Write-AtomicUtf8 -Path $stderrLog -Text '' -AllowAclFallback } catch {}
        $native = Invoke-Wsl -User $account.Name -Home $resolved.Home -Arguments $arguments -TimeoutMs (Get-PhaseTimeout 1800000)
        try { Write-AtomicUtf8 -Path $stderrLog -Text ([string](Get-EntryOptionalField $native 'Stderr')) -AllowAclFallback } catch {}
        $outcome = Convert-PhaseResult $native 'advance'
        return $outcome
    } catch {
        $outcome = if ($_.Exception.Message -ceq 'UPDATE_UNKNOWN') { New-PhaseResult 'need-user' 'UPDATE_UNKNOWN' } else { Get-PhaseReleaseFailure $_ 'UPDATE_FAILED' }
        return $outcome
    } finally {
        if ($stage) {
            $removed = $false
            if ($stageIdentity) {
                try { $removed = Remove-PhaseUpdateStage $account.Name $resolved.Home $stage $stageIdentity $files } catch {}
            }
            if (!$removed -and $outcome) { $outcome | Add-Member -NotePropertyName StageRetained -NotePropertyValue $stage }
        }
    }
}

function Get-PhaseAnswersFile {
    $path = Join-Path (Get-EntryRoot) 'answers.json'
    # GetAttributes also sees dangling links. Only a missing path means no answers.
    try { $attributes = [IO.File]::GetAttributes($path) }
    catch [IO.FileNotFoundException] { return $null }
    catch [IO.DirectoryNotFoundException] { return $null }
    if ($attributes -band ([IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Device)) { throw 'ENTRY_STATE' }
    return $path
}

function Open-PhaseAnswersLock {
    $state = Get-EntryRoot
    [void][IO.Directory]::CreateDirectory($state)
    $path = Join-Path $state 'answers.lock'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            try { $attributes = [IO.File]::GetAttributes($path) }
            catch [IO.FileNotFoundException] { $attributes = 0 }
            if ($attributes -band ([IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Device)) { throw 'ENTRY_STATE' }
            return [IO.File]::Open($path, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        } catch [IO.IOException] {
            if ($clock.ElapsedMilliseconds -ge 1000) { return $null }
            Start-Sleep -Milliseconds 50
        }
    } while ($true)
}

function Get-PhaseRetainedAnswers {
    # Read saved ownership only; readiness must never provision or choose a user.
    $saved = Read-EntryJson (Join-Path (Get-EntryRoot) 'linux-user.json')
    $name = Get-EntryOptionalField $saved 'name'
    if (!(Test-PhaseLinuxName $name)) { return (New-PhaseResult 'need-user' 'ANSWERS_NONE') }
    $ownership = Confirm-PhaseOwner $name -RootReady
    if ($ownership.Code -ceq 'ROOT_WAIT') { return (New-PhaseResult 'need-user' 'ROOT_WAIT') }
    if ($ownership.ExitCode -ne 0) { return $ownership }
    $resolved = Resolve-WslHome -User $name -TimeoutMs (Get-PhaseTimeout 120000)
    if (!$resolved.Success) { return (New-PhaseResult 'fail' 'HOME_INVALID') }
    # One bounded user probe. Do not run setup or source a saved environment.
    $probe = @'
unset CAMPAIGN_BOARD_STATE_DIR CAMPAIGN_BOARD_TEST BASH_ENV ENV NODE_OPTIONS NODE_PATH
cb_answers="$PWD/.campaign-board/inbox/answers.json"
if [ -f "$cb_answers" ] && [ ! -L "$cb_answers" ]; then
    printf '%s\n' '@@board step=answers-ready status=ok code=ANSWERS_RETAINED'; exit 0
fi
if [ -e "$cb_answers" ] || [ -L "$cb_answers" ]; then
    printf '%s\n' '@@board step=answers-ready status=fail code=ENTRY_STATE'; exit 20
fi
cb_board_root="$PWD/campaign-board"
if [ -f "$cb_board_root/.env.local" ]; then
    cb_tools="$PWD/.campaign-board/tools"
    if source "$cb_board_root/install/lib/tools.sh" 2>/dev/null && cb_tools_node_path >/dev/null 2>/dev/null; then
        /usr/bin/env -i "HOME=$PWD" "PATH=$cb_node_dir/bin:/usr/bin:/bin:/usr/sbin:/sbin" "$cb_node_dir/bin/node" "$cb_board_root/install/lib/finish.mjs" configure-present "$cb_board_root" --read-only >/dev/null 2>/dev/null
        cb_rc=$?
        if [ "$cb_rc" -eq 0 ]; then
            printf '%s\n' '@@board step=answers-ready status=ok code=CONFIGURE_READY'; exit 0
        elif [ "$cb_rc" -eq 10 ]; then
            printf '%s\n' '@@board step=answers-ready status=need-user code=CONFIGURE_BUSY'; exit 10
        fi
    fi
fi
printf '%s\n' '@@board step=answers-ready status=need-user code=ANSWERS_NONE'; exit 10
'@
    $native = Invoke-Wsl -User $name -Home $resolved.Home -Arguments @('/usr/bin/bash', '--norc', '-p', '-s') -Stdin ([Text.Encoding]::UTF8.GetBytes($probe.Replace("`r`n", "`n") + "`n")) -TimeoutMs (Get-PhaseTimeout 90000)
    $result = Convert-PhaseResult $native 'answers-ready'
    if (($result.Status -ceq 'ok' -and $result.Code -cnotin @('ANSWERS_RETAINED', 'CONFIGURE_READY')) -or
        ($result.Status -ceq 'need-user' -and $result.Code -cnotin @('ANSWERS_NONE', 'CONFIGURE_BUSY')) -or $result.Status -ceq 'skip') {
        return (New-PhaseResult 'fail' 'PROTOCOL_ERROR')
    }
    return $result
}

function Invoke-PhaseAnswersReady {
    param([switch]$Replace)
    $lock = $null
    try {
        $lock = Open-PhaseAnswersLock
        if (!$lock) { return (New-PhaseResult 'need-user' 'ANSWERS_BUSY') }
        $path = Get-PhaseAnswersFile
        if ($path) {
            if (!$Replace) { return (New-PhaseResult 'ok' 'ANSWERS_PRESENT') }
            Initialize-NativeAnswers
            if (![BoardInstallAnswersV1]::DeleteIfMatches($path, [NullString]::Value, $null)) { throw 'ENTRY_STATE' }
        }
        if ($Replace) { return (New-PhaseResult 'need-user' 'ANSWERS_NONE') }
        $lock.Dispose(); $lock = $null
        return (Get-PhaseRetainedAnswers)
    } catch { return (Get-PhaseReleaseFailure $_ 'ENTRY_STATE') }
    finally { if ($lock) { $lock.Dispose() } }
}

function Invoke-PhaseLinuxStep {
    param([string]$Step, [string]$Name = '')
    $timeouts = @{ node = 900000; python = 900000; 'claude-install' = 1200000; deps = 1800000; browser = 1800000; configure = 1800000; doctor = 300000; 'claude-status' = 120000 }
    if ($Step -cnotin @('node', 'python', 'claude-install', 'deps', 'browser', 'configure', 'doctor', 'claude-status')) { return (New-PhaseResult 'fail' 'USAGE') }
    try {
        $account = Resolve-PhaseName $Name
        if ($account.Result) { return $account.Result }
        $ownership = Confirm-PhaseOwner $account.Name
        if ($ownership.ExitCode -ne 0) { return $ownership }
        $resolved = Resolve-WslHome -User $account.Name -TimeoutMs (Get-PhaseTimeout 120000)
        if (!$resolved.Success) { return (New-PhaseResult 'fail' 'HOME_INVALID') }
        if ($Step -ceq 'configure') {
            $lock = Open-PhaseAnswersLock
            if (!$lock) { return (New-PhaseResult 'need-user' 'ANSWERS_BUSY') }
            try {
                $answers = Get-PhaseAnswersFile
                if ($answers) {
                    $bytes = [IO.File]::ReadAllBytes($answers)
                    $sha = [Security.Cryptography.SHA256]::Create()
                    try { $sentHash = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '') }
                    finally { $sha.Dispose() }
                    $sent = Send-WslInput -User $account.Name -Home $resolved.Home -Kind answers -Bytes $bytes -TimeoutMs (Get-PhaseTimeout 120000)
                    $result = Convert-PhaseResult $sent 'receive'
                    if ($result.ExitCode -ne 0) { return $result }
                    if ($result.Code -cne 'RECEIVE_OK') { return (New-PhaseResult 'fail' 'PROTOCOL_ERROR') }
                    # Hash and mark the same open handle; keep replacements or busy files.
                    try {
                        Initialize-NativeAnswers
                        [void][BoardInstallAnswersV1]::DeleteIfMatches($answers, $sentHash, $null)
                    } catch { if ($_.Exception.Message -ceq 'ADDTYPE_TEMP') { throw } }
                }
            } finally { $lock.Dispose() }
        }
        $native = Invoke-Wsl -User $account.Name -Home $resolved.Home -Arguments @('/usr/bin/bash', '--norc', ($resolved.Home.TrimEnd('/') + '/campaign-board/board.sh'), 'run', $Step) -TimeoutMs (Get-PhaseTimeout $timeouts[$Step])
        return (Convert-PhaseResult $native $Step)
    } catch { return (Get-PhaseReleaseFailure $_ 'ENTRY_STATE') }
}

function Invoke-PhaseClaudeLogin {
    param([string]$Name = '')
    try {
        $account = Resolve-PhaseName $Name
        if ($account.Result) { return $account.Result }
        $ownership = Confirm-PhaseOwner $account.Name
        if ($ownership.ExitCode -ne 0) { return $ownership }
        $resolved = Resolve-WslHome -User $account.Name -TimeoutMs (Get-PhaseTimeout 120000)
        if (!$resolved.Success) { return (New-PhaseResult 'fail' 'HOME_INVALID') }
        Test-WslUser $account.Name
        if (!(Test-WslHome $resolved.Home)) { return (New-PhaseResult 'fail' 'HOME_INVALID') }
        $status = Invoke-PhaseLinuxStep 'claude-status' $account.Name
        if ($status.Status -cne 'need-user' -or $status.Code -cne 'CLAUDE_LOGIN') { return $status }
    } catch { return (Get-PhaseReleaseFailure $_ 'ENTRY_STATE') }
    try {
        Start-WslWindow -User $account.Name -Home $resolved.Home
        return (New-PhaseResult 'need-user' 'CLAUDE_LOGIN_WINDOW')
    } catch { return (New-PhaseResult 'fail' 'LOGIN_WINDOW_FAILED') }
}

function Invoke-PhaseLoginWait {
    param([string]$Name = '')
    $interval = 10000; $deadline = 600000
    if ($env:CAMPAIGN_BOARD_TEST -ceq '1' -and $env:CAMPAIGN_BOARD_LOGIN_INTERVAL_MS -cmatch '\A[1-9][0-9]{0,7}\z') {
        $interval = [Math]::Min($interval, [int]$env:CAMPAIGN_BOARD_LOGIN_INTERVAL_MS)
    }
    if ($env:CAMPAIGN_BOARD_TEST -ceq '1' -and $env:CAMPAIGN_BOARD_LOGIN_DEADLINE_MS -cmatch '\A[1-9][0-9]{0,7}\z') {
        $deadline = [Math]::Min($deadline, [int]$env:CAMPAIGN_BOARD_LOGIN_DEADLINE_MS)
    }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $phaseLoginBudget = @{ Clock = $clock; Deadline = $deadline }
    # At least one probe always runs, so a slow start can never report a
    # timeout without asking whether the login already completed.
    do {
        $result = Invoke-PhaseLinuxStep 'claude-status' $Name
        if ($result.ExitCode -eq 0) { return $result }
        if ($result.Code -ceq 'NATIVE_UNAVAILABLE') { return $result }
        if ($clock.ElapsedMilliseconds -ge $deadline) { break }
        if ($result.Status -cne 'need-user' -or $result.Code -cnotin @('CLAUDE_LOGIN', 'STEP_BUSY')) { return $result }
        $remaining = $deadline - $clock.ElapsedMilliseconds
        if ($remaining -le 0) { break }
        Start-Sleep -Milliseconds ([int][Math]::Min($interval, $remaining))
    } while ($clock.ElapsedMilliseconds -lt $deadline)
    return (New-PhaseResult 'need-user' 'CLAUDE_LOGIN_TIMEOUT')
}

function Get-PhaseShortcutProfile {
    $userProfile = [Environment]::GetFolderPath('UserProfile')
    if ($env:CAMPAIGN_BOARD_TEST -ceq '1' -and $env:CAMPAIGN_BOARD_SHORTCUT_PROFILE) { $userProfile = $env:CAMPAIGN_BOARD_SHORTCUT_PROFILE }
    if (![IO.Path]::IsPathRooted($userProfile)) { throw 'ENTRY_STATE' }
    return $userProfile
}

function Test-PhaseOwnedFile {
    param([string]$Path, [string]$RecordedPath, [string]$Sha256)
    if (!$Sha256 -or $RecordedPath -cne $Path) { return $false }
    if (![IO.File]::Exists($Path) -or ((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
    return ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ceq $Sha256)
}

function New-PhaseShortcutResult {
    param([string]$Status, [string]$Code, [string]$Folder)
    $result = New-PhaseResult $Status $Code
    $result | Add-Member -NotePropertyName Folder -NotePropertyValue $Folder
    return $result
}

function Initialize-PhaseShellLink {
    if ($null -ne ('BoardInstallShellLinkV1' -as [type])) { return }
    # Keep the COM vtable order and C# 5 syntax for Windows PowerShell 5.1.
    Invoke-BoardAddType -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

public static class BoardInstallShellLinkV1 {
    // The installer's fixed argument buffer includes the terminating NUL.
    public const int INFOTIPSIZE = 1024;
    private const int PathBufferSize = 32768;

    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    private class ShellLink { }

    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"),
        InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellLinkW {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path,
            int size, IntPtr findData, uint flags);
        void GetIDList(out IntPtr idList);
        void SetIDList(IntPtr idList);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder description, int size);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string description);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder directory, int size);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string directory);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder arguments, int size);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string arguments);
        void GetHotkey(out short hotkey);
        void SetHotkey(short hotkey);
        void GetShowCmd(out int command);
        void SetShowCmd(int command);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int size, out int index);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string path, int index);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path, uint reserved);
        void Resolve(IntPtr window, uint flags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string path);
    }

    public sealed class ShortcutData {
        public string TargetPath { get; set; }
        public string Arguments { get; set; }
        public string WorkingDirectory { get; set; }
        public string IconLocation { get; set; }
    }

    public static void Save(string path, string target, string arguments, string directory, string iconPath) {
        if (arguments == null || arguments.Length >= INFOTIPSIZE)
            throw new ArgumentException("Shortcut arguments exceed the INFOTIPSIZE buffer.");
        object instance = new ShellLink();
        try {
            IShellLinkW link = (IShellLinkW)instance;
            link.SetPath(target);
            link.SetArguments(arguments);
            link.SetWorkingDirectory(directory);
            link.SetIconLocation(iconPath, 0);
            ((IPersistFile)instance).Save(path, true);
        } finally {
            Marshal.FinalReleaseComObject(instance);
        }
    }

    public static ShortcutData Read(string path) {
        object instance = new ShellLink();
        try {
            ((IPersistFile)instance).Load(path, 0);
            IShellLinkW link = (IShellLinkW)instance;
            StringBuilder target = new StringBuilder(PathBufferSize);
            StringBuilder arguments = new StringBuilder(INFOTIPSIZE);
            StringBuilder directory = new StringBuilder(PathBufferSize);
            StringBuilder icon = new StringBuilder(PathBufferSize);
            int iconIndex;
            link.GetPath(target, target.Capacity, IntPtr.Zero, 4); // SLGP_RAWPATH
            link.GetArguments(arguments, arguments.Capacity);
            link.GetWorkingDirectory(directory, directory.Capacity);
            link.GetIconLocation(icon, icon.Capacity, out iconIndex);
            return new ShortcutData {
                TargetPath = Environment.ExpandEnvironmentVariables(target.ToString()), Arguments = arguments.ToString(),
                WorkingDirectory = directory.ToString(),
                IconLocation = Environment.ExpandEnvironmentVariables(icon.ToString()) + "," + iconIndex.ToString(System.Globalization.CultureInfo.InvariantCulture)
            };
        } finally {
            Marshal.FinalReleaseComObject(instance);
        }
    }
}
'@ -ErrorAction Stop
}

function New-PhaseShortcutFailure {
    param([System.Management.Automation.ErrorRecord]$ErrorRecord)
    # Diagnostics are test-only and must never replace the phase result.
    try {
        $path = $env:CAMPAIGN_BOARD_ERROR_RECORD
        if ($env:CAMPAIGN_BOARD_TEST -ceq '1' -and $path -and
            [IO.Path]::IsPathRooted($path) -and $path -notmatch '\A[A-Za-z]:(?![\\/])' -and
            !($env:OS -eq 'Windows_NT' -and $path -match '\A[\\/](?![\\/])')) {
            $text = $ErrorRecord.Exception.ToString() + [Environment]::NewLine + $ErrorRecord.ScriptStackTrace
            [IO.File]::WriteAllText($path, $text, (New-Object Text.UTF8Encoding $false))
        }
    } catch { }
    return (Get-PhaseReleaseFailure $ErrorRecord 'ENTRY_STATE')
}

function Invoke-PhaseShortcut {
    param([string]$Name = '')
    $newIconPath = $null
    $iconBackup = $null
    $iconBackupHash = $null
    $iconCommitted = $false
    try {
        $account = Resolve-PhaseName $Name
        if ($account.Result) { return $account.Result }
        $ownership = Confirm-PhaseOwner $account.Name
        if ($ownership.ExitCode -ne 0) { return $ownership }
        $resolved = Resolve-WslHome -User $account.Name -TimeoutMs (Get-PhaseTimeout 120000)
        if (!$resolved.Success) { return (New-PhaseResult 'fail' 'HOME_INVALID') }
        $userProfile = Get-PhaseShortcutProfile
        $command = Start-WslWindow -User $account.Name -Home $resolved.Home -Script 'launch.sh' -WorkingDirectory $userProfile -Describe
        # Leave room for NUL in the INFOTIPSIZE (1024 character) buffer.
        if ($command.CommandLine.Length -ge 1024) { throw 'Shortcut arguments exceed the INFOTIPSIZE buffer.' }
        $desktop = [Environment]::GetFolderPath('Desktop')
        if ($env:CAMPAIGN_BOARD_TEST -ceq '1' -and $env:CAMPAIGN_BOARD_SHORTCUT_DESKTOP) { $desktop = $env:CAMPAIGN_BOARD_SHORTCUT_DESKTOP }
        $state = Get-EntryRoot
        [void][IO.Directory]::CreateDirectory($state)
        $recordPath = Join-Path $state 'shortcut.json'
        $record = $null
        try { $record = Read-EntryJson $recordPath } catch { }
        $nameText = Get-BoardMessage 'SHORTCUT_NAME'
        if (!$nameText -or $nameText.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -ge 0) { throw 'ENTRY_STATE' }
        $folders = @($desktop, $userProfile)
        # Reuse an owned fallback, even when its recorded command is outdated.
        foreach ($folder in $folders) {
            if (!$folder) { continue }
            $path = Join-Path $folder ($nameText + '.lnk')
            if ($record -and (Test-PhaseOwnedFile $path $record.Path $record.Sha256)) { $folders = @($folder); break }
        }
        $icon = $command.File + ',0'
        $iconPath = Join-Path $state 'board.ico'
        $iconHash = $null
        $iconOwned = $record -and (Test-PhaseOwnedFile $iconPath $record.IconPath $record.IconSha256)
        if ($iconOwned) { $iconHash = $record.IconSha256 }
        if ($iconOwned -or !(Test-Path -LiteralPath $iconPath)) {
            $release = Split-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) -Parent
            $shippedIcon = Join-Path (Join-Path $release 'app') 'favicon.ico'
            if ([IO.File]::Exists($shippedIcon) -and
                (!$iconOwned -or (Get-FileHash -LiteralPath $shippedIcon -Algorithm SHA256).Hash -cne $iconHash)) {
                $iconTemp = Join-Path $state ('.board-' + [Guid]::NewGuid().ToString('N') + '.ico')
                try {
                    [IO.File]::Copy($shippedIcon, $iconTemp, $false)
                    $copiedHash = (Get-FileHash -LiteralPath $iconTemp -Algorithm SHA256).Hash
                    if ($iconOwned) {
                        # Recheck ownership immediately before replacing only our file.
                        $iconHash = $null
                        if (Test-PhaseOwnedFile $iconPath $record.IconPath $record.IconSha256) {
                            $iconBackup = Join-Path $state ('.board-' + [Guid]::NewGuid().ToString('N') + '.bak')
                            $iconBackupHash = $record.IconSha256
                            try {
                                [IO.File]::Replace($iconTemp, $iconPath, $iconBackup)
                                $newIconPath = $iconPath; $iconHash = $copiedHash
                            } catch {
                                # Replace may have moved the original before failing.
                                try {
                                    if (!(Test-Path -LiteralPath $iconPath) -and (Test-PhaseOwnedFile $iconBackup $iconBackup $iconBackupHash)) {
                                        [IO.File]::Move($iconBackup, $iconPath)
                                    }
                                } catch { }
                                if (Test-PhaseOwnedFile $iconPath $record.IconPath $record.IconSha256) { $iconHash = $record.IconSha256 }
                            }
                        }
                    } else {
                        # Never overwrite a file that appeared after the existence check.
                        try { [IO.File]::Move($iconTemp, $iconPath); $newIconPath = $iconPath; $iconHash = $copiedHash }
                        catch { if (!(Test-Path -LiteralPath $iconPath)) { throw } }
                    }
                } finally { try { if ([IO.File]::Exists($iconTemp)) { [IO.File]::Delete($iconTemp) } } catch { } }
            }
        }
        $destinationError = $null
        if ($iconHash) { $icon = $iconPath + ',0' }
        foreach ($folder in $folders) {
            if (!$folder) { continue }
            $path = Join-Path $folder ($nameText + '.lnk')
            $owned = $record -and (Test-PhaseOwnedFile $path $record.Path $record.Sha256)
            if ((Test-Path -LiteralPath $path) -and !$owned) { return (New-PhaseShortcutResult 'need-user' 'SHORTCUT_EXISTS' $folder) }
            if ($owned -and $record.TargetPath -ceq $command.File -and $record.Arguments -ceq $command.CommandLine -and
                $record.WorkingDirectory -ceq $userProfile -and $record.IconLocation -ceq $icon -and $record.IconSha256 -ceq $iconHash) {
                $iconCommitted = $true
                return (New-PhaseShortcutResult 'skip' 'SHORTCUT_PRESENT' $folder)
            }
            $temp = Join-Path $folder ('.board-' + [Guid]::NewGuid().ToString('N') + '.lnk')
            $published = $false
            try {
                if ($env:CAMPAIGN_BOARD_TEST -ceq '1' -and $env:CAMPAIGN_BOARD_SHORTCUT_RECORD) {
                    $shortcutData = @{ Path = $path; TargetPath = $command.File; Arguments = $command.CommandLine; WorkingDirectory = $userProfile; IconLocation = $icon }
                    $json = $shortcutData | ConvertTo-Json -Depth 20
                    [IO.File]::WriteAllText($temp, $json, (New-Object Text.UTF8Encoding $false))
                    Write-AtomicUtf8 $env:CAMPAIGN_BOARD_SHORTCUT_RECORD $json
                } else {
                    Initialize-PhaseShellLink
                    $shellIconPath = if ($iconHash) { $iconPath } else { $command.File }
                    [BoardInstallShellLinkV1]::Save($temp, $command.File, $command.CommandLine, $userProfile, $shellIconPath)
                }
                $shortcutHash = (Get-FileHash -LiteralPath $temp -Algorithm SHA256).Hash
                if ($owned) {
                    # Recheck ownership immediately before replacing only our file.
                    if (!(Test-PhaseOwnedFile $path $record.Path $record.Sha256)) { return (New-PhaseShortcutResult 'need-user' 'SHORTCUT_EXISTS' $folder) }
                    [IO.File]::Replace($temp, $path, [NullString]::Value)
                } else {
                    [IO.File]::Move($temp, $path)
                }
                $published = $true
                $saved = @{ Path = $path; TargetPath = $command.File; Arguments = $command.CommandLine; WorkingDirectory = $userProfile; Sha256 = $shortcutHash; IconLocation = $icon; IconPath = $iconPath; IconSha256 = $iconHash }
                Write-AtomicUtf8 $recordPath ($saved | ConvertTo-Json -Depth 20)
                $iconCommitted = $true
                $code = if ($folder -ceq $desktop) { 'SHORTCUT_CREATED' } else { 'SHORTCUT_HOME' }
                return (New-PhaseShortcutResult 'ok' $code $folder)
            } catch {
                if ($published) {
                    if (Test-PhaseOwnedFile $path $path $shortcutHash) { [IO.File]::Delete($path) }
                    return (New-PhaseShortcutFailure $_)
                }
                if ((Test-Path -LiteralPath $path) -and !($record -and (Test-PhaseOwnedFile $path $record.Path $record.Sha256))) { return (New-PhaseShortcutResult 'need-user' 'SHORTCUT_EXISTS' $folder) }
                if ($owned -or $folder -ceq $userProfile) { return (New-PhaseShortcutFailure $_) }
                $destinationError = $_
            } finally { try { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } } catch { } }
        }
        if ($destinationError) { return (New-PhaseShortcutFailure $destinationError) }
        throw 'No shortcut destination is available.'
    } catch { return (New-PhaseShortcutFailure $_) }
    finally {
        # Cleanup is best effort and must never replace the phase result.
        try {
            if ($newIconPath -and !$iconCommitted -and $iconBackup -and
                (Test-PhaseOwnedFile $newIconPath $newIconPath $iconHash) -and
                (Test-PhaseOwnedFile $iconBackup $iconBackup $iconBackupHash)) {
                [IO.File]::Replace($iconBackup, $newIconPath, [NullString]::Value)
            }
        } catch { }
        try {
            if ($newIconPath -and !$iconCommitted -and !$iconBackup -and
                (Test-PhaseOwnedFile $newIconPath $newIconPath $iconHash)) { [IO.File]::Delete($newIconPath) }
        } catch { }
        try {
            if ($iconBackup -and (Test-PhaseOwnedFile $iconBackup $iconBackup $iconBackupHash)) { [IO.File]::Delete($iconBackup) }
        } catch { }
    }
}

function Invoke-PhaseFirstStart {
    param([string]$Name = '')
    try {
        $account = Resolve-PhaseName $Name
        if ($account.Result) { return $account.Result }
        $ownership = Confirm-PhaseOwner $account.Name
        if ($ownership.ExitCode -ne 0) { return $ownership }
        $resolved = Resolve-WslHome -User $account.Name -TimeoutMs (Get-PhaseTimeout 120000)
        if (!$resolved.Success) { return (New-PhaseResult 'fail' 'HOME_INVALID') }
        $ready = Invoke-Wsl -User $account.Name -Home $resolved.Home -Arguments @('/usr/bin/bash', '--norc', '-p', ($resolved.Home.TrimEnd('/') + '/campaign-board/install/wsl/launch.sh'), '--check-ready') -TimeoutMs (Get-PhaseTimeout 120000)
        if ($ready.Code -ceq 'NATIVE_UNAVAILABLE') { throw 'NATIVE_UNAVAILABLE' }
        if ($ready.TimedOut -or $ready.Code -or $ready.ExitCode -ne 0) { return (New-PhaseResult 'need-user' 'FIRST_START_NOT_READY') }
        Start-WslWindow -User $account.Name -Home $resolved.Home -Script 'launch.sh' -WorkingDirectory (Get-PhaseShortcutProfile)
        return (New-PhaseResult 'ok' 'FIRST_START_OPENED')
    } catch { return (Get-PhaseReleaseFailure $_ 'FIRST_START_FAILED') }
}
