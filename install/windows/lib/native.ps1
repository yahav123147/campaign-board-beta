# CodeDOM on Windows PowerShell 5.1 cannot reliably compile under a Unicode TEMP.
# This helper is in native.ps1 so board/phases/evidence share the same code.
function Assert-AddTypeDirectory {
    param([string]$Path)
    if (![IO.Path]::IsPathRooted($Path)) { throw 'ADDTYPE_TEMP' }
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    while ($null -ne $item) {
        if ($item -isnot [IO.DirectoryInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'ADDTYPE_TEMP' }
        $item = $item.Parent
    }
}

function Assert-AddTypePrivateDirectory {
    param([string]$Path, [switch]$Empty)
    $root = [Environment]::GetFolderPath('CommonApplicationData')
    $full = [IO.Path]::GetFullPath($Path).TrimEnd([IO.Path]::DirectorySeparatorChar)
    if ($Path -cnotmatch '\A[\x00-\x7f]+\z' -or $full -cnotmatch '\A[\x00-\x7f]+\z' -or
        [IO.Path]::GetFileName($full) -cnotmatch '\ACampaignBoard-tmp-[0-9a-f]{32}\z' -or
        ![string]::Equals([IO.Path]::GetDirectoryName($full), [IO.Path]::GetFullPath($root).TrimEnd([IO.Path]::DirectorySeparatorChar), [StringComparison]::OrdinalIgnoreCase)) { throw 'ADDTYPE_TEMP' }
    Assert-AddTypeDirectory $Path
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try { $sid = $identity.User } finally { $identity.Dispose() }
    # Inspect only Owner and Access, never the SACL. Verification never repairs
    # permissions or takes ownership of a directory that may have been replaced.
    $sections = [Security.AccessControl.AccessControlSections]::Owner -bor [Security.AccessControl.AccessControlSections]::Access
    $acl = New-Object Security.AccessControl.DirectorySecurity $Path, $sections
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if (!$acl.GetOwner([Security.Principal.SecurityIdentifier]).Equals($sid) -or
        !$acl.AreAccessRulesProtected -or $rules.Count -ne 1) { throw 'ADDTYPE_TEMP' }
    $rule = $rules[0]
    if (!$rule.IdentityReference.Equals($sid) -or $rule.IsInherited -or
        $rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or
        $rule.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or
        $rule.InheritanceFlags -ne ([Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit) -or
        $rule.PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None) { throw 'ADDTYPE_TEMP' }
    if ($Empty -and @(Get-ChildItem -LiteralPath $Path -Force -ErrorAction Stop).Count -ne 0) { throw 'ADDTYPE_TEMP' }
    Assert-AddTypeDirectory $Path
}

function New-AddTypeTempDirectory {
    # A random direct child avoids shared writable intermediate directories.
    $root = [Environment]::GetFolderPath('CommonApplicationData')
    if ($root -cnotmatch '\A[\x00-\x7f]+\z') { throw 'ADDTYPE_TEMP' }
    Assert-AddTypeDirectory $root
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try { $sid = $identity.User } finally { $identity.Dispose() }
    $path = Join-Path $root ('CampaignBoard-tmp-' + [Guid]::NewGuid().ToString('N'))
    $security = New-Object Security.AccessControl.DirectorySecurity
    $security.SetOwner($sid)
    $security.SetAccessRuleProtection($true, $false)
    $security.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule $sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
    if (Test-Path -LiteralPath $path -ErrorAction Stop) { throw 'ADDTYPE_TEMP' }
    # Apply the security descriptor in the creation syscall: there must never
    # be a window with inherited Users access. Core only uses this in ACL tests;
    # Invoke-BoardAddType bypasses temporary folders entirely on PowerShell 7.
    if ($PSVersionTable.PSEdition -eq 'Core') {
        [void][IO.FileSystemAclExtensions]::Create((New-Object IO.DirectoryInfo $path), $security)
    } else { [void][IO.Directory]::CreateDirectory($path, $security) }
    Assert-AddTypePrivateDirectory $path -Empty
    return $path
}

function Get-AddTypeTempDirectory {
    # The elevated worker and evidence probes can load native.ps1 alone.
    if (!(Get-Command Get-EntryRoot -ErrorAction SilentlyContinue)) { . (Join-Path $PSScriptRoot 'entry.ps1') }
    if (!(Get-Command Write-NetworkPrivateBytes -ErrorAction SilentlyContinue)) { . (Join-Path $PSScriptRoot 'network.ps1') }
    $state = Get-EntryRoot
    [void][IO.Directory]::CreateDirectory($state)
    Assert-AddTypeDirectory $state
    $recordPath = Join-Path $state 'addtype-temp.json'
    # Serialize foreground/elevated acquisition, including the first creation.
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $lock = $null
    while ($null -eq $lock) {
        try { $lock = [IO.File]::Open((Join-Path $state 'addtype-temp.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
        catch [IO.IOException] {
            if ($clock.ElapsedMilliseconds -ge 10000) { throw }
            Start-Sleep -Milliseconds 50
        }
    }
    try {
        if (Test-Path -LiteralPath $recordPath -ErrorAction Stop) {
            # Apply the existing private-file rules before reading the record.
            Set-NetworkPrivateFile $recordPath
            try {
                $record = Read-EntryJson $recordPath
                if ($record.version -eq 1 -and $record.path -is [string]) {
                    Assert-AddTypePrivateDirectory $record.path
                    return $record.path
                }
            } catch {
                # Missing, malformed or unsafe recorded folders are abandoned.
                # Never repair or delete them, even when their ACL has changed.
            }
        }
        $path = New-AddTypeTempDirectory
        $json = @{ version = 1; path = $path } | ConvertTo-Json -Depth 20 -Compress
        Write-NetworkPrivateBytes -Path $recordPath -Bytes ([Text.Encoding]::UTF8.GetBytes($json))
        return $path
    } finally { $lock.Dispose() }
}

function Invoke-BoardAddType {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$TypeDefinition)
    if ($PSVersionTable.PSEdition -eq 'Core' -or
        ($env:TEMP -cnotmatch '[^\x00-\x7f]' -and $env:TMP -cnotmatch '[^\x00-\x7f]' -and
         [IO.Path]::GetTempPath() -cnotmatch '[^\x00-\x7f]')) {
        Add-Type -TypeDefinition $TypeDefinition -ErrorAction Stop
        return
    }
    $previousTemp = $env:TEMP; $previousTmp = $env:TMP
    try {
        try {
            $private = Get-AddTypeTempDirectory
            $env:TEMP = $private; $env:TMP = $private
            Assert-AddTypePrivateDirectory $private
            $effective = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd([IO.Path]::DirectorySeparatorChar)
            $expected = [IO.Path]::GetFullPath($private).TrimEnd([IO.Path]::DirectorySeparatorChar)
            if (![string]::Equals($effective, $expected, [StringComparison]::OrdinalIgnoreCase)) { throw 'ADDTYPE_TEMP' }
        } catch { throw 'ADDTYPE_TEMP' }
        Add-Type -TypeDefinition $TypeDefinition -ErrorAction Stop
    } finally {
        $env:TEMP = $previousTemp; $env:TMP = $previousTmp
        # Keep the private parent and all remaining contents. CodeDom's elevated
        # TempFileCollection finalizer can revisit its subdirectory much later.
    }
}

# Dot-source only. Initialization is lazy so detached workers can load this file.
# Child output is capped at 64 KiB per stream; excess bytes are drained.
# Invalid arguments and ADDTYPE_TEMP throw before launch. Other runtime failures
# return ExitCode -1;
# timeouts return TimedOut true and a null ExitCode after process tree cleanup.
# Windows requires the native helper and a Job before any child can start.
# Code identifies unavailable native support or unconfirmed tree termination.

function ConvertTo-WindowsArgument {
    param([AllowEmptyString()][string]$Argument)
    # WSL keeps quotes on option tokens. Match Test-NativeArguments exactly.
    if ($Argument -cmatch '\A[A-Za-z0-9._:/=@+,-]+\z') { return $Argument }
    # CommandLineToArgvW/CRT rules: double slashes before quotes and at the end.
    $quoted = [regex]::Replace($Argument, '(\\*)"', '$1$1\"')
    $quoted = [regex]::Replace($quoted, '(\\+)$', '$1$1')
    return ('"' + $quoted + '"')
}

function Test-NativeArguments {
    param([string[]]$Arguments)
    foreach ($argument in $Arguments) {
        if ($null -eq $argument -or $argument -cnotmatch '\A[A-Za-z0-9._:/=@+,-]+\z') {
            throw 'NATIVE_ARGUMENT_INVALID'
        }
    }
}

function Test-WslUser {
    param([string]$User)
    if ($User -cnotmatch '\A[a-z_][a-z0-9_-]{0,31}\z') { throw 'WSL_USER_INVALID' }
}

function Test-WslHome {
    param([string]$LinuxHome)
    return ($LinuxHome -cmatch '\A/[A-Za-z0-9._/-]+\z' -and $LinuxHome -cnotmatch '(^|/)\.\.(/|$)')
}

function Initialize-NativeAnswers {
    $nativeType = 'BoardInstallAnswersV1' -as [type]
    if ($null -ne $nativeType) {
        if ($null -eq $nativeType.GetMethod('DeleteIfMatches')) { throw 'NATIVE_UNAVAILABLE' }
        return
    }
    Invoke-BoardAddType -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;
public static class BoardInstallAnswersV1 {
    [StructLayout(LayoutKind.Sequential)]
    private struct FileInformation {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct FileDispositionInformation { public byte DeleteFile; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, uint share,
        IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInformation info);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint GetFileType(SafeFileHandle handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle handle, int kind,
        ref FileDispositionInformation info, uint size);
    public static bool DeleteIfMatches(string path, string expectedHash, Action afterHash) {
        try {
            // One OpenExisting (FileMode.Open) with GENERIC_READ | DELETE and
            // FileShare.Read only. Open the reparse point itself, never its target.
            // BACKUP_SEMANTICS lets us inspect and reject directories by handle.
            using (SafeFileHandle handle = CreateFileW(path, 0x80000000u | 0x00010000u,
                (uint)FileShare.Read, IntPtr.Zero, 3, 0x00200000u | 0x02000000u, IntPtr.Zero)) {
                if (handle.IsInvalid) return false; // Includes sharing violations.
                FileInformation info;
                if (GetFileType(handle) != 1 || !GetFileInformationByHandle(handle, out info) ||
                    (info.Attributes & (uint)(FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Device)) != 0)
                    return false;
                using (var stream = new FileStream(handle, FileAccess.Read)) {
                    // Null is used only for the buyer-approved answers-ready --replace.
                    if (expectedHash != null) {
                        string actual;
                        using (var sha = SHA256.Create()) {
                            actual = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "");
                        }
                        if (!String.Equals(actual, expectedHash, StringComparison.Ordinal)) return false;
                        if (Environment.GetEnvironmentVariable("CAMPAIGN_BOARD_TEST") == "1" && afterHash != null)
                            afterHash();
                    }
                    var disposition = new FileDispositionInformation();
                    disposition.DeleteFile = 1;
                    // FileDispositionInfo = 4. Mark this handle, never reopen/delete a path.
                    return SetFileInformationByHandle(handle, 4, ref disposition, (uint)Marshal.SizeOf(disposition));
                }
            }
        } catch { return false; } // Keep answers on open, validation, hash or hook failure.
    }
}
'@
}

function Initialize-NativeJob {
    $nativeType = 'BoardInstallNativeV2' -as [type]
    if ($null -ne $nativeType) {
        if ($null -eq $nativeType.GetMethod('Launch')) { throw 'NATIVE_UNAVAILABLE' }
        return
    }
    Invoke-BoardAddType -TypeDefinition @'
using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public sealed class BoardInstallNativeV2 : IDisposable {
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
    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes {
        public int Length;
        public IntPtr Descriptor;
        public int Inherit;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo {
        public int Size;
        public string Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public ushort ShowWindow, ReservedSize;
        public IntPtr ReservedBytes, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfoEx {
        public StartupInfo Startup;
        public IntPtr AttributeList;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CreatePipe(out IntPtr read, out IntPtr write, ref SecurityAttributes attributes, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    private static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string directory,
        ref StartupInfoEx startup, out ProcessInformation process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, uint count, uint flags, ref UIntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, UIntPtr attribute,
        IntPtr value, UIntPtr size, IntPtr previous, IntPtr returnedSize);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    private const uint CREATE_SUSPENDED = 0x4, CREATE_NO_WINDOW = 0x08000000, CREATE_UNICODE_ENVIRONMENT = 0x400;
    private const uint EXTENDED_STARTUPINFO_PRESENT = 0x80000, PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x20002;
    private IntPtr handle;
    // Serialize inheritable pipe creation and launch within this helper.
    private static readonly object launchLock = new object();
    public BoardInstallNativeV2() {
        handle = CreateJobObject(IntPtr.Zero, null);
        if (handle == IntPtr.Zero) throw new Win32Exception();
        var limits = new ExtendedLimits();
        limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (!SetInformationJobObject(handle, 9, ref limits, (uint)Marshal.SizeOf(limits))) {
            int error = Marshal.GetLastWin32Error(); Dispose(); throw new Win32Exception(error);
        }
    }
    private void Assign(IntPtr process) {
        if (!AssignProcessToJobObject(handle, process)) throw new Win32Exception();
    }
    public void ClearKillOnClose() {
        var limits = new ExtendedLimits();
        if (!SetInformationJobObject(handle, 9, ref limits, (uint)Marshal.SizeOf(limits))) throw new Win32Exception();
    }
    private static void Close(ref IntPtr value) {
        if (value != IntPtr.Zero) { CloseHandle(value); value = IntPtr.Zero; }
    }
    private static FileStream OwnStream(ref IntPtr handle, FileAccess access) {
        var safe = new SafeFileHandle(handle, true);
        handle = IntPtr.Zero;
        // CreatePipe handles are synchronous. FileStream's async methods use
        // the thread pool; never claim these are overlapped handles on 4.x.
        try { return new FileStream(safe, access, 1, false); }
        catch { safe.Dispose(); throw; }
    }
    public NativeProcess Launch(string file, string commandLine, string directory, IDictionary environment, int assignDelay) {
        lock (launchLock) {
            IntPtr inputRead = IntPtr.Zero, inputWrite = IntPtr.Zero;
            IntPtr outputRead = IntPtr.Zero, outputWrite = IntPtr.Zero;
            IntPtr errorRead = IntPtr.Zero, errorWrite = IntPtr.Zero, block = IntPtr.Zero;
            IntPtr attributeList = IntPtr.Zero, inheritedHandles = IntPtr.Zero;
            bool attributesInitialized = false;
            var processInfo = new ProcessInformation();
            NativeProcess child = null;
            bool resumed = false;
            try {
                var attributes = new SecurityAttributes();
                attributes.Length = Marshal.SizeOf(attributes); attributes.Inherit = 1;
                if (!CreatePipe(out inputRead, out inputWrite, ref attributes, 0) ||
                    !CreatePipe(out outputRead, out outputWrite, ref attributes, 0) ||
                    !CreatePipe(out errorRead, out errorWrite, ref attributes, 0)) throw new Win32Exception();
                if (!SetHandleInformation(inputWrite, 1, 0) || !SetHandleInformation(outputRead, 1, 0) ||
                    !SetHandleInformation(errorRead, 1, 0)) throw new Win32Exception();
                var values = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables()) values[(string)entry.Key] = (string)entry.Value;
                foreach (DictionaryEntry entry in environment) {
                    string key = Convert.ToString(entry.Key), value = Convert.ToString(entry.Value);
                    if (key.Length == 0 || key.IndexOf('=') >= 0 || key.IndexOf('\0') >= 0 || value.IndexOf('\0') >= 0)
                        throw new ArgumentException("NATIVE_ENVIRONMENT_INVALID");
                    values[key] = value;
                }
                var text = new StringBuilder();
                foreach (var pair in values) text.Append(pair.Key).Append('=').Append(pair.Value).Append('\0');
                text.Append('\0');
                block = Marshal.StringToHGlobalUni(text.ToString());
                var startup = new StartupInfoEx();
                startup.Startup.Size = Marshal.SizeOf(startup);
                startup.Startup.Flags = 0x100; // STARTF_USESTDHANDLES
                startup.Startup.Input = inputRead; startup.Startup.Output = outputWrite; startup.Startup.Error = errorWrite;
                // Only these three child pipe ends may cross the process boundary.
                // The size query fails by design, returning the required allocation.
                UIntPtr attributeBytes = UIntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attributeBytes);
                if (attributeBytes == UIntPtr.Zero) throw new Win32Exception();
                attributeList = Marshal.AllocHGlobal(new IntPtr(checked((long)attributeBytes.ToUInt64())));
                if (!InitializeProcThreadAttributeList(attributeList, 1, 0, ref attributeBytes)) throw new Win32Exception();
                attributesInitialized = true;
                inheritedHandles = Marshal.AllocHGlobal(3 * IntPtr.Size);
                Marshal.Copy(new IntPtr[] { inputRead, outputWrite, errorWrite }, 0, inheritedHandles, 3);
                if (!UpdateProcThreadAttribute(attributeList, 0, new UIntPtr(PROC_THREAD_ATTRIBUTE_HANDLE_LIST),
                    inheritedHandles, new UIntPtr((uint)(3 * IntPtr.Size)), IntPtr.Zero, IntPtr.Zero)) throw new Win32Exception();
                startup.AttributeList = attributeList;
                if (!CreateProcessW(file, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, true,
                    CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT, block,
                    String.IsNullOrEmpty(directory) ? null : directory, ref startup, out processInfo)) throw new Win32Exception();
                Close(ref inputRead); Close(ref outputWrite); Close(ref errorWrite);
                if (assignDelay > 0) System.Threading.Thread.Sleep(assignDelay);
                Assign(processInfo.Process);
                child = new NativeProcess(processInfo.Process, (int)processInfo.ProcessId);
                child.Input = OwnStream(ref inputWrite, FileAccess.Write);
                child.Output = OwnStream(ref outputRead, FileAccess.Read);
                child.Error = OwnStream(ref errorRead, FileAccess.Read);
                if (ResumeThread(processInfo.Thread) == UInt32.MaxValue) throw new Win32Exception();
                resumed = true;
                return child;
            } finally {
                if (!resumed && processInfo.Process != IntPtr.Zero) {
                    TerminateProcess(processInfo.Process, 1);
                    WaitForSingleObject(processInfo.Process, 500);
                    if (child != null) child.Dispose();
                    else Close(ref processInfo.Process);
                }
                Close(ref processInfo.Thread);
                Close(ref inputRead); Close(ref inputWrite); Close(ref outputRead);
                Close(ref outputWrite); Close(ref errorRead); Close(ref errorWrite);
                if (attributesInitialized) DeleteProcThreadAttributeList(attributeList);
                if (attributeList != IntPtr.Zero) Marshal.FreeHGlobal(attributeList);
                if (inheritedHandles != IntPtr.Zero) Marshal.FreeHGlobal(inheritedHandles);
                if (block != IntPtr.Zero) Marshal.FreeHGlobal(block);
            }
        }
    }
    public sealed class NativeProcess : IDisposable {
        private IntPtr process;
        public int Id { get; private set; }
        public FileStream Input, Output, Error;
        internal NativeProcess(IntPtr handle, int id) { process = handle; Id = id; }
        public bool HasExited { get { return WaitForExit(0); } }
        public bool WaitForExit(int milliseconds) {
            uint status = WaitForSingleObject(process, (uint)milliseconds);
            if (status == UInt32.MaxValue) throw new Win32Exception();
            return status == 0;
        }
        public int ExitCode {
            get { uint code; if (!GetExitCodeProcess(process, out code)) throw new Win32Exception(); return unchecked((int)code); }
        }
        public void Dispose() {
            // Each cleanup is independent, including partially constructed launches.
            try { if (Input != null) Input.Dispose(); } catch {}
            try { if (Output != null) Output.Dispose(); } catch {}
            try { if (Error != null) Error.Dispose(); } catch {}
            Close(ref process);
        }
    }
    public void Dispose() { Close(ref handle); }
}
'@ -ErrorAction Stop
    $nativeType = 'BoardInstallNativeV2' -as [type]
    if ($null -eq $nativeType -or $null -eq $nativeType.GetMethod('Launch')) { throw 'NATIVE_UNAVAILABLE' }
}

function New-NativeRead {
    param($Stream, [int]$Limit = 65536)
    $read = @{ Stream = $Stream; Buffer = (New-Object byte[] 65536); Chars = (New-Object char[] 65537)
        Decoder = (New-Object Text.UTF8Encoding $false).GetDecoder(); Text = (New-Object Text.StringBuilder)
        Pending = $null; Done = $false; Failed = $false; Truncated = $false; Remaining = $Limit }
    try { $read.Pending = $Stream.ReadAsync($read.Buffer, 0, $read.Buffer.Length) }
    catch { $read.Done = $true; $read.Failed = $true }
    return $read
}

function Update-NativeRead {
    param($Read)
    if ($null -eq $Read -or $Read.Done -or !$Read.Pending.IsCompleted) { return }
    # Yield periodically even for a producer that never stops writing.
    $drainClock = [Diagnostics.Stopwatch]::StartNew()
    while (!$Read.Done -and $Read.Pending.IsCompleted -and $drainClock.ElapsedMilliseconds -lt 10) {
      try {
        $count = $Read.Pending.GetAwaiter().GetResult()
        $keep = [Math]::Min($count, $Read.Remaining)
        if ($count -gt $keep) { $Read.Truncated = $true }
        # Flush at EOF even at the cap so a buffered partial character cannot disappear.
        $flush = $count -eq 0
        $length = $Read.Decoder.GetChars($Read.Buffer, 0, $keep, $Read.Chars, 0, $flush)
        if ($flush -and $Read.Remaining -eq 0 -and $length -gt 0) { $Read.Truncated = $true }
        $Read.Remaining -= $keep
        if ($length -gt 0) { [void]$Read.Text.Append($Read.Chars, 0, $length) }
        if ($count -eq 0) { $Read.Done = $true }
        else { $Read.Pending = $Read.Stream.ReadAsync($Read.Buffer, 0, $Read.Buffer.Length) }
      } catch { $Read.Done = $true; $Read.Failed = $true }
    }
}

function Wait-NativeRead {
    param($Stdout, $Stderr, [int]$Timeout)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Update-NativeRead $Stdout
        Update-NativeRead $Stderr
        if (($null -eq $Stdout -or $Stdout.Done) -and ($null -eq $Stderr -or $Stderr.Done)) { return }
        $left = $Timeout - [int]$clock.ElapsedMilliseconds
        if ($left -le 0) { return }
        [Threading.Thread]::Sleep([Math]::Min(10, $left))
    } while ($true)
}

function Get-NativeText {
    param($Read, [int]$Limit = 65536)
    $text = $Read.Text.ToString()
    $utf8 = New-Object Text.UTF8Encoding $false
    $bytes = $utf8.GetBytes($text)
    if ($bytes.Length -le $Limit) { return $text }
    $Read.Truncated = $true
    # Invalid source bytes can expand into UTF-8 replacement characters. Keep
    # the returned byte count bounded too, without cutting a Unicode character.
    $chars = New-Object char[] $Limit
    $count = $utf8.GetDecoder().GetChars($bytes, 0, $Limit, $chars, 0, $false)
    return (-join $chars[0..($count - 1)])
}

function Stop-NativeTree {
    param($Process, [switch]$ProcessGroup)
    # Only used by the managed process path off Windows.
    $ok = $true
    # Walk descendants while the leader is still alive, including descendants
    # that moved to another group. Then reap any surviving original group.
    try { if (!$Process.HasExited) { $Process.Kill($true) } }
    catch {
        try { if (!$Process.HasExited) { $ok = $false } } catch { $ok = $false }
    }
    if ($ProcessGroup) {
        # Linux setsid preserves our child's PID as both PGID and session ID.
        # Check surviving members before signalling, even if the leader exited.
        # macOS has no setsid utility and ps sess is not a numeric session ID;
        # its managed fallback honestly reports unclosed descendant pipes.
        try {
            $snapshot = Invoke-Native -File '/bin/ps' -Arguments @('-axo', 'pgid=,sess=') -TimeoutMs 2000 -Cleanup
            if ($snapshot.TimedOut -or $snapshot.ExitCode -ne 0) { throw 'NATIVE_GROUP_UNVERIFIED' }
            $members = 0
            foreach ($line in ($snapshot.Stdout -split '\r?\n')) {
                if (!$line.Trim()) { continue }
                if ($line -notmatch '\A\s*([0-9]+)\s+([0-9]+)\s*\z') { throw 'NATIVE_GROUP_UNVERIFIED' }
                if ([long]$Matches[1] -eq $Process.Id) {
                    if ([long]$Matches[2] -ne $Process.Id) { throw 'NATIVE_GROUP_UNVERIFIED' }
                    $members++
                }
            }
            if ($members -gt 0) {
                $killed = Invoke-Native -File '/bin/kill' -Arguments @('-KILL', '--', ('-' + $Process.Id)) -TimeoutMs 2000 -Cleanup
                # Exit 1 can mean the verified group exited before the signal.
                # The caller also checks parent exit and EOF on both pipes.
                $ok = $ok -and !$killed.TimedOut -and $killed.ExitCode -in @(0, 1)
            }
        } catch { $ok = $false }
    }
    return $ok
}

function Invoke-Native {
    param(
        [Parameter(Mandatory = $true)][string]$File,
        [string[]]$Arguments = @(),
        [byte[]]$Stdin = @(),
        [ValidateRange(1, 2147483647)][int]$TimeoutMs = 120000,
        [string]$WorkingDirectory,
        [hashtable]$Environment = @{},
        [switch]$Cleanup
    )
    Test-NativeArguments $Arguments
    if (![IO.Path]::IsPathRooted($File) -or $File -match '\A[A-Za-z]:(?![\\/])' -or [IO.Path]::GetExtension($File) -match '\A\.(cmd|bat)\z') {
        throw 'NATIVE_FILE_INVALID'
    }
    $process = $null; $job = $null; $started = $false; $completed = $false
    $stdout = $null; $stderr = $null; $inputStream = $null
    $outputStream = $null; $errorStream = $null; $inputClosed = $false
    $managed = $false; $processGroup = $false
    $result = [pscustomobject]@{ ExitCode = $null; Stdout = ''; Stderr = ''; StdoutTruncated = $false; StderrTruncated = $false; TimedOut = $false; Code = $null }
    try {
        if ($env:OS -ne 'Windows_NT') {
            # A wrapper starting successfully does not mean File can execute.
            # test -x respects effective access (including ACLs) and emits no
            # output. Refuse before setsid can turn launch failure into exit 127.
            if (![IO.File]::Exists($File)) { throw 'NATIVE_FILE_UNAVAILABLE' }
            $exitCodeVariable = Get-Variable LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue
            $savedExitCode = if ($null -ne $exitCodeVariable) { $exitCodeVariable.Value } else { $null }
            try {
                & /bin/test -x $File
                if ($LASTEXITCODE -ne 0) { throw 'NATIVE_FILE_UNAVAILABLE' }
            } finally {
                if ($null -ne $exitCodeVariable) { $global:LASTEXITCODE = $savedExitCode }
                else { Remove-Variable LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue }
            }
        }
        if ($env:OS -eq 'Windows_NT') {
            if (!(Get-Variable BoardNativeTypeUnavailableV2 -Scope Script -ErrorAction SilentlyContinue)) { $script:BoardNativeTypeUnavailableV2 = $false }
            if (!$script:BoardNativeTypeUnavailableV2) {
                # Cache only a compile/load failure, never a per-call Job failure.
                try { Initialize-NativeJob }
                catch {
                    if ($_.Exception.Message -ceq 'ADDTYPE_TEMP') { throw }
                    $script:BoardNativeTypeUnavailableV2 = $true
                }
            }
            if (!$script:BoardNativeTypeUnavailableV2) {
                try {
                    if ($env:CAMPAIGN_BOARD_TEST -ceq '1' -and $env:CAMPAIGN_BOARD_NATIVE_NO_JOB -ceq '1') { throw 'TEST_NO_JOB' }
                    $job = New-Object BoardInstallNativeV2 -ErrorAction Stop
                } catch { $job = $null }
            }
            if ($null -eq $job) {
                $result.Code = 'NATIVE_UNAVAILABLE'
                throw 'NATIVE_UNAVAILABLE'
            }
        }
        $quotedArguments = (@($Arguments | ForEach-Object { ConvertTo-WindowsArgument $_ }) -join ' ')
        $clock = [Diagnostics.Stopwatch]::StartNew()
        if ($null -ne $job) {
            $delay = 0
            if ($env:CAMPAIGN_BOARD_TEST -ceq '1' -and $env:CAMPAIGN_BOARD_NATIVE_ASSIGN_DELAY -match '\A[0-9]{1,3}\z') {
                $delay = [int]$env:CAMPAIGN_BOARD_NATIVE_ASSIGN_DELAY
            }
            $commandLine = (ConvertTo-WindowsArgument $File) + ' ' + $quotedArguments
            $process = $job.Launch($File, $commandLine, $WorkingDirectory, $Environment, $delay)
            $started = $true
            $inputStream = $process.Input; $outputStream = $process.Output; $errorStream = $process.Error
        } else {
            $managed = $true
            $process = New-Object Diagnostics.Process
            $info = New-Object Diagnostics.ProcessStartInfo
            $info.FileName = $File; $info.Arguments = $quotedArguments
            # Ubuntu has setsid in the base system, with no added dependency.
            if ($env:OS -ne 'Windows_NT' -and !$Cleanup -and [IO.File]::Exists('/usr/bin/setsid')) {
                $info.FileName = '/usr/bin/setsid'
                $info.Arguments = '-- ' + (ConvertTo-WindowsArgument $File) + ' ' + $quotedArguments
                $processGroup = $true
            }
            $info.UseShellExecute = $false; $info.CreateNoWindow = $true
            $info.RedirectStandardInput = $true
            $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true
            $info.StandardOutputEncoding = New-Object Text.UTF8Encoding $false
            $info.StandardErrorEncoding = New-Object Text.UTF8Encoding $false
            if ($WorkingDirectory) { $info.WorkingDirectory = $WorkingDirectory }
            foreach ($key in $Environment.Keys) { $info.EnvironmentVariables[[string]$key] = [string]$Environment[$key] }
            $process.StartInfo = $info
            [void]$process.Start()
            $started = $true
            $inputStream = $process.StandardInput.BaseStream
            $outputStream = $process.StandardOutput.BaseStream; $errorStream = $process.StandardError.BaseStream
        }
        $stdout = New-NativeRead $outputStream
        $stderr = New-NativeRead $errorStream
        $write = $null
        if ($null -ne $Stdin -and $Stdin.Length -gt 0) {
            try { $write = $inputStream.WriteAsync($Stdin, 0, $Stdin.Length) }
            catch [IO.IOException] { $inputClosed = $true }
            catch [ObjectDisposedException] { $inputClosed = $true }
        } else { $inputClosed = $true }
        if ($inputClosed) { try { $inputStream.Close() } catch {} }
        do {
            Update-NativeRead $stdout
            Update-NativeRead $stderr
            if ($stdout.Failed -or $stderr.Failed) { throw 'NATIVE_READ_FAILED' }
            if (!$inputClosed -and $write.IsCompleted) {
                try { [void]$write.GetAwaiter().GetResult() }
                catch [IO.IOException] {} # The child may intentionally ignore stdin.
                catch [ObjectDisposedException] {}
                finally { try { $inputStream.Close() } catch {}; $inputClosed = $true }
            }
            # Do not reap the parent before descendants have released the pipes.
            if ($stdout.Done -and $stderr.Done -and $inputClosed -and $process.HasExited) {
                $result.ExitCode = $process.ExitCode
                $completed = $true
                break
            }
            if ($clock.ElapsedMilliseconds -ge $TimeoutMs) { $result.TimedOut = $true; break }
            [Threading.Thread]::Sleep(5)
        } while ($true)
    } catch {
        if ($_.Exception.Message -ceq 'ADDTYPE_TEMP') { throw }
        $result.ExitCode = -1
    } finally {
        if ($started -and !$completed) {
            # Terminate before closing a pipe with a pending synchronous write:
            # FileStream.Dispose can otherwise wait forever on Framework 4.x.
            try {
                if ($null -ne $job) { $job.Dispose(); $job = $null }
                elseif (!(Stop-NativeTree $process -ProcessGroup:$processGroup)) { $result.Code = 'NATIVE_CLEANUP_FAILED' }
            } catch { $result.Code = 'NATIVE_CLEANUP_FAILED' }
            try { if (!$process.WaitForExit(500)) { $result.Code = 'NATIVE_CLEANUP_FAILED' } }
            catch { $result.Code = 'NATIVE_CLEANUP_FAILED' }
            try { Wait-NativeRead $stdout $stderr 500 } catch {}
            if (($null -ne $stdout -and !$stdout.Done) -or ($null -ne $stderr -and !$stderr.Done)) { $result.Code = 'NATIVE_CLEANUP_FAILED' }
        }
        if ($null -ne $job) {
            try { if ($completed -and $result.ExitCode -eq 0) { $job.ClearKillOnClose() } } catch {}
            try { $job.Dispose() } catch {}
        }
        if ($null -ne $stdout) { try { $result.Stdout = Get-NativeText $stdout; $result.StdoutTruncated = [bool]$stdout.Truncated } catch {} }
        if ($null -ne $stderr) { try { $result.Stderr = Get-NativeText $stderr; $result.StderrTruncated = [bool]$stderr.Truncated } catch {} }
        # Process.Dispose does not dispose Framework's redirected streams.
        foreach ($stream in @($inputStream, $outputStream, $errorStream)) {
            if ($null -ne $stream) { try { $stream.Dispose() } catch {} }
        }
        if ($null -ne $process) {
            if ($managed -and $started) {
                try { $process.StandardInput.Dispose() } catch {}
                try { $process.StandardOutput.Dispose() } catch {}
                try { $process.StandardError.Dispose() } catch {}
            }
            try { $process.Dispose() } catch {}
        }
    }
    return $result
}

function Invoke-Wsl {
    param(
        [Parameter(Mandatory = $true)][string]$User,
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [byte[]]$Stdin = @(),
        [ValidateRange(1, 2147483647)][int]$TimeoutMs = 120000,
        [Alias('Home')][string]$LinuxHome
    )
    Test-WslUser $User
    Test-NativeArguments $Arguments
    if ($Arguments.Count -eq 0) { throw 'NATIVE_ARGUMENT_INVALID' }
    if ($PSBoundParameters.ContainsKey('LinuxHome')) {
        if (!(Test-WslHome $LinuxHome)) { throw 'HOME_INVALID' }
    } elseif ($User -cne 'root') {
        $resolved = Resolve-WslHome -User $User -TimeoutMs $TimeoutMs
        if (!$resolved.Success) { throw 'HOME_INVALID' }
        $LinuxHome = $resolved.Home
    }
    $file = $null; $prefix = @()
    if ($env:CAMPAIGN_BOARD_TEST -ceq '1' -and $env:CAMPAIGN_BOARD_WSL_EXE) {
        $file = $env:CAMPAIGN_BOARD_WSL_EXE
        if ($env:CAMPAIGN_BOARD_WSL_PREFIX) { $prefix = @($env:CAMPAIGN_BOARD_WSL_PREFIX) }
    } else { $file = Join-Path ([Environment]::SystemDirectory) 'wsl.exe' }
    $nativeArguments = @($prefix) + @('-d', 'Ubuntu-24.04', '-u', $User)
    if ($LinuxHome) { $nativeArguments += @('--cd', $LinuxHome) }
    $nativeArguments += @('--exec') + $Arguments
    return (Invoke-Native -File $file -Arguments $nativeArguments -Stdin $Stdin -TimeoutMs $TimeoutMs -Environment @{ WSL_UTF8 = '1'; WSLENV = '' })
}

function Start-WslWindow {
    param(
        [Parameter(Mandatory = $true)][string]$User,
        [Parameter(Mandatory = $true)][Alias('Home')][string]$LinuxHome,
        [ValidateSet('login-window.sh', 'launch.sh')][string]$Script = 'login-window.sh',
        [string]$WorkingDirectory = '',
        [switch]$Describe
    )
    Test-WslUser $User
    if (!(Test-WslHome $LinuxHome)) { throw 'HOME_INVALID' }
    $file = $null; $prefix = @()
    if ($env:CAMPAIGN_BOARD_TEST -ceq '1' -and $env:CAMPAIGN_BOARD_WSL_EXE) {
        $file = $env:CAMPAIGN_BOARD_WSL_EXE
        if ($env:CAMPAIGN_BOARD_WSL_PREFIX) { $prefix = @($env:CAMPAIGN_BOARD_WSL_PREFIX) }
    } else { $file = Join-Path ([Environment]::SystemDirectory) 'wsl.exe' }
    $arguments = @($prefix) + @('-d', 'Ubuntu-24.04', '-u', $User, '--cd', $LinuxHome, '--exec', '/usr/bin/bash', '--norc', '-p', ($LinuxHome.TrimEnd('/') + ('/campaign-board/install/wsl/' + $Script)))
    Test-NativeArguments $arguments
    $commandLine = ($arguments | ForEach-Object { ConvertTo-WindowsArgument $_ }) -join ' '
    if ($Describe) {
        return [pscustomobject]@{ File = $file; Arguments = $arguments; CommandLine = $commandLine; WorkingDirectory = $WorkingDirectory }
    }
    # PS 5.1 has no Start-Process -Environment. Restore inherited variables
    # after synchronous process creation, including failed launches.
    $previousUtf8 = $env:WSL_UTF8; $previousWslEnv = $env:WSLENV
    try {
        $env:WSL_UTF8 = '1'; $env:WSLENV = ''
        if ($env:CAMPAIGN_BOARD_TEST -ceq '1' -and $env:CAMPAIGN_BOARD_LOGIN_START_RECORD) {
            # Record precisely the launch that would occur, without a console.
            $json = @{ File = $file; Arguments = $arguments; CommandLine = $commandLine; WorkingDirectory = $WorkingDirectory; Environment = @{ WSL_UTF8 = $env:WSL_UTF8; WSLENV = [string]$env:WSLENV } } |
                ConvertTo-Json -Depth 20
            [IO.File]::WriteAllText($env:CAMPAIGN_BOARD_LOGIN_START_RECORD, $json, (New-Object Text.UTF8Encoding $false))
        } else {
            # Start-Process creates a visible console on Windows by default.
            # No -Wait and no redirected terminal streams.
            $options = @{ FilePath = $file; ArgumentList = $commandLine; PassThru = $true; ErrorAction = 'Stop' }
            if ($WorkingDirectory) { $options.WorkingDirectory = $WorkingDirectory }
            $child = Start-Process @options
            $child.Dispose()
        }
    } finally {
        $env:WSL_UTF8 = $previousUtf8; $env:WSLENV = $previousWslEnv
    }
}

function Resolve-WslHome {
    param([Parameter(Mandatory = $true)][string]$User, [int]$TimeoutMs = 120000)
    Test-WslUser $User
    $failure = [pscustomobject]@{ Success = $false; Code = 'HOME_INVALID'; Home = $null }
    try {
        $result = Invoke-Wsl -User root -Arguments @('/usr/bin/getent', 'passwd', $User) -TimeoutMs $TimeoutMs
        if ($result.Code -ceq 'NATIVE_UNAVAILABLE') { throw 'NATIVE_UNAVAILABLE' }
        if ($result.TimedOut -or $result.Code -or $result.StdoutTruncated -or $result.ExitCode -ne 0) { return $failure }
        # One passwd record only; do not trim whitespace from the home field.
        $record = $result.Stdout -replace '\r?\n\z', ''
        if ($record -match '[\r\n]') { return $failure }
        $fields = $record.Split(':')
        if ($fields.Count -ne 7 -or $fields[0] -cne $User -or !(Test-WslHome $fields[5])) { return $failure }
        return [pscustomobject]@{ Success = $true; Code = $null; Home = $fields[5] }
    } catch { if ($_.Exception.Message -cin @('ADDTYPE_TEMP', 'NATIVE_UNAVAILABLE')) { throw }; return $failure }
}

function Send-WslInput {
    param(
        [Parameter(Mandatory = $true)][string]$User,
        [Parameter(Mandatory = $true)][Alias('Home')][string]$LinuxHome,
        [Parameter(Mandatory = $true)][ValidateSet('answers')][ValidateScript({ $_ -ceq 'answers' })][string]$Kind,
        [Parameter(Mandatory = $true)][AllowEmptyCollection()][byte[]]$Bytes,
        [ValidateRange(1, 2147483647)][int]$TimeoutMs = 120000
    )
    return (Invoke-Wsl -User $User -Home $LinuxHome -Arguments @('/usr/bin/bash', '--norc', ($LinuxHome.TrimEnd('/') + '/campaign-board/install/wsl/receive.sh'), $Kind) -Stdin $Bytes -TimeoutMs $TimeoutMs)
}

function Write-AtomicUtf8 {
    param([Parameter(Mandatory = $true)][string]$Path, [AllowEmptyString()][string]$Text,
        [switch]$AllowAclFallback, $Clock = $null, [long]$DeadlineMs = [long]::MaxValue)
    if (![IO.Path]::IsPathRooted($Path) -or $Path -match '\A[A-Za-z]:(?![\\/])' -or ($env:OS -eq 'Windows_NT' -and $Path -match '\A[\\/](?![\\/])')) { throw 'NATIVE_PATH_INVALID' }
    $target = [IO.Path]::GetFullPath($Path)
    for ($retry = 0; $retry -lt 20; $retry++) {
        if ($Clock -and $Clock.ElapsedMilliseconds -ge $DeadlineMs) { throw [IO.IOException]::new('RECORD_TIMEOUT') }
        $temp = [IO.Path]::Combine([IO.Path]::GetDirectoryName($target), ('.board-' + [Guid]::NewGuid().ToString('N') + '.tmp'))
        try {
            $bytes = (New-Object Text.UTF8Encoding $false).GetBytes($Text)
            $stream = [IO.File]::Open($temp, 'CreateNew', 'Write', 'None')
            try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) }
            finally { $stream.Dispose() }
            if ($Clock -and $Clock.ElapsedMilliseconds -ge $DeadlineMs) { throw [IO.IOException]::new('RECORD_TIMEOUT') }
            if ([IO.File]::Exists($target)) {
                try { [IO.File]::Replace($temp, $target, [NullString]::Value) }
                catch [UnauthorizedAccessException] {
                    if (!$AllowAclFallback) { throw }
                    # Only callers holding the record's exclusive reservation opt
                    # in. Elevated ACL copying can fail although deletion works.
                    [IO.File]::Delete($target)
                    [IO.File]::Move($temp, $target)
                }
            } else { [IO.File]::Move($temp, $target) }
            return
        } catch [IO.IOException] { if ($retry -eq 19) { throw } }
        catch [UnauthorizedAccessException] { if ($retry -eq 19) { throw } }
        finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
        $sleep = 50
        if ($Clock) { $sleep = [Math]::Min($sleep, $DeadlineMs - $Clock.ElapsedMilliseconds) }
        if ($sleep -le 0) { throw [IO.IOException]::new('RECORD_TIMEOUT') }
        Start-Sleep -Milliseconds $sleep
    }
}

function Get-BoardMessage {
    param([Parameter(Mandatory = $true)][string]$Key, [hashtable]$Values = @{})
    if (!(Get-Variable BoardMessages -Scope Script -ErrorAction SilentlyContinue)) {
        $catalog = Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'messages-he.json'
        $script:BoardMessages = Get-Content -LiteralPath $catalog -Raw -Encoding UTF8 | ConvertFrom-Json
    }
    $property = $script:BoardMessages.PSObject.Properties['install.win.' + $Key]
    if ($null -eq $property) { $property = $script:BoardMessages.PSObject.Properties[$Key] }
    if ($null -eq $property) { throw 'MESSAGE_KEY_INVALID' }
    $text = [string]$property.Value
    return [regex]::Replace($text, '\{([A-Za-z0-9_]+)\}', [Text.RegularExpressions.MatchEvaluator]{
        param($match)
        $name = $match.Groups[1].Value
        if ($Values.ContainsKey($name)) { return [string]$Values[$name] }
        return $match.Value
    })
}
