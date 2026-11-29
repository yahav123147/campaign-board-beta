# Test driver only. The future worker calls the bodies directly.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib/native.ps1')
. (Join-Path $PSScriptRoot 'lib/entry.ps1')
. (Join-Path $PSScriptRoot 'lib/phases.ps1')
$phase = 'board'
$result = New-PhaseResult 'fail' 'USAGE'
if ($env:CAMPAIGN_BOARD_TEST -ceq '1' -and $args.Count -in @(1, 2)) {
    $name = if ($args.Count -eq 2) { [string]$args[1] } else { '' }
    $requested = [string]$args[0]
    if ($requested -cin @('linux-name', 'root-script', 'provision', 'clone', 'node', 'python', 'claude-install', 'deps', 'browser', 'configure', 'doctor')) {
        $phase = $requested
        switch -CaseSensitive ($phase) {
            'linux-name' { if ($args.Count -eq 1) { $result = Get-PhaseLinuxName } }
            'root-script' { if ($args.Count -eq 1) { $result = Install-PhaseRootScript } }
            'provision' { $result = Invoke-PhaseProvision $name }
            'clone' { $result = Invoke-PhaseClone $name }
            default { $result = Invoke-PhaseLinuxStep $phase $name }
        }
    }
}
# On PowerShell 5.1 redirected Hebrew may use OEM encoding; tests assert only the protocol line.
Write-Output (Get-BoardMessage $result.Code)
Write-Output "@@board step=$phase status=$($result.Status) code=$($result.Code)"
exit $result.ExitCode
