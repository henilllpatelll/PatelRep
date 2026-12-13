// Developer Harness V3 (V3 activation, section 4) - dh3-job-helper: the reviewed native Windows Job Object helper whose RESULT contract is
// orchestrator/exclusion/native-job-contract.mjs (NATIVE_JOB_CONTRACT). Node cannot create a Job Object; this helper does, and nothing else.
// Source only: the binary is built by the owner (csc.exe, .NET Framework 4.x), reviewed, and pinned by sha256 in the owner-signed policy. Until that pin exists no
// result of this helper is ever accepted (evaluateJobResult refuses PROCESS.NATIVE_HELPER_UNPINNED).
//
// Protocol (one process per job; stdout carries exactly one JSON object per line, nothing else):
//   dh3-job-helper.exe run --job-id <dh3-...> [--cwd <abs dir>] [--stdout-file <abs new file>] [--stderr-file <abs new file>] -- <abs exe> [args...]
//     create_job    CreateJobObjectW (unnamed: no other process can open it by name), ExtendedLimitInformation = KILL_ON_JOB_CLOSE | DIE_ON_UNHANDLED_EXCEPTION,
//                   never BREAKAWAY_OK / SILENT_BREAKAWAY_OK (=> BREAKAWAY_DENIED); the limits REPORTED are re-read from the kernel, never echoed from this source;
//     spawn_in_job  CreateProcessW(CREATE_SUSPENDED | CREATE_NO_WINDOW), AssignProcessToJobObject, ResumeThread: the root never runs a single instruction outside the job;
//                   the child inherits only NUL / the named output files (this helper's own stdio is made non-inheritable first);
//     emits         {"event":"started","job_id":...,"root_pid":...,"helper_sha256":...}
//   then reads commands on stdin (one per line):
//     terminate_job <timeout_ms>   TerminateJobObject, then wait_job_empty; emits the contract result and exits 0 (closing the job handle);
//     wait_job_empty <timeout_ms>  polls JobObjectBasicAccountingInformation until ActiveProcesses == 0 or the bounded timeout; emits the contract result;
//                                  exits 0 only when the job is empty, otherwise keeps the job (the caller then terminates);
//   stdin EOF (the caller died): the job handle is closed and KILL_ON_JOB_CLOSE makes the kernel kill every process of the job; exit 3.
//   Any refusal: {"error":"<CODE>"} and exit 2 (the job handle, if any, is closed: the kernel kills what it contains).
// Result fields (exactly NATIVE_JOB_CONTRACT.result_fields): schema, version, helper_sha256 (SHA-256 of THIS running image), job_id, root_pid, limits (from the kernel),
// terminated_at (ms since the Unix epoch: TerminateJobObject returned, or emptiness observed for wait_job_empty), active_processes_after and total_processes_seen
// (JobObjectBasicAccountingInformation ActiveProcesses / TotalProcesses, measured after the wait), wait_completed (the job was observed EMPTY before the deadline).
// Measured kernel semantics (R9.3): a limit-refused child is counted in neither TotalProcesses nor TotalTerminatedProcesses; TerminateJobObject is not a limit termination.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

static class Dh3JobHelper
{
    const string Schema = "patelrep.developer-harness-v3.native-job-result";
    const int JobObjectBasicAccountingInformation = 1;
    const int JobObjectExtendedLimitInformation = 9;
    const uint LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x400, LIMIT_BREAKAWAY_OK = 0x800, LIMIT_SILENT_BREAKAWAY_OK = 0x1000, LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    const uint CREATE_SUSPENDED = 0x4, CREATE_NO_WINDOW = 0x08000000;
    const int STARTF_USESTDHANDLES = 0x100;
    const uint GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000, FILE_SHARE_READ = 1, FILE_SHARE_WRITE = 2, OPEN_EXISTING = 3, CREATE_NEW = 1, FILE_ATTRIBUTE_NORMAL = 0x80;
    const int MaxTimeoutMs = 120000;
    static readonly Regex JobId = new Regex("^dh3-[A-Za-z0-9][A-Za-z0-9._-]{0,94}$", RegexOptions.CultureInvariant);

    [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT { public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; }
    [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; }
    [StructLayout(LayoutKind.Sequential)] struct EXT_LIMIT { public BASIC_LIMIT Basic; public IO_COUNTERS Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
    [StructLayout(LayoutKind.Sequential)] struct BASIC_ACCOUNTING { public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime; public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO { public int cb; public string lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
    [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
    [StructLayout(LayoutKind.Sequential)] struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, ref EXT_LIMIT info, uint length);
    [DllImport("kernel32.dll", SetLastError = true, EntryPoint = "QueryInformationJobObject")] static extern bool QueryLimits(IntPtr job, int cls, out EXT_LIMIT info, uint length, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true, EntryPoint = "QueryInformationJobObject")] static extern bool QueryAccounting(IntPtr job, int cls, out BASIC_ACCOUNTING info, uint length, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint disposition, uint flags, IntPtr template);

    sealed class Refusal : Exception { public readonly string Code; public Refusal(string code) { Code = code; } }
    static IntPtr job = IntPtr.Zero;

    static int Main(string[] args)
    {
        try { return Run(args); }
        catch (Refusal r) { Emit("{\"error\":" + Str(r.Code) + "}"); return 2; }
        catch (Exception) { Emit("{\"error\":\"NATIVE.HELPER_INTERNAL\"}"); return 2; }
        finally { if (job != IntPtr.Zero) CloseHandle(job); } // KILL_ON_JOB_CLOSE: the kernel kills every process still in the job
    }

    static int Run(string[] args)
    {
        if (args.Length < 1 || args[0] != "run") throw new Refusal("NATIVE.BAD_ARGUMENTS");
        string jobId = null, cwd = null, outFile = null, errFile = null; int i = 1;
        for (; i < args.Length && args[i] != "--"; i += 2)
        {
            if (i + 1 >= args.Length) throw new Refusal("NATIVE.BAD_ARGUMENTS");
            switch (args[i])
            {
                case "--job-id": jobId = args[i + 1]; break;
                case "--cwd": cwd = AbsoluteOrRefuse(args[i + 1]); break;
                case "--stdout-file": outFile = AbsoluteOrRefuse(args[i + 1]); break;
                case "--stderr-file": errFile = AbsoluteOrRefuse(args[i + 1]); break;
                default: throw new Refusal("NATIVE.BAD_ARGUMENTS");
            }
        }
        if (jobId == null || !JobId.IsMatch(jobId)) throw new Refusal("NATIVE.BAD_JOB_ID");
        if (i >= args.Length - 1) throw new Refusal("NATIVE.BAD_ARGUMENTS");
        string exe = AbsoluteOrRefuse(args[i + 1]);
        if (!File.Exists(exe)) throw new Refusal("NATIVE.COMMAND_MISSING");
        if (cwd != null && !Directory.Exists(cwd)) throw new Refusal("NATIVE.CWD_MISSING");
        var cmd = new StringBuilder(Quote(exe));
        for (int k = i + 2; k < args.Length; k++) cmd.Append(' ').Append(Quote(args[k]));
        if (cmd.Length > 32000) throw new Refusal("NATIVE.COMMAND_TOO_LONG");
        string selfSha = SelfSha256();

        // this helper's own stdio is never inherited by the job's processes (they get NUL or the named files only)
        for (int n = -10; n >= -12; n--) { IntPtr h = GetStdHandle(n); if (h != IntPtr.Zero && h != new IntPtr(-1)) SetHandleInformation(h, 1, 0); }

        // create_job
        job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Refusal("PROCESS.JOB_CREATE_FAILED:" + Marshal.GetLastWin32Error());
        var limits = new EXT_LIMIT(); limits.Basic.LimitFlags = LIMIT_KILL_ON_JOB_CLOSE | LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, (uint)Marshal.SizeOf(typeof(EXT_LIMIT)))) throw new Refusal("PROCESS.JOB_LIMITS_FAILED:" + Marshal.GetLastWin32Error());
        string limitsJson = MeasuredLimits();

        // spawn_in_job
        var inh = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), lpSecurityDescriptor = IntPtr.Zero, bInheritHandle = 1 };
        IntPtr hIn = CreateFileW("NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, ref inh, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
        IntPtr hOut = outFile == null ? CreateFileW("NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, ref inh, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero) : CreateFileW(outFile, GENERIC_WRITE, FILE_SHARE_READ, ref inh, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
        IntPtr hErr = errFile == null ? CreateFileW("NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, ref inh, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero) : CreateFileW(errFile, GENERIC_WRITE, FILE_SHARE_READ, ref inh, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
        if (hIn == new IntPtr(-1) || hOut == new IntPtr(-1) || hErr == new IntPtr(-1)) throw new Refusal("NATIVE.STDIO_OPEN_FAILED");
        var si = new STARTUPINFO { cb = Marshal.SizeOf(typeof(STARTUPINFO)), dwFlags = STARTF_USESTDHANDLES, hStdInput = hIn, hStdOutput = hOut, hStdError = hErr };
        PROCESS_INFORMATION pi;
        if (!CreateProcessW(exe, cmd, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED | CREATE_NO_WINDOW, IntPtr.Zero, cwd, ref si, out pi)) throw new Refusal("PROCESS.SPAWN_FAILED:" + Marshal.GetLastWin32Error());
        CloseHandle(hIn); CloseHandle(hOut); CloseHandle(hErr);
        if (!AssignProcessToJobObject(job, pi.hProcess))
        {
            int e = Marshal.GetLastWin32Error(); TerminateProcess(pi.hProcess, 1); CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
            throw new Refusal("PROCESS.JOB_ASSIGN_FAILED:" + e); // the suspended root never ran: it is killed, never left outside a job
        }
        if (ResumeThread(pi.hThread) == 0xFFFFFFFF) { CloseHandle(pi.hThread); CloseHandle(pi.hProcess); throw new Refusal("PROCESS.RESUME_FAILED"); }
        CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
        Emit("{\"event\":\"started\",\"job_id\":" + Str(jobId) + ",\"root_pid\":" + pi.dwProcessId + ",\"helper_sha256\":" + Str(selfSha) + "}");

        // commands
        var command = new Regex("^(terminate_job|wait_job_empty) ([1-9][0-9]{0,5})$", RegexOptions.CultureInvariant);
        while (true)
        {
            string line = Console.In.ReadLine();
            if (line == null) return 3; // the caller is gone: finally{} closes the job and the kernel kills its processes
            Match m = command.Match(line);
            if (!m.Success) throw new Refusal("NATIVE.BAD_COMMAND");
            int timeout = int.Parse(m.Groups[2].Value); if (timeout > MaxTimeoutMs) throw new Refusal("NATIVE.BAD_COMMAND");
            long terminatedAt = 0;
            if (m.Groups[1].Value == "terminate_job")
            {
                if (!TerminateJobObject(job, 1)) throw new Refusal("PROCESS.TERMINATE_FAILED:" + Marshal.GetLastWin32Error());
                terminatedAt = NowMs();
            }
            bool empty = WaitEmpty(timeout);
            if (terminatedAt == 0) terminatedAt = NowMs();
            BASIC_ACCOUNTING acc = Accounting();
            Emit("{\"schema\":" + Str(Schema) + ",\"version\":1,\"helper_sha256\":" + Str(selfSha) + ",\"job_id\":" + Str(jobId) + ",\"root_pid\":" + pi.dwProcessId +
                 ",\"limits\":" + limitsJson + ",\"terminated_at\":" + terminatedAt + ",\"active_processes_after\":" + acc.ActiveProcesses +
                 ",\"total_processes_seen\":" + acc.TotalProcesses + ",\"wait_completed\":" + (empty && acc.ActiveProcesses == 0 ? "true" : "false") + "}");
            if (m.Groups[1].Value == "terminate_job" || (empty && acc.ActiveProcesses == 0)) return 0;
        }
    }

    static bool WaitEmpty(int timeoutMs)
    {
        var sw = Stopwatch.StartNew();
        while (true)
        {
            if (Accounting().ActiveProcesses == 0) return true;
            if (sw.ElapsedMilliseconds >= timeoutMs) return false;
            Thread.Sleep(15);
        }
    }

    static BASIC_ACCOUNTING Accounting()
    {
        BASIC_ACCOUNTING a;
        if (!QueryAccounting(job, JobObjectBasicAccountingInformation, out a, (uint)Marshal.SizeOf(typeof(BASIC_ACCOUNTING)), IntPtr.Zero)) throw new Refusal("PROCESS.JOB_QUERY_FAILED:" + Marshal.GetLastWin32Error());
        return a;
    }

    /** The limits as the KERNEL reports them (re-read), never as requested. */
    static string MeasuredLimits()
    {
        EXT_LIMIT l;
        if (!QueryLimits(job, JobObjectExtendedLimitInformation, out l, (uint)Marshal.SizeOf(typeof(EXT_LIMIT)), IntPtr.Zero)) throw new Refusal("PROCESS.JOB_QUERY_FAILED:" + Marshal.GetLastWin32Error());
        uint f = l.Basic.LimitFlags; var parts = new System.Collections.Generic.List<string>();
        if ((f & LIMIT_KILL_ON_JOB_CLOSE) != 0) parts.Add("\"KILL_ON_JOB_CLOSE\"");
        if ((f & LIMIT_DIE_ON_UNHANDLED_EXCEPTION) != 0) parts.Add("\"DIE_ON_UNHANDLED_EXCEPTION\"");
        if ((f & (LIMIT_BREAKAWAY_OK | LIMIT_SILENT_BREAKAWAY_OK)) == 0) parts.Add("\"BREAKAWAY_DENIED\"");
        return "[" + string.Join(",", parts.ToArray()) + "]";
    }

    static string AbsoluteOrRefuse(string p)
    {
        if (string.IsNullOrEmpty(p) || p.IndexOf('\0') >= 0 || !Path.IsPathRooted(p) || p.StartsWith("\\\\?\\") || p.StartsWith("\\\\.\\")) throw new Refusal("NATIVE.PATH_NOT_ABSOLUTE");
        string full = Path.GetFullPath(p);
        if (!string.Equals(full, p, StringComparison.OrdinalIgnoreCase)) throw new Refusal("NATIVE.PATH_NOT_CANONICAL");
        return full;
    }

    /** Windows argv quoting (the CommandLineToArgvW / MSVCRT rules), so every argument reaches the child exactly. */
    static string Quote(string a)
    {
        if (a.Length > 0 && a.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return a;
        var sb = new StringBuilder("\"");
        for (int i = 0; i < a.Length; i++)
        {
            int bs = 0;
            while (i < a.Length && a[i] == '\\') { bs++; i++; }
            if (i == a.Length) { sb.Append('\\', bs * 2); break; }
            if (a[i] == '"') { sb.Append('\\', bs * 2 + 1); sb.Append('"'); }
            else { sb.Append('\\', bs); sb.Append(a[i]); }
        }
        return sb.Append('"').ToString();
    }

    static string SelfSha256()
    {
        string self = Process.GetCurrentProcess().MainModule.FileName;
        using (var fs = new FileStream(self, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete))
        using (var sha = SHA256.Create())
        {
            byte[] h = sha.ComputeHash(fs); var sb = new StringBuilder(64);
            foreach (byte b in h) sb.Append(b.ToString("x2"));
            return sb.ToString();
        }
    }

    static long NowMs() { return (DateTime.UtcNow.Ticks - 621355968000000000L) / 10000L; }

    static string Str(string s)
    {
        var sb = new StringBuilder("\"");
        foreach (char c in s)
        {
            if (c == '"') sb.Append("\\\""); else if (c == '\\') sb.Append("\\\\");
            else if (c < 0x20 || c > 0x7e) sb.Append("\\u").Append(((int)c).ToString("x4")); // stdout stays pure ASCII whatever the console code page
            else sb.Append(c);
        }
        return sb.Append('"').ToString();
    }

    static void Emit(string json) { var o = Console.Out; o.Write(json); o.Write('\n'); o.Flush(); }
}
