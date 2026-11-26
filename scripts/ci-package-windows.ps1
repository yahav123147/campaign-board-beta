$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$destination = Join-Path $env:RUNNER_TEMP ('package-expand-' + $PSVersionTable.PSVersion.Major)
Expand-Archive -LiteralPath $env:PACKAGE_REPRO_ZIP -DestinationPath $destination -Force
$root = Join-Path $destination 'campaign-council'
$manifest = Get-Content -LiteralPath (Join-Path $root 'MANIFEST.sha256') -Encoding UTF8
$expected = @{}
foreach ($line in $manifest) {
    if ($line.StartsWith('#')) { continue }
    if ($line -notmatch '^([0-9a-f]{64})  (.+)$') { throw 'Invalid manifest line' }
    $expected[$Matches[2]] = $Matches[1]
}
$files = @(Get-ChildItem -LiteralPath $root -Recurse -File)
if ($files.Count -ne $expected.Count + 1) { throw 'Extracted file set mismatch' }
foreach ($name in $expected.Keys) {
    $file = Join-Path $root $name
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expected[$name]) {
        throw "Expand-Archive hash mismatch: $name"
    }
}
$zip = [System.IO.Compression.ZipFile]::OpenRead($env:PACKAGE_REPRO_ZIP)
try {
    if ($zip.Entries.Count -ne $expected.Count + 1) { throw 'ZipFile entry count mismatch' }
    $seen = @{}
    foreach ($entry in $zip.Entries) {
        $name = $entry.FullName.Substring('campaign-council/'.Length)
        if (-not $entry.FullName.StartsWith('campaign-council/') -or $seen.ContainsKey($name)) { throw 'Invalid ZIP path' }
        $seen[$name] = $true
        $stream = $entry.Open()
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try { $hash = ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '').ToLowerInvariant() }
        finally { $stream.Dispose(); $sha.Dispose() }
        $wanted = if ($name -eq 'MANIFEST.sha256') {
            (Get-FileHash -LiteralPath (Join-Path $root $name) -Algorithm SHA256).Hash.ToLowerInvariant()
        } else { $expected[$name] }
        if ($hash -ne $wanted) { throw "ZipFile hash mismatch: $name" }
    }
} finally { $zip.Dispose() }
Write-Output "Manifest verified with Expand-Archive and ZipFile on PowerShell $($PSVersionTable.PSVersion)"
