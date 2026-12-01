# Load native.ps1, entry.ps1 and phases.ps1 first. No console side effects.
function Get-NetworkHosts {
    param([byte[]]$Bytes)
    $hostsList = @()
    foreach ($line in ([Text.Encoding]::UTF8.GetString($Bytes) -split '\r?\n')) {
        if ($line -match '^\s*(#|$)') { continue }
        if ($line -cnotmatch '\A\s*([a-z0-9]+(?:[.-][a-z0-9]+)*)\s+(both|windows|mac)\s*\z') { throw 'ENTRY_STATE' }
        if ($Matches[2] -cne 'mac' -and $Matches[1] -cnotin $hostsList) { $hostsList += $Matches[1] }
    }
    if (!$hostsList.Count) { throw 'ENTRY_STATE' }
    return $hostsList
}

function Initialize-NetworkProbe {
    if ('CampaignBoardNetworkProbe' -as [type]) { return }
    Invoke-BoardAddType -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Threading.Tasks;
public sealed class CampaignBoardNetworkProbe : IDisposable {
    public string Host;
    public byte[][] ChainDer;
    public byte[][] SentDer;
    public bool Reachable;
    public bool WindowsTrusted;
    public bool InvalidCertificate;
    private TcpClient client;
    private SslStream stream;
    private Task connect;
    private Task handshake;
    private bool done;
    private Dictionary<string, bool> trusted;
    public static string Fingerprint(byte[] bytes) {
        using (SHA256 sha = SHA256.Create()) {
            return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
        }
    }
    private static bool ReadDerLength(byte[] der, ref int offset, int end, out int length) {
        length = 0;
        if (offset >= end) return false;
        int first = der[offset++];
        if (first < 128) { length = first; }
        else {
            int count = first & 127;
            // DER forbids indefinite lengths and redundant leading zeroes.
            if (count == 0 || count > 4 || count > end - offset || der[offset] == 0) return false;
            for (int i = 0; i < count; i++) {
                if (length > (Int32.MaxValue - der[offset]) / 256) return false;
                length = length * 256 + der[offset++];
            }
            if (length < 128) return false;
        }
        return length <= end - offset;
    }
    public static string AuthorityKeyIdentifier(byte[] der) {
        // AuthorityKeyIdentifier ::= SEQUENCE { keyIdentifier [0] IMPLICIT
        // OCTET STRING OPTIONAL, authorityCertIssuer [1] OPTIONAL,
        // authorityCertSerialNumber [2] OPTIONAL }. Never use issuer/serial as a key.
        if (der == null || der.Length < 2 || der[0] != 0x30) return null;
        int offset = 1, length;
        if (!ReadDerLength(der, ref offset, der.Length, out length) || length != der.Length - offset) return null;
        string key = null;
        int previous = -1;
        while (offset < der.Length) {
            int tag = der[offset++];
            int field = tag == 0x80 ? 0 : tag == 0xa1 ? 1 : tag == 0x82 ? 2 : -1;
            if (field <= previous || !ReadDerLength(der, ref offset, der.Length, out length) || length == 0) return null;
            previous = field;
            if (field == 0) key = BitConverter.ToString(der, offset, length).Replace("-", "").ToLowerInvariant();
            offset += length;
        }
        return key;
    }
    private bool Validate(object sender, X509Certificate cert, X509Chain chain, SslPolicyErrors errors) {
        InvalidCertificate = errors != SslPolicyErrors.None;
        if (chain != null && chain.ChainElements.Count > 0) {
            ChainDer = new byte[chain.ChainElements.Count][];
            for (int i = 0; i < chain.ChainElements.Count; i++) {
                ChainDer[i] = chain.ChainElements[i].Certificate.RawData;
            }
            WindowsTrusted = trusted.ContainsKey(Fingerprint(ChainDer[ChainDer.Length - 1]));
        }
        if (chain != null && chain.ChainPolicy.ExtraStore.Count > 0) {
            SentDer = new byte[chain.ChainPolicy.ExtraStore.Count][];
            for (int i = 0; i < SentDer.Length; i++) {
                SentDer[i] = chain.ChainPolicy.ExtraStore[i].RawData;
            }
        } else { SentDer = ChainDer; }
        // Observe only. No HTTP request or user data is sent on this stream.
        return true;
    }
    private void Tick() {
        if (done) return;
        if (connect == null || connect.IsFaulted || connect.IsCanceled) { done = true; return; }
        if (!connect.IsCompleted) return;
        if (handshake == null) {
            try {
                stream = new SslStream(client.GetStream(), false, Validate);
                // TLS 1.2 is supported by both Windows PowerShell 5.1 and 7.
                handshake = stream.AuthenticateAsClientAsync(Host, null, SslProtocols.Tls12, false);
            } catch { done = true; return; }
        }
        if (handshake.IsCompleted) {
            Reachable = handshake.Status == TaskStatus.RanToCompletion;
            done = true;
        }
    }
    public void Dispose() {
        try { if (stream != null) stream.Dispose(); } catch {}
        try { if (client != null) client.Close(); } catch {}
    }
    public static CampaignBoardNetworkProbe[] Run(string[] hosts) {
        var trusted = new Dictionary<string, bool>(StringComparer.Ordinal);
        foreach (StoreLocation location in new [] { StoreLocation.CurrentUser, StoreLocation.LocalMachine }) {
            using (var store = new X509Store(StoreName.Root, location)) {
                store.Open(OpenFlags.ReadOnly);
                foreach (X509Certificate2 cert in store.Certificates) {
                    try { trusted[Fingerprint(cert.RawData)] = true; } finally { cert.Dispose(); }
                }
            }
        }
        var probes = new List<CampaignBoardNetworkProbe>();
        var clock = Stopwatch.StartNew();
        try {
            foreach (string host in hosts) {
                var probe = new CampaignBoardNetworkProbe();
                probe.Host = host; probe.trusted = trusted; probes.Add(probe);
                try { probe.client = new TcpClient(); probe.connect = probe.client.ConnectAsync(host, 443); }
                catch { probe.done = true; }
            }
            while (clock.ElapsedMilliseconds < 15000) {
                bool pending = false;
                foreach (var probe in probes) { probe.Tick(); if (!probe.done) pending = true; }
                if (!pending) break;
                System.Threading.Thread.Sleep(20);
            }
            return probes.ToArray();
        } finally { foreach (var probe in probes) probe.Dispose(); }
    }
}
'@ -ErrorAction Stop
}

function ConvertTo-NetworkParameters {
    param($Key)
    # .NET 7+ may return null for absent algorithm parameters (for example Ed25519);
    # .NET Framework returns an empty array. Treat both as absent.
    if ($null -eq $Key.EncodedParameters -or $null -eq $Key.EncodedParameters.RawData) { return '' }
    return [Convert]::ToBase64String($Key.EncodedParameters.RawData)
}

function Test-NetworkMozillaIssuer {
    param($Certificate, $Keys, [byte[]]$RootSubject, $RootPublicKey)
    # Only a non-self-issued cross-sign of the built root can use the AKI rule.
    # Compare encoded names, not their display strings.
    $subject = [Convert]::ToBase64String($Certificate.SubjectName.RawData)
    # Decoded names also count, so a self-issued certificate cannot escape by
    # encoding its equal issuer and subject names differently.
    if ($subject -cne [Convert]::ToBase64String($RootSubject) -or
        $subject -ceq [Convert]::ToBase64String($Certificate.IssuerName.RawData) -or
        $Certificate.SubjectName.Name -ceq $Certificate.IssuerName.Name) { return $false }
    # A cross-sign certifies the same key, not merely the same subject name.
    $publicKey = $Certificate.PublicKey
    if ($publicKey.Oid.Value -cne $RootPublicKey.Oid -or
        [Convert]::ToBase64String($publicKey.EncodedKeyValue.RawData) -cne $RootPublicKey.KeyValue -or
        (ConvertTo-NetworkParameters $publicKey) -cne $RootPublicKey.Parameters) { return $false }
    $subjectKeyId = $null; $issuerKeyId = $null
    foreach ($extension in $Certificate.Extensions) {
        if ($extension.Oid.Value -ceq '2.5.29.14') {
            $ski = New-Object Security.Cryptography.X509Certificates.X509SubjectKeyIdentifierExtension $extension, $extension.Critical
            $subjectKeyId = $ski.SubjectKeyIdentifier.ToLowerInvariant()
        }
        if ($extension.Oid.Value -ceq '2.5.29.35') {
            $issuerKeyId = [CampaignBoardNetworkProbe]::AuthorityKeyIdentifier($extension.RawData)
        }
    }
    # Self-issued certificates can encode equal issuer and subject names differently.
    return ($issuerKeyId -and $issuerKeyId -cne $subjectKeyId -and $Keys.ContainsKey($issuerKeyId))
}

function Get-NetworkObservation {
    param($Release)
    if (!$Release) { $Release = Get-PhaseReleaseData @('install/endpoints.txt', 'install/mozilla-roots.txt') }
    $hostsList = @(Get-NetworkHosts $Release.Files['install/endpoints.txt'].Bytes)
    $roots = @{}; $keys = @{}
    foreach ($line in ([Text.Encoding]::UTF8.GetString($Release.Files['install/mozilla-roots.txt'].Bytes) -split '\r?\n')) {
        if ($line -match '^\s*(#|$)') { continue }
        if ($line -cnotmatch '\A([0-9a-f]{64}) ([0-9a-f]+|-)\z') { throw 'ENTRY_STATE' }
        $roots[$Matches[1]] = $true
        if ($Matches[2] -cne '-') { $keys[$Matches[2]] = $true }
    }
    if ($roots.Count -eq 0) { throw 'ENTRY_STATE' }
    Initialize-NetworkProbe
    if ($env:CAMPAIGN_BOARD_TEST -ceq '1' -and $env:CAMPAIGN_BOARD_NETWORK_OBSERVATION) {
        $observations = @(Read-EntryJson $env:CAMPAIGN_BOARD_NETWORK_OBSERVATION)
    } else {
        $observations = @([CampaignBoardNetworkProbe]::Run([string[]]$hostsList))
    }
    foreach ($hostName in $hostsList) {
        $matchesForHost = @($observations | Where-Object { $_.Host -ceq $hostName })
        if ($matchesForHost.Count -ne 1) { throw 'ENTRY_STATE' }
        $raw = $matchesForHost[0]
        $fingerprint = $null; $keyId = $null; $mozilla = $false; $pemBytes = $null
        $rootCa = $false; $rootDer = $null
        $trusted = (Get-EntryOptionalField $raw 'WindowsTrusted') -eq $true
        $invalid = (Get-EntryOptionalField $raw 'InvalidCertificate') -eq $true
        if ($raw.Reachable -eq $true -and $raw.ChainDer) {
            $chain = @($raw.ChainDer)
            [byte[]]$lastDer = if ($chain[-1] -is [string]) { [Convert]::FromBase64String($chain[-1]) } else { [byte[]]$chain[-1] }
            $lastCert = New-Object Security.Cryptography.X509Certificates.X509Certificate2 -ArgumentList @(,$lastDer)
            try {
                [byte[]]$rootSubject = $lastCert.SubjectName.RawData
                $lastKey = $lastCert.PublicKey
                $rootPublicKey = @{
                    Oid = $lastKey.Oid.Value
                    KeyValue = [Convert]::ToBase64String($lastKey.EncodedKeyValue.RawData)
                    Parameters = (ConvertTo-NetworkParameters $lastKey)
                }
            } finally { $lastCert.Dispose() }
            for ($index = 0; $index -lt $chain.Count; $index++) {
                [byte[]]$der = if ($chain[$index] -is [string]) { [Convert]::FromBase64String($chain[$index]) } else { [byte[]]$chain[$index] }
                $cert = New-Object Security.Cryptography.X509Certificates.X509Certificate2 -ArgumentList @(,$der)
                try {
                    $sha = [Security.Cryptography.SHA256]::Create()
                    try { $elementFingerprint = [BitConverter]::ToString($sha.ComputeHash($cert.RawData)).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }
                    $elementKeyId = $null; $elementCa = $false
                    foreach ($extension in $cert.Extensions) {
                        if ($extension.Oid.Value -ceq '2.5.29.14') {
                            $ski = New-Object Security.Cryptography.X509Certificates.X509SubjectKeyIdentifierExtension $extension, $extension.Critical
                            $elementKeyId = $ski.SubjectKeyIdentifier.ToLowerInvariant()
                        }
                        if ($extension.Oid.Value -ceq '2.5.29.19') {
                            $constraints = New-Object Security.Cryptography.X509Certificates.X509BasicConstraintsExtension $extension, $extension.Critical
                            $elementCa = $constraints.CertificateAuthority
                        }
                    }
                    $isRoot = $index -eq ($chain.Count - 1)
                    # Cross-signed Mozilla keys count only before the root element.
                    if ($roots.ContainsKey($elementFingerprint) -or (!$isRoot -and $elementKeyId -and $keys.ContainsKey($elementKeyId))) { $mozilla = $true }
                    if (Test-NetworkMozillaIssuer $cert $keys $rootSubject $rootPublicKey) { $mozilla = $true }
                    if ($isRoot) {
                        $fingerprint = $elementFingerprint; $keyId = $elementKeyId
                        $rootCa = $elementCa; $rootDer = $cert.RawData
                    }
                } finally { $cert.Dispose() }
            }
            # Windows may stop at its own root and omit the server's cross-sign.
            # An issuer-key match only suppresses export; net-probe checks Linux trust.
            foreach ($sent in @(Get-EntryOptionalField $raw 'SentDer')) {
                if ($null -eq $sent) { continue }
                [byte[]]$der = if ($sent -is [string]) { [Convert]::FromBase64String($sent) } else { [byte[]]$sent }
                $cert = New-Object Security.Cryptography.X509Certificates.X509Certificate2 -ArgumentList @(,$der)
                try { if (Test-NetworkMozillaIssuer $cert $keys $rootSubject $rootPublicKey) { $mozilla = $true } }
                finally { $cert.Dispose() }
            }
            # Export only the last element, a CA matched by fingerprint in Windows Root.
            if (!$mozilla -and $trusted -and !$invalid -and $rootCa) {
                $base64 = [Convert]::ToBase64String($rootDer)
                $lines = for ($i = 0; $i -lt $base64.Length; $i += 64) { $base64.Substring($i, [Math]::Min(64, $base64.Length - $i)) }
                $pemBytes = [Text.Encoding]::ASCII.GetBytes("-----BEGIN CERTIFICATE-----`n" + ($lines -join "`n") + "`n-----END CERTIFICATE-----`n")
            }
        }
        [pscustomobject]@{ Host = $hostName; Reachable = ($raw.Reachable -eq $true); Fingerprint = $fingerprint; KeyId = $keyId; Mozilla = [bool]$mozilla; WindowsTrusted = $trusted; InvalidCertificate = $invalid; RootCertificateAuthority = $rootCa; Pem = $pemBytes }
    }
}

function Get-NetworkDecision {
    param([object[]]$Observation)
    $blocked = @($Observation | Where-Object { !$_.Reachable } | ForEach-Object { $_.Host })
    $untrusted = @($Observation | Where-Object { $_.Reachable -and (!$_.Fingerprint -or $_.InvalidCertificate -or (!$_.Mozilla -and (!$_.WindowsTrusted -or !$_.RootCertificateAuthority))) })
    if ($untrusted.Count) { return (New-PhaseResult 'fail' 'NET_UNTRUSTED') }
    $inspection = @($Observation | Where-Object { $_.Reachable -and !$_.Mozilla })
    $fingerprints = @($inspection | ForEach-Object { $_.Fingerprint } | Select-Object -Unique)
    if ($fingerprints.Count -gt 1) { return (New-PhaseResult 'fail' 'NET_MULTIPLE_ROOTS') }
    if ($blocked.Count) {
        $result = New-PhaseResult 'need-user' 'NET_BLOCKED'
        $result | Add-Member -NotePropertyName Hosts -NotePropertyValue ($blocked -join ',')
        return $result
    }
    if ($inspection.Count) { return (New-PhaseResult 'ok' 'NET_INSPECTED') }
    return (New-PhaseResult 'ok' 'NET_CLEAN')
}

function Set-NetworkPrivateFile {
    param([string]$Path, [switch]$NewFile)
    if ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT) {
        $file = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
        if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'ENTRY_STATE' }
        if ($NewFile -and $file.Length -ne 0) { throw 'ENTRY_STATE' }
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        try { $sid = $identity.User } finally { $identity.Dispose() }
        # Read only the owner, never the SACL.
        $ownerAcl = New-Object Security.AccessControl.FileSecurity $Path, ([Security.AccessControl.AccessControlSections]::Owner)
        $owner = $ownerAcl.GetOwner([Security.Principal.SecurityIdentifier])
        # Only a just-created empty temp file may need its default owner changed
        # (an elevated token can default to Administrators). Never take over an
        # existing destination owned by another identity.
        if (!$owner.Equals($sid) -and !$NewFile) { throw 'ENTRY_STATE' }
        $acl = New-Object Security.AccessControl.FileSecurity
        if (!$owner.Equals($sid)) { $acl.SetOwner($sid) }
        $acl.SetAccessRuleProtection($true, $false)
        $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule $sid, 'FullControl', 'Allow'))
        # Persist only modified sections: DACL, plus owner only when different.
        # No unchanged owner or SACL is submitted to privileged ACL operations.
        if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::SetAccessControl($file, $acl) }
        else { $file.SetAccessControl($acl) }
    } else {
        throw 'ENTRY_STATE'
    }
}

function Write-NetworkPrivateBytes {
    param([string]$Path, [byte[]]$Bytes)
    $temp = Join-Path ([IO.Path]::GetDirectoryName($Path)) ('.board-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        $stream = [IO.File]::Open($temp, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        $stream.Dispose()
        Set-NetworkPrivateFile $temp -NewFile
        [IO.File]::WriteAllBytes($temp, $Bytes)
        if ([IO.File]::Exists($Path)) {
            if ((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'ENTRY_STATE' }
            Set-NetworkPrivateFile $Path
            [IO.File]::Replace($temp, $Path, [NullString]::Value)
        } else { [IO.File]::Move($temp, $Path) }
    } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
}

function Save-NetworkRecord {
    param([object[]]$Observation)
    $decision = Get-NetworkDecision $Observation
    if ($decision.ExitCode -ne 0) { throw $decision.Code }
    $state = Get-EntryRoot
    [void][IO.Directory]::CreateDirectory($state)
    $inspection = @($Observation | Where-Object { !$_.Mozilla })
    $fingerprint = $null
    $pemPath = Join-Path $state 'filter.pem'
    if ($inspection.Count) {
        $fingerprint = $inspection[0].Fingerprint
        Write-NetworkPrivateBytes -Path $pemPath -Bytes $inspection[0].Pem
    }
    $summary = @($Observation | Select-Object Host, Reachable, Fingerprint, KeyId, Mozilla, WindowsTrusted)
    $record = @{ version = 1; observedAt = [DateTime]::UtcNow.ToString('o'); inspectionRootFingerprint = $fingerprint; hosts = $summary }
    Write-NetworkPrivateBytes -Path (Join-Path $state 'network.json') -Bytes ([Text.Encoding]::UTF8.GetBytes(($record | ConvertTo-Json -Depth 20 -Compress)))
    if (!$fingerprint -and [IO.File]::Exists($pemPath)) { [IO.File]::Delete($pemPath) }
}

function Invoke-PhaseNetwork {
    try {
        $observation = @(Get-NetworkObservation)
        $result = Get-NetworkDecision $observation
        if ($result.ExitCode -eq 0) { Save-NetworkRecord $observation }
        return $result
    } catch { return (Get-PhaseReleaseFailure $_ 'ENTRY_STATE') }
}

function Invoke-PhaseCa {
    param([string]$Name = '')
    try {
        $state = Get-EntryRoot
        $record = Read-EntryJson (Join-Path $state 'network.json')
        if (!$record -or $record.version -ne 1 -or $null -eq $record.PSObject.Properties['inspectionRootFingerprint']) { throw 'ENTRY_STATE' }
        if ($null -ne $record.inspectionRootFingerprint -and $record.inspectionRootFingerprint -cnotmatch '\A[0-9a-f]{64}\z') { throw 'ENTRY_STATE' }
        $observation = @(Get-NetworkObservation)
        $decision = Get-NetworkDecision $observation
        if ($decision.ExitCode -ne 0) { return $decision }
        $changed = @($observation | Where-Object { $_.Reachable -and !$_.Mozilla -and $_.Fingerprint -and $_.Fingerprint -cne $record.inspectionRootFingerprint })
        if ($changed.Count) { return (New-PhaseResult 'fail' 'NET_ROOT_CHANGED') }
        if ($null -eq $record.inspectionRootFingerprint) { return (New-PhaseResult 'skip' 'NET_CLEAN') }
        $inspection = @($observation | Where-Object { !$_.Mozilla })
        if ($inspection.Count -eq 0 -or $inspection[0].Fingerprint -cne $record.inspectionRootFingerprint) { return (New-PhaseResult 'fail' 'NET_ROOT_CHANGED') }
        $pemBytes = [IO.File]::ReadAllBytes((Join-Path $state 'filter.pem'))
        # Compare saved bytes with the just-observed certificate before privileged input.
        if ([Convert]::ToBase64String($pemBytes) -cne [Convert]::ToBase64String($inspection[0].Pem)) { return (New-PhaseResult 'fail' 'NET_ROOT_CHANGED') }
        $installed = Install-PhaseRootScript
        if ($installed.ExitCode -ne 0) { return $installed }
        $native = Invoke-Wsl -User root -Arguments @('/usr/bin/env', '-i', '/usr/bin/bash', '-p', '/root/campaign-board-provision.sh', 'ca') -Stdin $pemBytes -TimeoutMs (Get-PhaseTimeout 300000)
        $result = Convert-PhaseResult $native 'root-ca' 'PROVISION_TIMEOUT'
        if ($result.Code -cin @('PROVISION_TIMEOUT', 'ROOT_BUSY')) { return (New-PhaseResult 'fail' 'ROOT_WAIT') }
        if ($result.ExitCode -ne 0) { return $result }
        if (!(($result.Status -ceq 'ok' -and $result.Code -ceq 'CA_IMPORTED') -or ($result.Status -ceq 'skip' -and $result.Code -ceq 'CA_PRESENT'))) { return (New-PhaseResult 'fail' 'PROTOCOL_ERROR') }
        return $result
    } catch { return (Get-PhaseReleaseFailure $_ 'ENTRY_STATE') }
}

function Invoke-PhaseNetProbe {
    param([string]$Name = '')
    $stage = $null; $resolved = $null; $account = $null
    # Cleanup has its own fixed reserve, even after the body budget is spent.
    $cleanupTimeout = 30000
    try {
        $release = Get-PhaseReleaseData @('install/wsl/net-probe.sh', 'install/endpoints.txt')
        $hostsList = @(Get-NetworkHosts $release.Files['install/endpoints.txt'].Bytes)
        $account = Resolve-PhaseName $Name
        if ($account.Result) { return $account.Result }
        $ownership = Confirm-PhaseOwner $account.Name
        if ($ownership.ExitCode -ne 0) { return $ownership }
        $resolved = Resolve-WslHome -User $account.Name -TimeoutMs (Get-PhaseTimeout 120000)
        if (!$resolved.Success) { return (New-PhaseResult 'fail' 'HOME_INVALID') }
        $linuxHome = $resolved.Home.TrimEnd('/')
        if (!$linuxHome) { return (New-PhaseResult 'fail' 'HOME_INVALID') }
        $mkdir = Invoke-Wsl -User $account.Name -Home $resolved.Home -Arguments @('/usr/bin/mktemp', '-d', "$linuxHome/.campaign-board-stage-XXXXXXXX") -TimeoutMs (Get-PhaseTimeout 120000)
        if ($mkdir.Code -ceq 'NATIVE_UNAVAILABLE') { throw 'NATIVE_UNAVAILABLE' }
        $pattern = '\A' + [regex]::Escape("$linuxHome/.campaign-board-stage-") + '[A-Za-z0-9]{8}\r?\n?\z'
        if ($mkdir.TimedOut -or $mkdir.Code -or $mkdir.StdoutTruncated -or $mkdir.ExitCode -ne 0 -or $mkdir.Stdout -cnotmatch $pattern) { return (New-PhaseResult 'fail' 'CLONE_STAGE_FAILED') }
        $stage = $mkdir.Stdout.TrimEnd([char[]]"`r`n")
        foreach ($file in @('net-probe.sh', 'endpoints.txt')) {
            $relative = if ($file -ceq 'net-probe.sh') { 'install/wsl/net-probe.sh' } else { 'install/endpoints.txt' }
            if (!(Copy-WslUserBytes -User $account.Name -LinuxHome $resolved.Home -Target "$stage/$file" -Bytes $release.Files[$relative].Bytes -TimeoutMs 120000)) { return (New-PhaseResult 'fail' 'CLONE_STAGE_FAILED') }
        }
        $native = Invoke-Wsl -User $account.Name -Home $resolved.Home -Arguments @('/usr/bin/bash', '--norc', "$stage/net-probe.sh") -TimeoutMs (Get-PhaseTimeout (30000 + 20000 * $hostsList.Count))
        if ($native.Code -ceq 'NATIVE_UNAVAILABLE') { throw 'NATIVE_UNAVAILABLE' }
        if ($native.TimedOut) { return (New-PhaseResult 'fail' 'STEP_TIMEOUT') }
        if ($native.Code -or $native.StdoutTruncated) { return (New-PhaseResult 'fail' 'PROTOCOL_ERROR') }
        $line = $native.Stdout -replace '\r?\n\z', ''
        if ($line -ceq '@@board step=net-probe status=ok code=NET_OK hosts=' -and $native.ExitCode -eq 0) { return (New-PhaseResult 'ok' 'NET_OK') }
        if ($line -cmatch '\A@@board step=net-probe status=need-user code=NET_BLOCKED hosts=([a-z0-9]+(?:[.-][a-z0-9]+)*(?:,[a-z0-9]+(?:[.-][a-z0-9]+)*)*)\z' -and $native.ExitCode -eq 10) {
            $blocked = $Matches[1]
            foreach ($hostName in $blocked.Split(',')) { if ($hostName -cnotin $hostsList) { return (New-PhaseResult 'fail' 'PROTOCOL_ERROR') } }
            $result = New-PhaseResult 'need-user' 'NET_BLOCKED'
            $result | Add-Member -NotePropertyName Hosts -NotePropertyValue $blocked
            return $result
        }
        if ($line -cmatch '\A@@board step=net-probe status=fail code=(RUN_AS_ROOT|HOME_INVALID|USAGE)\z' -and $native.ExitCode -eq 20) { return (New-PhaseResult 'fail' $Matches[1]) }
        return (New-PhaseResult 'fail' 'PROTOCOL_ERROR')
    } catch { return (Get-PhaseReleaseFailure $_ 'ENTRY_STATE') }
    finally {
        if ($stage -and $resolved -and $account) {
            try { $cleanup = Invoke-Wsl -User $account.Name -Home $resolved.Home -Arguments @('/usr/bin/rm', '-rf', '--', $stage) -TimeoutMs $cleanupTimeout } catch {}
        }
    }
}
