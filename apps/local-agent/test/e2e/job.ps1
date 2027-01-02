# Windows Job Object helper for the reliability end-to-end test.
#   job.ps1 -Mode run   -Command <exe> -ArgList <args> -WaitFile <file> -WaitText <text>
#       starts <exe args> inside a new job (kill-on-close), waits until <file> contains <text>,
#       then terminates the whole job (the process and everything it started).
#   job.ps1 -Mode adopt -TargetPid <pid>
#       puts a running process into a new job and terminates the job at once.
param(
  [string]$Mode,
  [string]$Command,
  [string[]]$ArgList,
  [string]$WaitFile,
  [string]$WaitText,
  [int]$TargetPid
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PaJob {
  [StructLayout(LayoutKind.Sequential)]
  struct BASIC { public long a; public long b; public uint LimitFlags; public UIntPtr c; public UIntPtr d; public uint e; public UIntPtr f; public uint g; public uint h; }
  [StructLayout(LayoutKind.Sequential)]
  struct IO { public ulong a; public ulong b; public ulong c; public ulong d; public ulong e; public ulong f; }
  [StructLayout(LayoutKind.Sequential)]
  struct EXT { public BASIC Basic; public IO Io; public UIntPtr p1; public UIntPtr p2; public UIntPtr p3; public UIntPtr p4; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr a, string n);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr h, int c, ref EXT i, int l);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32.dll")] static extern bool TerminateJobObject(IntPtr j, uint code);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  public static IntPtr Create() {
    IntPtr j = CreateJobObject(IntPtr.Zero, null);
    EXT e = new EXT(); e.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (!SetInformationJobObject(j, 9, ref e, Marshal.SizeOf(typeof(EXT)))) throw new Exception("SetInformationJobObject " + Marshal.GetLastWin32Error());
    return j;
  }
  public static void Assign(IntPtr j, int pid) {
    IntPtr h = OpenProcess(0x1F0FFF, false, pid);
    if (!AssignProcessToJobObject(j, h)) throw new Exception("AssignProcessToJobObject " + Marshal.GetLastWin32Error());
  }
  public static void Kill(IntPtr j) { TerminateJobObject(j, 1); }
}
'@
$job = [PaJob]::Create()
if ($Mode -eq 'adopt') {
  [PaJob]::Assign($job, $TargetPid)
  [PaJob]::Kill($job)
  Write-Output "job-terminated $TargetPid"
  exit 0
}
$p = Start-Process -FilePath $Command -ArgumentList $ArgList -PassThru -WindowStyle Hidden
[PaJob]::Assign($job, $p.Id)
$deadline = (Get-Date).AddSeconds(60)
while ((Get-Date) -lt $deadline) {
  if ((Test-Path $WaitFile) -and ((Get-Content -Raw $WaitFile) -like "*$WaitText*")) { break }
  Start-Sleep -Milliseconds 100
}
[PaJob]::Kill($job)
Write-Output "job-terminated $($p.Id)"
