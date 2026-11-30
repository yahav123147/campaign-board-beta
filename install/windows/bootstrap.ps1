$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$OutputEncoding = New-Object Text.UTF8Encoding $false
# Release header: only these three values are filled by the release tool.
$BoardZipUrl = '__BOARD_ZIP_URL__'
$BoardZipSha256 = '__BOARD_ZIP_SHA256__'
$BoardCommit = '__BOARD_COMMIT__'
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
