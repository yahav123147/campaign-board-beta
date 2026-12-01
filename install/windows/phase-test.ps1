# Test driver only. The Windows background worker and later packages call the bodies directly.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib/native.ps1')
. (Join-Path $PSScriptRoot 'lib/entry.ps1')
. (Join-Path $PSScriptRoot 'lib/phases.ps1')
. (Join-Path $PSScriptRoot 'lib/network.ps1')
$phase = 'board'
$result = New-PhaseResult 'fail' 'USAGE'
$stopBoard = $args.Count -in @(2, 3) -and $args[0] -ceq 'advance' -and $args[$args.Count - 1] -ceq '--stop-board'
if ($env:CAMPAIGN_BOARD_TEST -ceq '1' -and ($args.Count -in @(1, 2) -or ($args.Count -eq 3 -and $args[0] -ceq 'advance' -and $args[2] -ceq '--stop-board'))) {
    $name = if ($args.Count -eq 3 -or ($args.Count -eq 2 -and !$stopBoard)) { [string]$args[1] } else { '' }
    $requested = [string]$args[0]
    if ($requested -cin @('network', 'ca', 'net-probe', 'linux-name', 'root-script', 'provision', 'clone', 'advance', 'update-check', 'node', 'python', 'claude-install', 'deps', 'browser', 'configure', 'doctor', 'claude-status', 'claude-login', 'login-wait', 'shortcut', 'first-start')) {
        $phase = $requested
        switch -CaseSensitive ($phase) {
            'network' { if ($args.Count -eq 1) { $result = Invoke-PhaseNetwork } }
            'ca' { $result = Invoke-PhaseCa $name }
            'net-probe' { $result = Invoke-PhaseNetProbe $name }
            'linux-name' { if ($args.Count -eq 1) { $result = Get-PhaseLinuxName } }
            'root-script' { if ($args.Count -eq 1) { $result = Install-PhaseRootScript } }
            'provision' { $result = Invoke-PhaseProvision $name }
            'claude-login' { $result = Invoke-PhaseClaudeLogin $name }
            'login-wait' { $result = Invoke-PhaseLoginWait $name }
            'shortcut' { $result = Invoke-PhaseShortcut $name }
            'first-start' { $result = Invoke-PhaseFirstStart $name }
            'update-check' { $result = Invoke-PhaseUpdate -Operation 'check' -Name $name }
            'advance' { $result = Invoke-PhaseUpdate -Operation 'advance' -Name $name -StopBoard:$stopBoard }
            'clone' { $result = Invoke-PhaseClone $name }
            default { $result = Invoke-PhaseLinuxStep $phase $name }
        }
    }
}
# On PowerShell 5.1 redirected Hebrew may use OEM encoding; tests assert only the protocol line.
$hostsText = [string](Get-EntryOptionalField $result 'Hosts')
Write-Output (Get-BoardMessage $result.Code @{ hosts = $hostsText; folder = [string](Get-EntryOptionalField $result 'Folder') })
$line = "@@board step=$phase status=$($result.Status) code=$($result.Code)"
if ($hostsText) { $line += " hosts=$hostsText" }
Write-Output $line
exit $result.ExitCode
