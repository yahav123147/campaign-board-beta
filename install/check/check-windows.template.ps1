# Run: powershell.exe -NoProfile -ExecutionPolicy Bypass -File <path to this file>
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
    # Generated from $Messages['mark.red'], $Messages['win.managed.locked'], $Messages['verdict.fail'].
# @@CHECK_LOCKED@@
    Write-Output '@@board step=check status=fail code=CHECK_LOCKED'
    exit 20
}
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$originalOutputEncoding = $null
try { $originalOutputEncoding = [Console]::OutputEncoding; [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch {}
# @@CHECK_DATA@@

$script:Facts = [hashtable]::Synchronized(@{})
$script:HasRed = $false
$script:HasYellow = $false
$script:Output = [Console]::OpenStandardOutput()
function Write-Line([string]$Line) {
    $bytes = [Text.Encoding]::UTF8.GetBytes($Line + "`n")
    $script:Output.Write($bytes, 0, $bytes.Length)
    $script:Output.Flush()
}
function Ascii([object]$Value) { return ([string]$Value -replace '[^\x20-\x7e]', '') }
function Fact([string]$Key) { return (Ascii $script:Facts[$Key]) }
function Emit([string]$Id, [string]$Color, [string]$Item, [hashtable]$Values = @{}) {
    $suffix = ''
    if ($Color -eq 'red' -and (Fact 'ci_runner') -eq '1' -and ($Rules['ciRunner.softens'].Split(' ') -ccontains $Item)) {
        $Color = 'yellow'; $suffix = $Messages['check.ci_suffix']
    }
    $line = $Messages[$Id]
    foreach ($key in $Values.Keys) { $line = $line.Replace('{' + $key + '}', (Ascii $Values[$key])) }
    switch ($Color) {
        'red' { $script:HasRed = $true; $mark = $Messages['mark.red'] }
        'yellow' { $script:HasYellow = $true; $mark = $Messages['mark.yellow'] }
        'green' { $mark = $Messages['mark.green'] }
    }
    Write-Line ($mark + ' ' + $line + $suffix)
}
function Version-Valid([string]$Value) { return $Value -match '^[0-9]+(\.[0-9]+)*$' }
function Version-Ge([string]$Actual, [string]$Minimum) {
    $a = $Actual.Split('.'); $b = $Minimum.Split('.')
    for ($i = 0; $i -lt [Math]::Max($a.Length, $b.Length); $i++) {
        $left = 0.0; $right = 0.0
        if ($i -lt $a.Length) { $left = [double]::Parse($a[$i], [Globalization.CultureInfo]::InvariantCulture) }
        if ($i -lt $b.Length) { $right = [double]::Parse($b[$i], [Globalization.CultureInfo]::InvariantCulture) }
        if ($left -gt $right) { return $true }; if ($left -lt $right) { return $false }
    }
    return $true
}
function Number([string]$Value) { return $Value -match '^[0-9]{1,16}$' }
function Verdict {
    Write-Line ''
    if ($script:HasRed) {
        Write-Line $Messages['verdict.fail']
        Write-Line '@@board step=check status=fail code=CHECK_RED'
        return 20
    }
    if ($script:HasYellow) {
        Write-Line $Messages['verdict.notes']
        Write-Line '@@board step=check status=ok code=CHECK_NOTES'
    } else {
        Write-Line $Messages['verdict.ok']
        Write-Line '@@board step=check status=ok code=CHECK_OK'
    }
    return 0
}
function Evaluate {
    Write-Line $Messages['check.title']
    Write-Line $Messages['check.nothing_installed']
    if ((Fact 'platform') -cne 'windows') {
        Emit 'check.wrong_platform_windows' 'red' 'platform'
        return (Verdict)
    }
    Emit 'check.platform_windows' 'green' 'platform'
    $build = Fact 'win_build'
    if ((Fact 'win_edition') -ceq 'server') { Emit 'win.version.server' 'red' 'windows-version' }
    elseif (!(Number $build)) { Emit 'win.version.unknown' 'yellow' 'windows-version' }
    elseif ([double]$build -lt [double]$Rules['windows.minBuild']) { Emit 'win.version.old' 'red' 'windows-version' }
    else { Emit 'win.version.ok' 'green' 'windows-version' }
    $arch = Fact 'arch'
    if (!$arch) { Emit 'win.arch.unknown' 'yellow' 'arch' }
    elseif ($Rules['windows.architectures'].Split(' ') -ccontains $arch) { Emit 'win.arch.ok' 'green' 'arch' }
    else { Emit 'win.arch.arm' 'red' 'arch' }
    $memory = Fact 'memory_bytes'
    if (Number $memory) {
        $gb = [double]$memory / 1073741824
        $values = @{ gb = [Math]::Floor($gb + 0.5); min = $Rules['memory.minGB']; recommended = $Rules['memory.recommendedGB'] }
        $tolerance = [double]::Parse($Rules['memory.toleranceGB'], [Globalization.CultureInfo]::InvariantCulture)
        if ($gb -lt ([double]$Rules['memory.minGB'] - $tolerance)) { Emit 'memory.fail' 'red' 'memory' $values }
        elseif ($gb -lt ([double]$Rules['memory.recommendedGB'] - $tolerance)) { Emit 'memory.warn' 'yellow' 'memory' $values }
        else { Emit 'memory.ok' 'green' 'memory' $values }
    } else { Emit 'memory.unknown' 'yellow' 'memory' }
    $disk = Fact 'disk_free_bytes'
    if (Number $disk) {
        $gb = [Math]::Floor([double]$disk / 1000000000)
        $values = @{ gb = $gb; min = $Rules['windows.minFreeDiskGB'] }
        if ($gb -lt [double]$Rules['windows.minFreeDiskGB']) { Emit 'disk.fail' 'red' 'disk' $values }
        else { Emit 'disk.ok' 'green' 'disk' $values }
    } else { Emit 'disk.unknown' 'yellow' 'disk' }
    switch -CaseSensitive (Fact 'admin') {
        '1' { Emit 'win.admin.ok' 'green' 'admin' }
        '0' { Emit 'win.admin.warn' 'yellow' 'admin' }
        default { Emit 'win.admin.unknown' 'yellow' 'admin' }
    }
    switch -CaseSensitive (Fact 'virt') {
        'on' { Emit 'win.virt.ok' 'green' 'virtualization' }
        'off' { Emit 'win.virt.off' 'red' 'virtualization' }
        default { Emit 'win.virt.unknown' 'yellow' 'virtualization' }
    }
    switch -CaseSensitive (Fact 'managed') {
        '1' { Emit 'win.managed.warn' 'yellow' 'managed' }
        '0' { Emit 'win.managed.ok' 'green' 'managed' }
        default { Emit 'win.managed.unknown' 'yellow' 'managed' }
    }
    switch -CaseSensitive (Fact 'sandbox_user') {
        'same' { Emit 'win.sandbox_user.ok' 'green' 'sandbox-user' }
        'different' { Emit 'win.sandbox_user.fail' 'red' 'sandbox-user' }
        default { Emit 'win.sandbox_user.unknown' 'yellow' 'sandbox-user' }
    }
    switch -CaseSensitive (Fact 'wsl_launch') {
        'ok' { Emit 'win.wsl.ok' 'green' 'wsl' }
        'blocked' { Emit 'win.wsl.blocked' 'red' 'wsl' }
        'policy' { Emit 'win.wsl.policy' 'red' 'wsl' }
        default { Emit 'win.wsl.unknown' 'yellow' 'wsl' }
    }
    $version = Fact 'claude_version'
    $values = @{ version = $version; min = $Rules['claude.minVersion'] }
    if ((Fact 'claude_found') -cne '1') { Emit 'claude.missing' 'yellow' 'claude' }
    elseif (!(Version-Valid $version)) { Emit 'claude.unknown' 'yellow' 'claude' }
    elseif (Version-Ge $version $Rules['claude.minVersion']) { Emit 'claude.ok' 'green' 'claude' $values }
    else { Emit 'claude.old' 'red' 'claude' $values }
    $tier = Fact 'subscription_type'
    if ($tier -cnotmatch '^[a-z0-9_-]{1,24}$') { $tier = '' }
    if ((Fact 'logged_in') -ceq '0') { Emit 'tier.not_logged_in' 'yellow' 'tier' }
    elseif ($tier -ceq $Rules['claude.requiredSubscriptionType']) { Emit 'tier.max' 'green' 'tier' }
    elseif ($tier) { Emit 'tier.other' 'red' 'tier' @{ tier = $tier } }
    else { Emit 'tier.unknown' 'yellow' 'tier' }
    $blocked = Fact 'net_blocked'; $filtered = Fact 'net_filtered'; $untrusted = Fact 'net_untrusted'
    $blockedHosts = @($blocked -split '\s+' | Where-Object { $_ })
    $offline = $Endpoints.Count -gt 0
    foreach ($site in $Endpoints) { if ($blockedHosts -cnotcontains $site) { $offline = $false } }
    if ($offline) { Emit 'net.offline' 'red' 'network' }
    else { foreach ($site in $blockedHosts) { Emit 'net.blocked' 'red' 'network' @{ host = $site } } }
    if (!$offline) {
        if ($untrusted -ceq '1') { Emit 'net.untrusted' 'red' 'network' }
        if ($filtered -ceq '1') { Emit 'net.filtered' 'yellow' 'network' }
    }
    if (!$blocked -and $filtered -cne '1' -and $untrusted -cne '1') {
        if ($script:Facts.ContainsKey('net_blocked')) { Emit 'net.ok' 'green' 'network' }
        else { Emit 'net.unknown' 'yellow' 'network' }
    }
    return (Verdict)
}

# Every native executable is launched here, with an absolute path. The system
# executables come from System32; the application uses its discovered full path.
function Stop-NativeTree($Process, [bool]$Cleanup, [int]$Timeout = 2000) {
    if ($env:OS -eq 'Windows_NT' -and !$Cleanup -and $Timeout -gt 0) {
        try { [void](Invoke-Native (Join-Path $env:SystemRoot 'System32\taskkill.exe') ('/T /F /PID ' + $Process.Id) $Timeout -Cleanup) } catch {}
    }
    try { if (!$Process.HasExited) { $Process.Kill() } } catch {}
}
function Initialize-NativeJob {
    if ('BoardNativeJob' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public sealed class BoardNativeJob : IDisposable {
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters { public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; }
    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits {
        public BasicLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    private IntPtr handle;
    public BoardNativeJob() {
        handle = CreateJobObject(IntPtr.Zero, null);
        if (handle == IntPtr.Zero) throw new Win32Exception();
        var limits = new ExtendedLimits();
        limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (!SetInformationJobObject(handle, 9, ref limits, (uint)Marshal.SizeOf(limits))) {
            int error = Marshal.GetLastWin32Error(); Dispose(); throw new Win32Exception(error);
        }
    }
    public void Assign(IntPtr process) {
        if (!AssignProcessToJobObject(handle, process)) throw new Win32Exception();
    }
    public void ClearKillOnClose() {
        var limits = new ExtendedLimits();
        if (!SetInformationJobObject(handle, 9, ref limits, (uint)Marshal.SizeOf(limits))) throw new Win32Exception();
    }
    public void Dispose() {
        if (handle != IntPtr.Zero) { CloseHandle(handle); handle = IntPtr.Zero; }
    }
}
'@ -ErrorAction Stop
}

function Native-Error($Exception) {
    while ($null -ne $Exception.InnerException) { $Exception = $Exception.InnerException }
    return ($Exception.GetType().FullName + ' HResult=' + [string]$Exception.HResult)
}
function Test-NativeStage([string]$Stage) {
    if ($env:CAMPAIGN_BOARD_CHECK_TEST -ceq '1' -and $env:CAMPAIGN_BOARD_CHECK_NATIVE_FAIL_STAGE -ceq $Stage) {
        throw (New-Object InvalidOperationException 'INJECTED_PRIVATE_MESSAGE')
    }
}
function New-NativeRead($Stream, [int]$Limit = 0) {
    $read = @{ Stream = $Stream; Buffer = (New-Object byte[] 4096); Chars = (New-Object char[] 4097)
        Decoder = (New-Object Text.UTF8Encoding $false).GetDecoder(); Text = (New-Object Text.StringBuilder)
        Pending = $null; Done = $false; Error = ''; Limit = $Limit }
    try { $read.Pending = $Stream.ReadAsync($read.Buffer, 0, $read.Buffer.Length) }
    catch { $read.Done = $true; $read.Error = Native-Error $_.Exception }
    return $read
}
function Update-NativeRead($Read) {
    if ($null -eq $Read -or $Read.Done -or !$Read.Pending.IsCompleted) { return }
    try {
        $count = $Read.Pending.GetAwaiter().GetResult()
        $length = $Read.Decoder.GetChars($Read.Buffer, 0, $count, $Read.Chars, 0, ($count -eq 0))
        if ($Read.Limit -gt 0) { $length = [Math]::Min($length, [Math]::Max(0, $Read.Limit - $Read.Text.Length)) }
        if ($length -gt 0) { [void]$Read.Text.Append($Read.Chars, 0, $length) }
        if ($count -eq 0) { $Read.Done = $true }
        else { $Read.Pending = $Read.Stream.ReadAsync($Read.Buffer, 0, $Read.Buffer.Length) }
    } catch { $Read.Done = $true; $Read.Error = Native-Error $_.Exception }
}
function Wait-NativeRead($Stdout, $Stderr, [int]$Timeout) {
    $drainClock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Update-NativeRead $Stdout; Update-NativeRead $Stderr
        if (($null -eq $Stdout -or $Stdout.Done) -and ($null -eq $Stderr -or $Stderr.Done)) { return }
        $left = $Timeout - [int]$drainClock.ElapsedMilliseconds
        if ($left -le 0) { return }
        [Threading.Thread]::Sleep([Math]::Min(10, $left))
    } while ($true)
}
function Invoke-Native([string]$File, [string]$Arguments, [int]$Timeout, [switch]$Cleanup) {
    $clock = $null
    $process = New-Object Diagnostics.Process
    $job = $null; $cleanExit = $false; $stdout = $null; $stderr = $null
    # These diagnostics are internal to this helper. The check never prints them.
    $result = @{ Started = $false; StartError = 0; Code = $null; Text = ''; Stderr = ''; ReadDone = $false
        Stage = 'start'; TimedOut = $false; Error = ''; JobUsed = $false }
    try {
        if (!(Get-Variable NativeJobUnavailable -Scope Script -ErrorAction SilentlyContinue)) { $script:NativeJobUnavailable = $false }
        if ($env:OS -eq 'Windows_NT' -and !$Cleanup -and !$script:NativeJobUnavailable) {
            # Compile/setup once, outside the per-call process budget.
            try { Initialize-NativeJob; $job = New-Object BoardNativeJob }
            catch { $script:NativeJobUnavailable = $true }
        }
        $info = New-Object Diagnostics.ProcessStartInfo
        $info.FileName = $File; $info.Arguments = $Arguments
        if ([IO.Path]::GetExtension($File) -match '^\.(cmd|bat)$') {
            $info.FileName = Join-Path $env:SystemRoot 'System32\cmd.exe'
            if (@('', '--version', 'auth status --json') -cnotcontains $Arguments) { throw 'Unsupported batch arguments' }
            $info.EnvironmentVariables['CB_TARGET'] = $File
            $info.Arguments = '/d /v:off /s /c ""%CB_TARGET%" ' + $Arguments + '"'
        }
        $info.UseShellExecute = $false; $info.CreateNoWindow = $true
        $info.RedirectStandardInput = $true
        $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true
        $info.StandardOutputEncoding = New-Object Text.UTF8Encoding $false
        $info.StandardErrorEncoding = New-Object Text.UTF8Encoding $false
        $process.StartInfo = $info
        Test-NativeStage 'start'
        $clock = [Diagnostics.Stopwatch]::StartNew()
        # Framework creates and flushes the stdin writer during Start, including its preamble.
        $savedInputEncoding = $null
        try {
            try {
                $savedInputEncoding = [Console]::InputEncoding
                [Console]::InputEncoding = New-Object Text.UTF8Encoding $false
            } catch {} # A process without a console may not support changing the encoding.
            [void]$process.Start()
        } finally {
            if ($null -ne $savedInputEncoding) {
                try { [Console]::InputEncoding = $savedInputEncoding } catch {}
            }
        }
        $result.Started = $true
        $result.Stage = 'assign'; Test-NativeStage 'assign'
        if ($null -ne $job) { $job.Assign($process.Handle); $result.JobUsed = $true }
        $stdout = New-NativeRead $process.StandardOutput.BaseStream
        $stderr = New-NativeRead $process.StandardError.BaseStream 4096
        $result.Stage = 'stdin'; Test-NativeStage 'stdin'
        # Close the raw stdin pipe immediately so the child observes EOF.
        $process.StandardInput.BaseStream.Close()
        $result.Stage = 'wait'; Test-NativeStage 'wait'
        # Reserve 200 ms for initial draining and 500 ms for shutdown/final drain.
        $waitLimit = [Math]::Max(0, $Timeout - 700)
        # taskkill receives only the shutdown slice and must be allowed to run.
        if ($Cleanup) { $waitLimit = $Timeout }
        do {
            Update-NativeRead $stdout; Update-NativeRead $stderr
            $remaining = [Math]::Max(0, $waitLimit - [int]$clock.ElapsedMilliseconds)
            if ($process.WaitForExit([Math]::Min(10, $remaining))) { $result.Code = $process.ExitCode; break }
            if ($remaining -le 0) { $result.TimedOut = $true; break }
        } while ($true)
        if (!$result.TimedOut) {
            $result.Stage = 'drain'; Test-NativeStage 'drain'
            # Each stream keeps received text even when a descendant holds EOF.
            $remaining = [Math]::Max(0, $Timeout - [int]$clock.ElapsedMilliseconds)
            $drain = [Math]::Min($remaining, [Math]::Min(3000, [Math]::Max(200, $remaining - 500)))
            Wait-NativeRead $stdout $stderr $drain
            if (!$stdout.Done -or !$stderr.Done) { $result.TimedOut = $true }
        }
        if (!$result.TimedOut -and !$stdout.Error -and !$stderr.Error) {
            $result.Stage = 'done'; Test-NativeStage 'done'
            $cleanExit = $result.Code -eq 0
        }
    } catch {
        $result.Error = Native-Error $_.Exception
        if (!$result.Started) {
            $errorObject = $_.Exception
            while ($null -ne $errorObject) {
                if ($errorObject -is [ComponentModel.Win32Exception]) { $result.StartError = $errorObject.NativeErrorCode; break }
                $errorObject = $errorObject.InnerException
            }
        }
    } finally {
        $needsStop = $result.Started -and ($result.TimedOut -or $result.Error -or ($null -ne $stdout -and $stdout.Error) -or ($null -ne $stderr -and $stderr.Error))
        if ($needsStop) {
            $remaining = [Math]::Max(0, $Timeout - [int]$clock.ElapsedMilliseconds)
            try { Stop-NativeTree $process $Cleanup ([Math]::Min(2000, [Math]::Max(0, $remaining - 500))) } catch {}
        }
        if ($null -ne $job) {
            try { if ($cleanExit) { $job.ClearKillOnClose() } } catch {}
            finally { try { $job.Dispose() } catch {} }
        }
        if ($needsStop) {
            # Once the Job is closed, allow EOF processing within the same budget.
            $remaining = [Math]::Max(0, $Timeout - [int]$clock.ElapsedMilliseconds)
            Wait-NativeRead $stdout $stderr ([Math]::Min(500, $remaining))
        }
        if ($null -ne $stdout) { $result.Text = $stdout.Text.ToString() }
        if ($null -ne $stderr) {
            $result.Stderr = $stderr.Text.ToString()
            while ([Text.Encoding]::UTF8.GetByteCount($result.Stderr) -gt 4096) { $result.Stderr = $result.Stderr.Substring(0, $result.Stderr.Length - 1) }
        }
        if ($null -ne $stdout -and $null -ne $stderr) {
            $result.ReadDone = $stdout.Done -and $stderr.Done -and !$stdout.Error -and !$stderr.Error
            if (!$result.Error -and ($stdout.Error -or $stderr.Error)) {
                $result.Stage = 'drain'
                if ($stdout.Error) { $result.Error = $stdout.Error } else { $result.Error = $stderr.Error }
            }
        }
        try { $process.Dispose() } catch {}
    }
    return $result
}

function Probe-Network {
    # TLS callbacks run on .NET threads without a PowerShell runspace. This small
    # in-memory helper records validation facts without scriptblock callbacks.
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Threading.Tasks;
public sealed class BoardTlsProbe : IDisposable {
    public string Host;
    public TcpClient Client;
    public SslStream Stream;
    public Task Connect;
    public Task Handshake;
    public bool Untrusted;
    public bool Validated;
    public bool Clean;
    public bool Blocked = true;
    private bool retried;
    private bool done;
    private long attemptStart;
    private Dictionary<string, bool> roots;
    private Dictionary<string, bool> keyIds;
    public static bool IsMozillaCertificate(X509Certificate2 cert, Dictionary<string, bool> roots, Dictionary<string, bool> keyIds) {
        using (SHA256 hash = SHA256.Create()) {
            string fingerprint = BitConverter.ToString(hash.ComputeHash(cert.RawData)).Replace("-", "").ToLowerInvariant();
            if (roots.ContainsKey(fingerprint)) return true;
        }
        foreach (X509Extension extension in cert.Extensions) {
            if (extension.Oid.Value != "2.5.29.14") continue;
            var ski = new X509SubjectKeyIdentifierExtension(extension, extension.Critical);
            if (keyIds.ContainsKey(ski.SubjectKeyIdentifier.ToLowerInvariant())) return true;
        }
        return false;
    }
    private bool Validate(object sender, X509Certificate cert, X509Chain chain, SslPolicyErrors errors) {
        Untrusted = errors != SslPolicyErrors.None;
        Validated = true;
        if (chain != null) {
            foreach (X509ChainElement element in chain.ChainElements) {
                if (IsMozillaCertificate(element.Certificate, roots, keyIds)) Clean = true;
            }
        }
        // Complete TLS even with certificate errors to distinguish untrusted
        // from unreachable. No application data or certificate data is sent.
        return true;
    }
    public void Dispose() {
        if (Stream != null) Stream.Dispose();
        if (Client != null) Client.Close();
    }
    private void StartAttempt(long now) {
        Dispose();
        Stream = null; Handshake = null; Connect = null;
        Validated = false; Untrusted = false; Clean = false;
        attemptStart = now;
        Client = new TcpClient();
        Connect = Client.ConnectAsync(Host, 443);
    }
    private void Retry(long now) {
        if (retried) { done = true; return; }
        retried = true;
        // Any failed handshake gets a fresh socket and stream with TLS 1.2.
        try { StartAttempt(now); } catch { done = true; }
    }
    private void Tick(long now) {
        if (done) return;
        if (Handshake == null) {
            if (Connect == null || Connect.IsFaulted || Connect.IsCanceled) { done = true; return; }
            if (!Connect.IsCompleted) { if (now - attemptStart >= 8000) done = true; return; }
            try {
                Stream = new SslStream(Client.GetStream(), false, Validate);
                Handshake = Stream.AuthenticateAsClientAsync(Host, null,
                    (SslProtocols)(retried ? 3072 : (3072 | 12288)), false);
            } catch { Retry(now); return; }
        }
        if (Handshake.Status == TaskStatus.RanToCompletion) { Blocked = false; done = true; }
        else if (Handshake.IsCompleted || now - attemptStart >= 10000) Retry(now);
    }
    public static BoardTlsProbe[] Run(string[] hosts, string[] fingerprints, string[] identifiers) {
        var probes = new List<BoardTlsProbe>();
        var roots = new Dictionary<string, bool>(StringComparer.Ordinal);
        foreach (string fingerprint in fingerprints) roots[fingerprint] = true;
        var keyIds = new Dictionary<string, bool>(StringComparer.Ordinal);
        foreach (string identifier in identifiers) keyIds[identifier] = true;
        var clock = Stopwatch.StartNew();
        try {
            foreach (string host in hosts) {
                var probe = new BoardTlsProbe();
                probe.Host = host; probe.roots = roots; probe.keyIds = keyIds; probes.Add(probe);
                try { probe.StartAttempt(clock.ElapsedMilliseconds); } catch { probe.done = true; }
            }
            while (clock.ElapsedMilliseconds < 20000) {
                bool pending = false;
                foreach (var probe in probes) {
                    probe.Tick(clock.ElapsedMilliseconds);
                    if (!probe.done) pending = true;
                }
                if (!pending) break;
                System.Threading.Thread.Sleep(20);
            }
            return probes.ToArray();
        } finally {
            foreach (var probe in probes) { try { probe.Dispose(); } catch {} }
        }
    }
}
'@ -ErrorAction Stop
    $results = [BoardTlsProbe]::Run([string[]]$Endpoints, [string[]]@($MozillaRoots.Keys), [string[]]@($MozillaKeyIds.Keys))
    Complete-Network $results
}
function Complete-Network($Results) {
    $blocked = @(); $untrusted = '0'; $filtered = '0'
    foreach ($result in $results) {
        if ($result.Blocked) { $blocked += $result.Host }
        if ($result.Untrusted) { $untrusted = '1' }
        if (@('github.com', 'registry.npmjs.org') -ccontains $result.Host -and !$result.Blocked -and $result.Validated -and !$result.Untrusted -and !$result.Clean) { $filtered = '1' }
    }
    $Facts['net_blocked'] = $blocked -join ' '
    $Facts['net_untrusted'] = $untrusted
    $Facts['net_filtered'] = $filtered
}

function Probe {
    if ($Facts['platform'] -ne 'windows') { return }
    try {
        $version = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction Stop
        $Facts['win_build'] = [string]$version.CurrentBuild
        if ($version.InstallationType -match 'Server') { $Facts['win_edition'] = 'server' } else { $Facts['win_edition'] = 'client' }
    } catch {}
    $processor = $null; $system = $null
    try {
        $processor = @(Get-CimInstance Win32_Processor -OperationTimeoutSec 2 -ErrorAction Stop)[0]
        switch ([int]$processor.Architecture) { 9 { $Facts['arch'] = 'x64' }; 12 { $Facts['arch'] = 'arm64' }; 0 { $Facts['arch'] = 'x86' } }
    } catch {}
    try { $system = Get-CimInstance Win32_ComputerSystem -OperationTimeoutSec 2 -ErrorAction Stop } catch {}
    try {
        $memory = (Get-CimInstance Win32_PhysicalMemory -OperationTimeoutSec 2 -ErrorAction Stop | Measure-Object -Property Capacity -Sum).Sum
        if ($memory -gt 0) { $Facts['memory_bytes'] = [string][long]$memory }
    } catch {}
    try { if (!$Facts.ContainsKey('memory_bytes') -and $null -ne $system.TotalPhysicalMemory) { $Facts['memory_bytes'] = [string]$system.TotalPhysicalMemory } } catch {}
    try { $drive = New-Object IO.DriveInfo $env:SystemDrive; $Facts['disk_free_bytes'] = [string]$drive.AvailableFreeSpace } catch {}
    try {
        $groups = Invoke-Native (Join-Path $env:SystemRoot 'System32\whoami.exe') '/groups /fo csv /nh' 2000
        if ($groups.Code -eq 0) { if ($groups.Text -match 'S-1-5-32-544') { $Facts['admin'] = '1' } else { $Facts['admin'] = '0' } }
    } catch {}
    try {
        if ($null -ne $system -and $system.HypervisorPresent -eq $true) { $Facts['virt'] = 'on' }
        elseif ($null -ne $processor -and $null -ne $processor.VirtualizationFirmwareEnabled) {
            if ($processor.VirtualizationFirmwareEnabled) { $Facts['virt'] = 'on' } else { $Facts['virt'] = 'off' }
        }
    } catch {}
    try { Probe-Managed $system } catch {}
    try {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
        foreach ($explorer in (Get-CimInstance Win32_Process -Filter "Name='explorer.exe'" -OperationTimeoutSec 2 -ErrorAction Stop)) {
            if ($explorer.SessionId -ne $session) { continue }
            $ownerSid = ''; $userName = ''
            try {
                $owner = Invoke-CimMethod -InputObject $explorer -MethodName GetOwnerSid -OperationTimeoutSec 2 -ErrorAction Stop
                if ($owner.ReturnValue -eq 0) { $ownerSid = [string]$owner.Sid }
            } catch {}
            try { $userName = [string]$system.UserName } catch {}
            $Facts['sandbox_user'] = Resolve-SandboxUser $identity.User.Value $ownerSid $identity.Name $userName
            break
        }
    } catch {}
    try { Probe-Wsl ([Environment]::Is64BitProcess) } catch {}
    $claude = $null
    try { $claude = (Get-Command claude -CommandType Application -ErrorAction Stop | Where-Object { $_.Source -match '\.(exe|cmd|bat)$' } | Sort-Object { [IO.Path]::GetExtension($_.Source) -ine '.exe' } | Select-Object -First 1).Source } catch {}
    try {
        if (!$claude) {
            $candidate = Join-Path $env:USERPROFILE '.local\bin\claude.exe'
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { $claude = $candidate }
        }
        if ($claude) { $Facts['claude_found'] = '1' } else { $Facts['claude_found'] = '0' }
    } catch {}
    if ($claude) {
        try {
            $version = Invoke-Native $claude '--version' 10000
            if ($version.Text -match '[0-9]+\.[0-9]+\.[0-9]+') { $Facts['claude_version'] = $Matches[0] }
        } catch {}
        try {
            $response = Invoke-Native $claude 'auth status --json' 10000
            $auth = $response.Text | ConvertFrom-Json -ErrorAction Stop
            $response = $null
            if ($null -ne $auth.PSObject.Properties['loggedIn']) {
                if ($auth.loggedIn -eq $true) { $Facts['logged_in'] = '1' }
                elseif ($auth.loggedIn -eq $false) { $Facts['logged_in'] = '0' }
            }
            $Facts['subscription_type'] = Get-Tier $auth
        } catch {} finally { $auth = $null; $response = $null }
    }
    try {
        if ([Environment]::GetEnvironmentVariable($Rules['ciRunner.variable']) -ceq '1' -and $env:RUNNER_ENVIRONMENT -ceq $Rules['ciRunner.requiresRunnerEnvironment']) { $Facts['ci_runner'] = '1' }
        else { $Facts['ci_runner'] = '0' }
    } catch {}
    if ($env:CAMPAIGN_BOARD_CHECK_TEST -ceq '1' -and $env:CAMPAIGN_BOARD_CHECK_MEMORY_BYTES) {
        $Facts['memory_bytes'] = $env:CAMPAIGN_BOARD_CHECK_MEMORY_BYTES
    }
}

function Resolve-SandboxUser([string]$Sid, [string]$OwnerSid, [string]$Name, [string]$UserName) {
    if ($OwnerSid -and $Sid) {
        if ($OwnerSid -eq $Sid) { return 'same' }; return 'different'
    }
    if ($UserName -and $Name) {
        if ($UserName -ieq $Name) { return 'same' }; return 'different'
    }
    return ''
}
function Probe-Managed($System) {
    if ($null -ne $System -and $System.PartOfDomain -eq $true) { $Facts['managed'] = '1'; return }
    $managed = $false
    if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Enrollments') {
        foreach ($entry in (Get-ChildItem 'HKLM:\SOFTWARE\Microsoft\Enrollments' -ErrorAction SilentlyContinue)) {
            try { if ($entry.GetValue('ProviderID') -eq 'MS DM Server') { $managed = $true; break } } catch {}
        }
    }
    if ($managed) { $Facts['managed'] = '1' } elseif ($null -ne $System) { $Facts['managed'] = '0' }
}
function Probe-Wsl([bool]$Is64Bit) {
    $file = Join-Path $env:SystemRoot 'System32\wsl.exe'
    if (!$Is64Bit) { $file = Join-Path $env:SystemRoot 'Sysnative\wsl.exe' }
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { return }
    $wsl = Invoke-Native $file '--version' 15000
    if (!$wsl.Started) {
        if ($wsl.StartError -eq 5) { $Facts['wsl_launch'] = 'blocked' }
        elseif ($wsl.StartError -eq 1260 -or $wsl.StartError -eq 4551) { $Facts['wsl_launch'] = 'policy' }
    } elseif ($null -ne $wsl.Code) { $Facts['wsl_launch'] = 'ok' }
}
function Get-Tier($Auth) {
    $tier = ''
    if ($null -ne $Auth.PSObject.Properties['subscriptionType']) { $tier = [string]$Auth.subscriptionType }
    if (!$tier -and $null -ne $Auth.PSObject.Properties['planTier']) {
        $tier = [string]$Auth.planTier
        if ($tier -clike 'max*') { $tier = 'max' }
    }
    return $tier
}
function Start-Probes {
    # Start network and local providers together. Both share a single deadline.
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $workers = @()
    $names = @('Native-Error', 'Test-NativeStage', 'New-NativeRead', 'Update-NativeRead', 'Wait-NativeRead', 'Initialize-NativeJob', 'Stop-NativeTree', 'Invoke-Native', 'Probe-Network', 'Complete-Network', 'Probe', 'Resolve-SandboxUser', 'Probe-Managed', 'Probe-Wsl', 'Get-Tier')
    $body = 'param($Facts, $Rules, $Endpoints, $MozillaRoots, $MozillaKeyIds)' + "`nSet-StrictMode -Version 2`n" + '$ErrorActionPreference = ''Stop''; $ProgressPreference = ''SilentlyContinue''' + "`n"
    foreach ($name in $names) {
        $body += 'function ' + $name + ' {' + (Get-Item "Function:\$name").Definition + "`n}`n"
    }
    $commands = @('Probe')
    if ($env:OS -eq 'Windows_NT' -and $env:CAMPAIGN_BOARD_CHECK_NO_NETWORK -ne '1') { $commands = @('Probe-Network', 'Probe') }
    foreach ($command in $commands) {
        $worker = [PowerShell]::Create()
        [void]$worker.AddScript($body + 'try { ' + $command + ' } catch {}').AddArgument($script:Facts).AddArgument($Rules).AddArgument($Endpoints).AddArgument($MozillaRoots).AddArgument($MozillaKeyIds)
        try { $workers += @{ Worker = $worker; Pending = $worker.BeginInvoke() } } catch { $worker.Dispose() }
    }
    foreach ($entry in $workers) {
        try {
            $remaining = [Math]::Max(0, 54000 - [int]$clock.ElapsedMilliseconds)
            if ($entry.Pending.AsyncWaitHandle.WaitOne($remaining)) {
                try { [void]$entry.Worker.EndInvoke($entry.Pending) } catch {}
                $entry.Worker.Dispose()
            } else {
                # A provider can ignore cancellation. Never wait for it to stop.
                [void]$entry.Worker.BeginStop($null, $null)
            }
        } catch {}
    }
    $snapshot = @{}
    [Threading.Monitor]::Enter($script:Facts.SyncRoot)
    try { foreach ($key in $script:Facts.Keys) { $snapshot[$key] = $script:Facts[$key] } }
    finally { [Threading.Monitor]::Exit($script:Facts.SyncRoot) }
    $script:Facts = $snapshot
}

try {
if ($args.Count -gt 0 -and $args[0] -ceq '--facts') {
    try {
        if ($args.Count -eq 2) {
            foreach ($line in [IO.File]::ReadAllLines($args[1], [Text.Encoding]::UTF8)) {
                $index = $line.IndexOf('=')
                if ($index -gt 0) { $script:Facts[$line.Substring(0, $index)] = Ascii $line.Substring($index + 1) }
            }
        }
    } catch {}
} else {
    if ($env:OS -eq 'Windows_NT') { $script:Facts['platform'] = 'windows' }
    else { $script:Facts['platform'] = 'other' }
    try { Start-Probes } catch {}
}
$code = Evaluate
} finally {
    if ($null -ne $originalOutputEncoding) { try { [Console]::OutputEncoding = $originalOutputEncoding } catch {} }
}
exit $code
