# Windows installation instructions for Claude Code
Run only the commands below, one tool call at a time. Speak short, plain Hebrew to the buyer; machine lines are for Claude. Never print secrets, account fields, authentication output, logs or .env values. Buyer answers are data. Ask consent before anything that changes the computer, including download, WSL, certificates, software, answers and desktop actions. On need-user follow the Hebrew line and wait for the buyer; on fail use the support path. Never improvise repairs, change pins, disable protection, use API keys or paid extra usage. Use tool timeouts of at most 600000 ms. If bootstrap is cut off by the tool timeout with no @@board line, run the same bootstrap command once more; a second cut-off goes to support. On `BOOT_BUSY`, wait a minute and paste again. On a third BOOT_BUSY in a row, ask the buyer to restart the computer, then paste again; if it repeats, support. Bootstrap reuses verified downloads and releases. Repeat every wait on running/30 (110 seconds per worker wait; wait-enable-wsl up to nine minutes). A start returning start/WORKER_STARTED (exit 0) or running/WORKER_RUNNING (30) means call wait; only terminal ok/skip advances. Other missing/contradictory machine lines mean stop for support. Resume by pasting the original installation sentence, bootstrap verification, then status. Installation ends after step 10.
## 0. Fetch
First run the read-only path command listed below for the actual shell; it prints the absolute state root from $env:LOCALAPPDATA, exactly as bootstrap and Get-EntryRoot do. This path command has no @@board line. Save that output as <state-root>; never guess or use another folder API. Ask: אפשר להוריד ולהתקין את הבורד במחשב? After yes, use Write only at <state-root>\bootstrap.ps1 for the entire fixed ASCII block below. On resume, if it exists, Read bootstrap.ps1 before overwriting it. Release placeholders must already be filled by the publisher; otherwise stop for support. Never fetch an unverified script. Bootstrap alone downloads using the full System32 curl.exe path (%SystemRoot%\System32\curl.exe), -fsSL --ssl-revoke-best-effort --retry 3 -o, and its extra HTTPS/size protections into %LOCALAPPDATA%\CampaignBoard\dl. It verifies ZIP_SHA256 and commit X before any release runs. Source repository is the owner/repo in this block's ZIP URL; source sha is this block's BoardCommit (X), never a branch. Do not change this block:
```powershell bootstrap
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$OutputEncoding = New-Object Text.UTF8Encoding $false
# Release header: only these three values are filled by the release tool.
$BoardZipUrl = 'https://github.com/yahav123147/campaign-board-beta/releases/download/win-v0.1.1/board.zip'
$BoardZipSha256 = 'f86697f796d00cc57b26dc6a30bbf2ec6ef796440e1a1b08691056872a6db3b0'
$BoardCommit = '9abd73a57299c343095326af3e424bef17ef4094'
$ErrorActionPreference = 'Stop'; $script:MessageRoot = $null
function Complete-Bootstrap {
    param([string]$Code, [int]$ExitCode)
    $message = $Code
    if ($script:MessageRoot) {
        try {
            $catalog = Get-Content -LiteralPath (Join-Path $script:MessageRoot 'install/messages-he.json') -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($catalog.PSObject.Properties[$Code]) { $message = [string]$catalog.$Code }
        } catch {}
    }
    if ($Code -ceq 'BOOT_BUSY') { $message = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15fXm9eUINeT16fXlCDXldeU15PXkdenINep15XXkSDXkNeqINee16nXpNeYINeU15TXqten16DXlC4=')) }
    Write-Output $message; $status = if ($ExitCode -eq 0) { 'ok' } elseif ($ExitCode -eq 10) { 'need-user' } else { 'fail' }
    Write-Output "@@board step=bootstrap status=$status code=$Code"
    exit $ExitCode
}
function Test-BootName {
    param([string]$Name)
    if (!$Name -or $Name -match '[\\:\x00-\x1f\x7f]' -or $Name.StartsWith('/')) { return $false }
    foreach ($part in $Name.TrimEnd('/').Split('/')) {
        if (!$part -or $part -eq '.' -or $part -eq '..' -or $part -match '[. ]$|[<>"|?*]' -or
            $part -match '^(?i:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3])(?:\.|$)') { return $false }
    }
    return $true
}
function Get-BootPath {
    param([string]$Root, [string]$Name)
    if (!(Test-BootName $Name)) { throw 'BOOT_ZIP' }
    $prefix = [IO.Path]::GetFullPath($Root).TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
    $full = [IO.Path]::GetFullPath((Join-Path $Root $Name))
    if (!$full.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'BOOT_ZIP' }
    return $full
}
function Test-BootManifest {
    param([string]$Root)
    try {
        if ((Get-Item -LiteralPath $Root -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
        $all = New-Object 'Collections.Generic.List[IO.FileSystemInfo]'; $pending = New-Object 'Collections.Generic.Stack[string]'; $pending.Push($Root)
        while ($pending.Count) {
            foreach ($item in @(Get-ChildItem -LiteralPath $pending.Pop() -Force)) {
                if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
                $all.Add($item); if ($item.PSIsContainer) { $pending.Push($item.FullName) }
            }
        }
        $lines = @(Get-Content -LiteralPath (Join-Path $Root 'MANIFEST.sha256') -Encoding UTF8)
        if ($lines.Count -lt 1 -or $lines[0] -cne "# commit $BoardCommit") { return $false }
        $expected = New-Object 'Collections.Generic.Dictionary[string,string]' ([StringComparer]::Ordinal)
        foreach ($line in ($lines | Select-Object -Skip 1)) {
            if ($line -cnotmatch '^([0-9a-f]{64})  (.+)$') { return $false }
            $sha = $Matches[1]; $name = $Matches[2]
            if (!(Test-BootName $name) -or $name.EndsWith('/') -or $name -ieq 'MANIFEST.sha256' -or $expected.ContainsKey($name)) { return $false }
            $expected[$name] = $sha
        }
        $actual = New-Object 'Collections.Generic.Dictionary[string,string]' ([StringComparer]::Ordinal)
        $prefix = [IO.Path]::GetFullPath($Root).TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
        foreach ($item in $all) {
            if ($item.PSIsContainer) { continue }
            $name = $item.FullName.Substring($prefix.Length).Replace('\', '/')
            if ($name -ceq 'MANIFEST.sha256') { continue }
            $actual.Add($name, $item.FullName)
        }
        foreach ($name in $actual.Keys) { if (!$expected.ContainsKey($name)) { return $false } }
        foreach ($name in $expected.Keys) { if (!$actual.ContainsKey($name)) { return $false } }
        foreach ($name in $actual.Keys) {
            if ((Get-FileHash -LiteralPath $actual[$name] -Algorithm SHA256).Hash.ToLowerInvariant() -cne $expected[$name]) { return $false }
        }
        return $true
    } catch { return $false }
}
function Invoke-BootDownload {
    param([string]$Directory, [string]$PartName)
    $process = New-Object Diagnostics.Process
    try {
        $info = $process.StartInfo; $prefix = @()
        if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_CURL_EXE) {
            $info.FileName = $env:CAMPAIGN_BOARD_CURL_EXE
            if ($env:CAMPAIGN_BOARD_CURL_PREFIX) { $prefix = @($env:CAMPAIGN_BOARD_CURL_PREFIX) }
        } else { $info.FileName = Join-Path ([Environment]::SystemDirectory) 'curl.exe' }
        $tokens = @($prefix) + @('-q', '-fsSL', '--proto', '=https', '--proto-redir', '=https', '--max-filesize', '268435456', '--ssl-revoke-best-effort', '--retry', '3', '--speed-limit', '1024', '--speed-time', '60', '-o', $PartName, $BoardZipUrl)
        foreach ($token in $tokens) { if ($token -cnotmatch '\A[A-Za-z0-9._:/=@+,-]+\z') { throw 'BOOT_DOWNLOAD' } }
        $info.Arguments = $tokens -join ' '
        $info.WorkingDirectory = $Directory
        $info.UseShellExecute = $false; $info.CreateNoWindow = $true
        $info.RedirectStandardError = $true; $info.RedirectStandardOutput = $true
        [void]$process.Start()
        $stderr = $process.StandardError.ReadToEndAsync()
        $stdout = $process.StandardOutput.ReadToEndAsync()
        if (!$process.WaitForExit(480000)) {
            $process.Kill(); [void]$process.WaitForExit(5000)
            return -1
        }
        return $process.ExitCode
    } finally { $process.Dispose() }
}
function Move-BootDirectory {
    param([string]$Source, [string]$Destination)
    for ($retry = 0; $retry -lt 10; $retry++) {
        try { [IO.Directory]::Move($Source, $Destination); return }
        catch [IO.IOException] { if ($retry -eq 9) { throw }; Start-Sleep -Milliseconds 500 }
        catch [UnauthorizedAccessException] { if ($retry -eq 9) { throw }; Start-Sleep -Milliseconds 500 }
    }
}
$partial = $null; $temp = $null; $download = $null; $runLock = $null; $failure = 'BOOT_UNCONFIGURED'
try {
    foreach ($value in @($BoardZipUrl, $BoardZipSha256, $BoardCommit)) {
        if ($value.StartsWith('__') -or $value.StartsWith('RELEASE_')) { Complete-Bootstrap 'BOOT_UNCONFIGURED' 20 }
    }
    if ($BoardZipSha256 -cnotmatch '\A[0-9a-f]{64}\z' -or $BoardCommit -cnotmatch '\A[0-9a-f]{40}\z') { Complete-Bootstrap 'BOOT_UNCONFIGURED' 20 }
    $failure = 'BOOT_URL'
    if ($BoardZipUrl -cnotmatch '\Ahttps://github\.com/[A-Za-z0-9_-]+/[A-Za-z0-9_.-]+/releases/download/[A-Za-z0-9_+.-]+/[A-Za-z0-9_+.-]+\.zip\z') { Complete-Bootstrap 'BOOT_URL' 20 }
    if ($BoardZipUrl -match '/\.\.?(/|$)') { Complete-Bootstrap 'BOOT_URL' 20 }
    $failure = 'BOOT_PATH'
    $local = $env:LOCALAPPDATA
    if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and (Test-Path Env:CAMPAIGN_BOARD_LOCALAPPDATA)) { $local = $env:CAMPAIGN_BOARD_LOCALAPPDATA }
    if (!$local -or $local -match '[\x00-\x1f\x7f]|(^|[\\/])\.\.([\\/]|$)|^[\\/]{2}|^[A-Za-z]:(?![\\/])' -or
        ![IO.Path]::IsPathRooted($local) -or ($env:OS -eq 'Windows_NT' -and $local -notmatch '^[A-Za-z]:[\\/]')) { throw 'BOOT_PATH' }
    $state = Join-Path $local 'CampaignBoard'
    $dl = Join-Path $state 'dl'; $releases = Join-Path $state 'releases'
    [void][IO.Directory]::CreateDirectory($dl); [void][IO.Directory]::CreateDirectory($releases)
    $failure = 'BOOT_STATE'
    try { $runLock = [IO.File]::Open((Join-Path $dl 'bootstrap.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None) }
    catch [IO.IOException] { Complete-Bootstrap 'BOOT_BUSY' 10 }
    # Only installer-named partial download files older than one hour, under the run lock.
    foreach ($item in @(Get-ChildItem -LiteralPath $dl -Force)) {
        if ($item.Name -cmatch '\Aboard-[0-9a-f]{32}\.zip\.part\z' -and $item.LastWriteTimeUtc -lt [DateTime]::UtcNow.AddHours(-1) -and
            !($item.Attributes -band ([IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Directory))) {
            try { [IO.File]::Delete($item.FullName) } catch { }
        }
    }
    $archive = Join-Path $dl ("board-$BoardZipSha256.zip")
    if (![IO.File]::Exists($archive) -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -cne $BoardZipSha256) {
        $failure = 'BOOT_DOWNLOAD'
        $partName = 'board-' + [Guid]::NewGuid().ToString('N') + '.zip.part'
        $download = Join-Path $dl $partName
        $exitCode = Invoke-BootDownload $dl $partName
        if ($exitCode -in @(35, 51, 53, 54, 58, 59, 60, 64, 66, 77, 80, 82, 83, 90, 91)) { Complete-Bootstrap 'BOOT_TLS' 20 }
        if ($exitCode -in @(2, 4)) { Complete-Bootstrap 'BOOT_CURL_OLD' 20 }
        if ($exitCode -eq 63) { Complete-Bootstrap 'BOOT_HASH' 20 }
        if ($exitCode -ne 0) { Complete-Bootstrap 'BOOT_DOWNLOAD' 20 }
        $failure = 'BOOT_HASH'
        if ((Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash.ToLowerInvariant() -cne $BoardZipSha256) { Complete-Bootstrap 'BOOT_HASH' 20 }
        if ([IO.File]::Exists($archive)) { [IO.File]::Delete($archive) }
        [IO.File]::Move($download, $archive)
    }
    $failure = 'BOOT_ZIP'; $release = Join-Path $releases $BoardCommit; $reuse = $false
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($archive)
    try {
        if ([IO.Directory]::Exists($release)) {
            $stream = $null; $sha = [Security.Cryptography.SHA256]::Create()
            try {
                $stream = $zip.GetEntry('campaign-council/MANIFEST.sha256').Open()
                $zipManifestHash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '')
                $reuse = $zipManifestHash -ceq (Get-FileHash -LiteralPath (Join-Path $release 'MANIFEST.sha256') -Algorithm SHA256).Hash -and (Test-BootManifest $release)
            } catch { $reuse = $false } finally { if ($stream) { $stream.Dispose() }; $sha.Dispose() }
        }
        if (!$reuse) {
            $partial = Join-Path $releases ($BoardCommit + '.partial-' + [Guid]::NewGuid().ToString('N'))
            [void][IO.Directory]::CreateDirectory($partial)
            if ($zip.Entries.Count -gt 20000) { throw 'BOOT_ZIP' }
            [long]$total = 0; $seen = @{}
            foreach ($entry in $zip.Entries) {
                $name = $entry.FullName
                if (!(Test-BootName $name) -or !$name.StartsWith('campaign-council/', [StringComparison]::Ordinal)) { throw 'BOOT_ZIP' }
                $name = $name.Substring('campaign-council/'.Length)
                if (!$name -and $entry.FullName -ceq 'campaign-council/') { continue }
                $target = Get-BootPath $partial $name
                if ($seen.ContainsKey($target)) { throw 'BOOT_ZIP' }; $seen[$target] = $true
                # Refuse Unix symlinks and special files as well as Windows reparse entries.
                $mode = ($entry.ExternalAttributes -shr 16) -band 61440
                if ($mode -notin @(0, 16384, 32768) -or ($entry.ExternalAttributes -band 1024)) { throw 'BOOT_ZIP' }
                $total += $entry.Length
                if ($total -gt 1073741824) { throw 'BOOT_ZIP' }
            }
            # Validate the entire archive, including aggregate size, before writing files.
            foreach ($entry in $zip.Entries) {
                $name = $entry.FullName.Substring('campaign-council/'.Length)
                if (!$name) { continue }
                $target = Get-BootPath $partial $name
                if ($name.EndsWith('/')) { [void][IO.Directory]::CreateDirectory($target); continue }
                [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
                $inputStream = $entry.Open(); $outputStream = $null
                try {
                    $outputStream = [IO.File]::Open($target, [IO.FileMode]::CreateNew)
                    $buffer = New-Object byte[] 65536; [long]$written = 0
                    while (($count = $inputStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
                        $written += $count
                        if ($written -gt $entry.Length) { throw 'BOOT_ZIP' }
                        $outputStream.Write($buffer, 0, $count)
                    }
                    if ($written -ne $entry.Length) { throw 'BOOT_ZIP' }
                } finally { $inputStream.Dispose(); if ($outputStream) { $outputStream.Dispose() } }
            }
            $failure = 'BOOT_MANIFEST'
            if (!(Test-BootManifest $partial)) { throw 'BOOT_MANIFEST' }
            $failure = 'BOOT_STATE'
            if ([IO.Directory]::Exists($release)) {
                try { $sameManifest = [IO.File]::Exists((Join-Path $release 'MANIFEST.sha256')) -and
                    (Get-FileHash -LiteralPath (Join-Path $release 'MANIFEST.sha256') -Algorithm SHA256).Hash -ceq
                    (Get-FileHash -LiteralPath (Join-Path $partial 'MANIFEST.sha256') -Algorithm SHA256).Hash }
                catch { $sameManifest = $false }
                if (!($sameManifest -and (Test-BootManifest $release))) {
                    Move-BootDirectory $release ($release + '.bad-' + [Guid]::NewGuid().ToString('N'))
                    Move-BootDirectory $partial $release
                }
            } else { Move-BootDirectory $partial $release }
        }
    } finally { $zip.Dispose() }
    $failure = 'BOOT_STATE'
    $partial = $null; $script:MessageRoot = $release
    $current = Join-Path $state 'current.json'; $temp = Join-Path $state ('.current-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    $manifestHash = (Get-FileHash -LiteralPath (Join-Path $release 'MANIFEST.sha256') -Algorithm SHA256).Hash.ToLowerInvariant()
    $json = @{ commit = $BoardCommit; zipSha256 = $BoardZipSha256; manifestSha256 = $manifestHash } | ConvertTo-Json -Depth 20 -Compress
    [IO.File]::WriteAllText($temp, $json, (New-Object Text.UTF8Encoding $false))
    if ([IO.File]::Exists($current)) { [IO.File]::Replace($temp, $current, [NullString]::Value) }
    else { [IO.File]::Move($temp, $current) }
    Complete-Bootstrap 'BOOT_OK' 0
} catch { Complete-Bootstrap $failure 20 }
finally {
    if ($download) { try { [IO.File]::Delete($download) } catch { } }
    if ($temp) { try { [IO.File]::Delete($temp) } catch { } }
    if ($runLock) { $runLock.Dispose() }
}
```
**Bash tool:** path before Write: `powershell.exe -NoProfile -Command '$ProgressPreference="SilentlyContinue"; $ErrorActionPreference="Stop"; [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false; Join-Path $env:LOCALAPPDATA "CampaignBoard"'`; bootstrap: `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command '$ProgressPreference="SilentlyContinue"; $ErrorActionPreference="Stop"; & (Join-Path $env:LOCALAPPDATA "CampaignBoard/bootstrap.ps1"); exit $LASTEXITCODE'`; board (replace enable-wsl with the requested command): `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command '$ProgressPreference="SilentlyContinue"; $ErrorActionPreference="Stop"; $current = Get-Content -LiteralPath (Join-Path $env:LOCALAPPDATA "CampaignBoard/current.json") -Raw -Encoding UTF8 | ConvertFrom-Json; & (Join-Path (Join-Path (Join-Path $env:LOCALAPPDATA "CampaignBoard/releases") $current.commit) "install/windows/board.ps1") enable-wsl; exit $LASTEXITCODE'`. Run one command per call.
**PowerShell tool (script block):** path before Write: `powershell.exe -NoProfile -Command { $ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false; Join-Path $env:LOCALAPPDATA 'CampaignBoard' }`; bootstrap: `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command { $ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; & (Join-Path $env:LOCALAPPDATA 'CampaignBoard/bootstrap.ps1'); exit $LASTEXITCODE }`; board (replace enable-wsl with the requested command): `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command { $ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; $current = Get-Content -LiteralPath (Join-Path $env:LOCALAPPDATA 'CampaignBoard/current.json') -Raw -Encoding UTF8 | ConvertFrom-Json; & (Join-Path (Join-Path (Join-Path $env:LOCALAPPDATA 'CampaignBoard/releases') $current.commit) 'install/windows/board.ps1') enable-wsl; exit $LASTEXITCODE }`. Run one command per call.
1. Run `board.ps1 status`. Map every code: `STATUS_RUNNING` -> `board.ps1 wait-enable-wsl`; `STATUS_ENABLED` -> step 2; `STATUS_EMPTY` -> step 0; `STATUS_READY`, `STATUS_CANCELLED`, `STATUS_FAILED` -> ask consent, say: יקפוץ חלון שמבקש אישור: לחץ 'כן' (או 'Yes'), then `board.ps1 enable-wsl`. Its skip/`WSL_PRESENT` -> step 2. Wait only for an active elevation request (`UAC_STARTED`, `UAC_WAITING`, `WSL_INSTALLING`, or `STATUS_RUNNING`) or after enable-wsl times out. On `UAC_WAITING` ask the buyer to click the flashing shield, then wait again. Repeat wait on running/30; `WSL_ENABLED` -> step 2. On `RESTART_REQUIRED`, ask the buyer to restart and paste the same sentence, then resume from status.
2. Run `board.ps1 distro`. On `WSL_MISSING` return to step 1's consent and enable-wsl. A second WSL_MISSING right after WSL_ENABLED: ask the buyer to restart; if it repeats after the restart, stop for support without another UAC prompt. On `DISTRO_REPAIR` ask consent to change WSL, then `board.ps1 start <phase>` / `board.ps1 wait <phase>` for exactly the returned distro-install or distro-version; rerun distro after success. Repairs can take 20 minutes. On `DISTRO_NOT_READY` show its Hebrew line and pause. Allow distro up to 3 x 120 seconds plus overhead.
3. Run `board.ps1 network` (under two minutes). On `NET_INSPECTED` explain: נמצא סינון אינטרנט במחשב. אפשר להשתמש באישור שלו כדי להמשיך? Only after yes run `board.ps1 start ca`, then `board.ps1 wait ca`. On `NET_BLOCKED` show the returned host names and ask the buyer to contact the filter provider. CA import body can take five minutes plus checks.
4. Ask consent to install the supporting software, then `board.ps1 start provision` / `board.ps1 wait provision`; `board.ps1 start net-probe` / `board.ps1 wait net-probe`; `board.ps1 source <owner/repo> <sha>` using this file's pinned ZIP URL repository and BoardCommit. Run each pair sequentially until terminal. Packages can take 30 minutes plus user setup; net-probe up to six minutes plus staging. `NET_BLOCKED` lists hosts to open. Then run `board.ps1 update-check` before clone, and follow the update flow below. On `UPDATE_NONE`, continue to `board.ps1 start clone` / `board.ps1 wait clone` (15 minutes). `CLONE_MISMATCH` or `CLONE_FOLDER_EXISTS` stops immediately for support. **Update flow:** On `UPDATE_AVAILABLE`, ask exactly: יש לך כבר בורד מותקן. לעדכן אותו לגרסה החדשה? העסקים, הקמפיינים וההתחברות ל-Claude נשמרים. On no, stop this installation attempt. On yes, tell the buyer: אל תפתח את הבורד עד שאגיד שהעדכון הסתיים. Then `board.ps1 start advance` / `board.ps1 wait advance` (30 minutes total); repeat wait on running/30. `UPDATE_JOURNAL_PENDING` means resume the interrupted update. If the pending journal belongs to a different release than the pasted sentence, ask the same update consent question above before running advance; on no, stop this installation attempt. If the pending release cannot be established from this conversation, ask that question as well. After consent (or when resuming the same already approved release), show its line, remind the buyer to keep the board closed, and use the same advance start/wait pair. On `UPDATE_BOARD_OPEN`, ask the buyer to close the board window, then rerun advance. After two consecutive `UPDATE_BOARD_OPEN` results, offer exactly: לסגור את הבורד בשבילך? Only after yes run `board.ps1 start advance --stop-board` / `board.ps1 wait advance`. `UPDATE_PORT_IN_USE`: follow its line once by closing the programs or restarting; if it repeats after a restart, stop for support. `UPDATE_STOP_FAILED`: restart the computer and paste the latest installation sentence again; never kill processes manually. `UPDATE_ROLLED_BACK` returned by advance: show its neutral line and rerun update-check, then this flow for the requested release. `UPDATE_ADVANCED` (or `UPDATE_NONE` on a retry): continue from the clone step above (`CLONE_PRESENT` after an update), then every later step below: node, python, claude-install, Claude status/login, deps, browser, configure, doctor, shortcut, first-start. Never skip those steps because the board worked before. Only after successful doctor and first-start say the update finished. `UPDATE_UNKNOWN`, `UPDATE_LOCAL_CHANGES`, `UPDATE_GIT_CONFIG`, `UPDATE_COLLISION`, `UPDATE_CONFLICT`, `UPDATE_JOURNAL`, `UPDATE_FAILED`, `UPDATE_FOLDER_IN_USE`, `UPDATE_RUN_ACTIVE`, `UPDATE_BUSY`: follow the supplied Hebrew line and pause; contact support wherever the line says so. `UPDATE_DONE` is the internal doctor completion result. `RUN_AS_ROOT` stops for support. `UPDATE_STAGE_RETAINED` lists a temporary staging folder kept because cleanup could not verify it; leave it in place and continue according to the terminal result. Stop-board never closes another application or interrupts an active council run.
5. With consent to install the tools, run `board.ps1 start node` / `board.ps1 wait node`, then `board.ps1 start python` / `board.ps1 wait python`, then `board.ps1 start claude-install` / `board.ps1 wait claude-install`. Body limits are 15, 15 and 20 minutes; each worker also allows setup time.
6. Run `board.ps1 claude-status`. On `CLAUDE_LOGIN`, ask consent to open sign-in, run `board.ps1 claude-login`; `CLAUDE_LOGIN_WINDOW` means a window opened. Say: נפתח חלון כניסה. השלם את הכניסה לקלוד בדפדפן וחזור לכאן. Then `board.ps1 start login-wait` / `board.ps1 wait login-wait` (ten minutes total). Do not reopen a pending login window. `CLAUDE_TIER`: show its line, have the buyer adjust their subscription and retry `board.ps1 claude-status`. `CLAUDE_TIER_UNKNOWN`: show its warning and require confirmation of a suitable subscription before proceeding. Never request account fields or a key.
7. Ask consent, then `board.ps1 start deps` / `board.ps1 wait deps`, then `board.ps1 start browser` / `board.ps1 wait browser`. Each body can take 30 minutes plus setup. Repeat each wait on running/30.
8. Run `board.ps1 answers-ready`. On `ANSWERS_RETAINED` or `CONFIGURE_READY`, run configure below without asking; `CONFIGURE_PRESENT` advances. On `ANSWERS_PRESENT` ask: יש תשובות שנשמרו קודם. להשתמש בהן או להחליף אותן? Keep -> ask consent to configure, then configure below. Replace -> ask consent to delete the saved answers, run `board.ps1 answers-ready --replace`, then follow `ANSWERS_NONE`. On `ANSWERS_NONE` ask separately, waiting for each answer: מה שם העסק שלך? Then: כתוב משפט אחד נכון על העסק ועל מה שאתה מוכר. Name is 1-80 characters, fact 1-400; nonblank single lines without control or direction-changing characters. Ask consent to save and configure. Use Write only at <state-root>\answers.json, UTF-8, exactly {"name":"<business name>","fact":"<one true sentence>"}, proper JSON escaping and no other keys. Never put answers in command arguments or read old answers/account files. Configure: `board.ps1 start configure` / `board.ps1 wait configure` (30 minutes plus setup/transfer). Successful receipt removes only an unchanged regular Windows answers file; a replacement survives. On ANSWERS_BUSY or CONFIGURE_BUSY, wait a minute and rerun step 8 from answers-ready.
9. Run `board.ps1 start doctor` / `board.ps1 wait doctor` (five minutes plus setup). Only `DOCTOR_OK` without an update-completion warning advances. `@@warning code=UPDATE_JOURNAL` means the update could not be marked finished and stops for support even with `DOCTOR_OK`. Failure uses support, never improvised shell fixes.
10. Ask: אפשר ליצור סמל לבורד ולפתוח אותו? After yes run `board.ps1 shortcut`, then `board.ps1 first-start`. Show the shortcut's Hebrew line and actual reported folder, including fallback to the home folder. Explain: אם שולחן העבודה מסונכרן עם OneDrive, הסמל עשוי להופיע גם במחשב אחר, אבל הבורד מותקן רק כאן. `FIRST_START_FAILED`: follow its Hebrew line and ask the buyer to double-click the icon or contact support. `FIRST_START_NOT_READY`: return to the installation checks. Say: נפתח חלון של הבורד. סגירת החלון עוצרת את הבורד. השאר את המחשב מחובר לחשמל ואת המכסה פתוח בזמן העבודה. Never run the server in a tool call.
**Need-user/failure fallback:** Follow the supplied Hebrew line on need-user and pause. `WORKER_STUCK`: show its line, restart and resume. `WORKER_LOST`: after resolving the cause, restart the same phase once; a second failure goes to support. Other failures stop for support. No Windows support bundle exists yet: ask the buyer to send support the last Hebrew line and machine line only. Never read/upload logs. `board.ps1 worker-clean` is support-only, with consent, after workers are inactive; it is not an installation step.
**Stop:** Close the board window. **Uninstall:** Not available yet on Windows; ask support. **Update:** Use the update flow in step 4 with the newest installation sentence. Do not run removal commands.
