// Developer Harness V3 (V3 activation, section 4) - dh3-exclusion-helper: the reviewed native helper for the controller's process-lifetime exclusion
// (G-CONTROLLER-EXCLUSION; doc 63 section 2). Its RESULT contract is orchestrator/exclusion/native-exclusion-contract.mjs (NATIVE_EXCLUSION_CONTRACT); Node cannot open a
// file with share mode 0 / FILE_FLAG_DELETE_ON_CLOSE or own a named kernel mutex. Source only: the owner builds (csc.exe, .NET Framework 4.x), reviews and pins the binary
// by sha256 in the owner-signed policy. Until that pin exists no result is accepted (EXCLUSION.NATIVE_HELPER_UNPINNED) and no os_lock can be minted.
//
// Protocol (stdout: exactly one JSON object per line):
//   describe --pid <pid>                       the identity of THIS helper's parent process: {"pid":..,"creation_time":..,"sid":".."} (refused for any other pid)
//   acquire --lock-path <abs> --holder-pid <pid>
//     1. holder: <pid> must be this helper's PARENT (Toolhelp parent pid, created before this helper) and run as the SAME account SID as this helper;
//     2. lock file: CreateFileW(<lock-path>, read|write|delete, share mode 0, OPEN_ALWAYS, FILE_FLAG_DELETE_ON_CLOSE | FILE_FLAG_OPEN_REPARSE_POINT); a sharing violation is
//        EXCLUSION.HELD_BY_ANOTHER; a reparse point or directory is refused; its parent directory must exist (provisioned) and must not be a reparse point;
//     3. predecessor: the holder record `<lock-path>.holder.json` (written by every holder after acquiring, removed only by a CLEAN release) names the previous holder
//        (pid + creation time); it is proven gone by `process_absent` (OpenProcess fails: no such pid) or `creation_time_differs` (that pid is another process now);
//        a live identical process or an unqueryable one is NOT proven gone: EXCLUSION.PREDECESSOR_NOT_PROVEN_GONE before anything is written; a malformed record refuses
//        too; in both cases the record is left in place for the owner;
//     4. mutex: CreateMutexW(`Global\PatelRep-dh3-controller`) with a protected DACL (this account + SYSTEM only); an EXISTING mutex must be owned by this account SID;
//        WaitForSingleObject(0): WAIT_OBJECT_0 = `acquired`, WAIT_ABANDONED = `abandoned`, WAIT_TIMEOUT = EXCLUSION.MUTEX_HELD;
//     5. the holder record is (re)written for this holder, flushed through;
//     6. the lock-file handle is DUPLICATED INTO THE HOLDER PROCESS and this helper's own copy closed: the exclusion lives exactly as long as the controller process and the
//        kernel releases it (and deletes the lock file) when that process dies, however it dies;
//     7. share mode 0 is MEASURED: a second open of the path with full sharing must fail with ERROR_SHARING_VIOLATION;
//     then emits the contract result and keeps the mutex until stdin says `release` (ReleaseMutex, holder record removed, exit 0) or stdin ends (the controller died:
//     exit 3 WITHOUT releasing; the mutex is abandoned and the holder record stays, so the next acquisition must reconcile).
//   Any refusal: {"error":"<CODE>"} and exit 2.
// Kernel facts that shape the contract (stated, not hidden): a named mutex object is destroyed with its LAST handle, so WAIT_ABANDONED is observable only while another
// handle keeps the object alive; across a controller death the unclean end is proven by the persisted holder record (a non-null predecessor), which the evaluator also maps
// to restartReconciliationRequired. `delete_on_close` is the flag the lock was opened with (the deletion itself is measured by the acceptance script, not here).
// creation_time = process creation FILETIME (GetProcessTimes) as MICROSECONDS since the Unix epoch (a safe JavaScript integer; FILETIME itself is not).
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

static class Dh3ExclusionHelper
{
    const string Schema = "patelrep.developer-harness-v3.native-exclusion-result";
    const string MutexName = "Global\\PatelRep-dh3-controller";
    const uint GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000, DELETE = 0x10000, OPEN_ALWAYS = 4, OPEN_EXISTING = 3;
    const uint FILE_FLAG_DELETE_ON_CLOSE = 0x04000000, FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000, FILE_ATTRIBUTE_NORMAL = 0x80, FILE_ATTRIBUTE_DIRECTORY = 0x10, FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
    const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000, PROCESS_DUP_HANDLE = 0x40, TOKEN_QUERY = 0x8, DUPLICATE_SAME_ACCESS = 2, TH32CS_SNAPPROCESS = 2;
    const int ERROR_FILE_NOT_FOUND = 2, ERROR_ACCESS_DENIED = 5, ERROR_SHARING_VIOLATION = 32, ERROR_INVALID_PARAMETER = 87, ERROR_ALREADY_EXISTS = 183;
    const uint WAIT_OBJECT_0 = 0, WAIT_ABANDONED = 0x80, WAIT_TIMEOUT = 0x102;
    const long UnixEpochFileTime = 116444736000000000L;
    static readonly Regex Record = new Regex("^\\{\"pid\":([1-9][0-9]{0,9}),\"creation_time\":([1-9][0-9]{0,15}),\"sid\":\"(S-1-[0-9-]{1,180})\"\\}\\n?$", RegexOptions.CultureInvariant);

    [StructLayout(LayoutKind.Sequential)] struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }
    [StructLayout(LayoutKind.Sequential)] struct BY_HANDLE_FILE_INFORMATION { public uint FileAttributes; public long CreationTime, LastAccessTime, LastWriteTime; public uint VolumeSerialNumber, FileSizeHigh, FileSizeLow, NumberOfLinks, FileIndexHigh, FileIndexLow; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct PROCESSENTRY32W { public uint dwSize, cntUsage, th32ProcessID; public IntPtr th32DefaultHeapID; public uint th32ModuleID, cntThreads, th32ParentProcessID; public int pcPriClassBase; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile; }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandle(IntPtr file, out BY_HANDLE_FILE_INFORMATION info);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern uint GetFileAttributesW(string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess, out IntPtr target, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateMutexW(ref SECURITY_ATTRIBUTES sa, bool initialOwner, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool ReleaseMutex(IntPtr mutex);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snapshot, ref PROCESSENTRY32W entry);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snapshot, ref PROCESSENTRY32W entry);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr mem);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr info, int length, out int returned);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertSidToStringSidW(IntPtr sid, out IntPtr text);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint revision, out IntPtr descriptor, IntPtr size);
    [DllImport("advapi32.dll", SetLastError = true)] static extern uint GetSecurityInfo(IntPtr handle, int objectType, uint info, out IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl, out IntPtr descriptor);

    sealed class Refusal : Exception { public readonly string Code; public Refusal(string code) { Code = code; } }

    static int Main(string[] args)
    {
        try
        {
            if (args.Length == 3 && args[0] == "describe" && args[1] == "--pid") return Describe(ParsePid(args[2]));
            if (args.Length == 5 && args[0] == "acquire" && args[1] == "--lock-path" && args[3] == "--holder-pid") return Acquire(args[2], ParsePid(args[4]));
            throw new Refusal("NATIVE.BAD_ARGUMENTS");
        }
        catch (Refusal r) { Emit("{\"error\":" + Str(r.Code) + "}"); return 2; }
        catch (Exception) { Emit("{\"error\":\"NATIVE.HELPER_INTERNAL\"}"); return 2; }
    }

    static int Describe(int pid)
    {
        RequireParent(pid);
        IntPtr p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid); if (p == IntPtr.Zero) throw new Refusal("EXCLUSION.HOLDER_NOT_QUERYABLE");
        try { Emit("{\"pid\":" + pid + ",\"creation_time\":" + CreationMicros(p) + ",\"sid\":" + Str(ProcessSid(p)) + "}"); return 0; } finally { CloseHandle(p); }
    }

    static int Acquire(string lockPathArg, int holderPid)
    {
        string selfSha = SelfSha256();
        string lockPath = AbsoluteOrRefuse(lockPathArg);
        string dir = Path.GetDirectoryName(lockPath);
        uint da = GetFileAttributesW(dir);
        if (da == 0xFFFFFFFF || (da & FILE_ATTRIBUTE_DIRECTORY) == 0) throw new Refusal("EXCLUSION.LOCK_DIRECTORY_MISSING");
        if ((da & FILE_ATTRIBUTE_REPARSE_POINT) != 0) throw new Refusal("EXCLUSION.LOCK_DIRECTORY_REPARSE_POINT");

        // 1. the holder: our parent, same account
        RequireParent(holderPid);
        IntPtr holder = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_DUP_HANDLE, false, holderPid);
        if (holder == IntPtr.Zero) throw new Refusal("EXCLUSION.HOLDER_NOT_QUERYABLE");
        long holderCreation = CreationMicros(holder); string holderSid = ProcessSid(holder); string selfSid = ProcessSid(GetCurrentProcess());
        if (holderSid != selfSid) throw new Refusal("EXCLUSION.HOLDER_ACCOUNT_MISMATCH");

        // 2. the lock file (share mode 0, delete on close)
        var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), lpSecurityDescriptor = IntPtr.Zero, bInheritHandle = 0 };
        IntPtr file = CreateFileW(lockPath, GENERIC_READ | GENERIC_WRITE | DELETE, 0, ref sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_DELETE_ON_CLOSE | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
        if (file == new IntPtr(-1))
        {
            int e = Marshal.GetLastWin32Error();
            throw new Refusal(e == ERROR_SHARING_VIOLATION ? "EXCLUSION.HELD_BY_ANOTHER" : e == ERROR_ACCESS_DENIED ? "EXCLUSION.LOCK_ACCESS_DENIED" : "EXCLUSION.LOCK_OPEN_FAILED:" + e);
        }
        IntPtr mutex = IntPtr.Zero; bool own = true;
        try
        {
            BY_HANDLE_FILE_INFORMATION fi;
            if (!GetFileInformationByHandle(file, out fi) || (fi.FileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) != 0) throw new Refusal("EXCLUSION.LOCK_NOT_A_PLAIN_FILE");

            // 3. the predecessor (the holder record a crashed or killed holder leaves behind)
            string recordPath = lockPath + ".holder.json"; string predecessor = "null";
            if (File.Exists(recordPath))
            {
                string text;
                using (var fs = new FileStream(recordPath, FileMode.Open, FileAccess.Read, FileShare.None))
                {
                    if (fs.Length > 4096) throw new Refusal("EXCLUSION.PREDECESSOR_RECORD_MALFORMED");
                    var buf = new byte[(int)fs.Length]; int n = 0; while (n < buf.Length) { int k = fs.Read(buf, n, buf.Length - n); if (k <= 0) break; n += k; }
                    text = Encoding.ASCII.GetString(buf, 0, n);
                }
                Match m = Record.Match(text); if (!m.Success) throw new Refusal("EXCLUSION.PREDECESSOR_RECORD_MALFORMED"); // left in place for the owner
                predecessor = PredecessorProof(int.Parse(m.Groups[1].Value), long.Parse(m.Groups[2].Value));
                if (predecessor.IndexOf("\"gone\":true", StringComparison.Ordinal) < 0) throw new Refusal("EXCLUSION.PREDECESSOR_NOT_PROVEN_GONE"); // nothing is overwritten: the record stays as evidence
            }

            // 4. the named mutex (protected DACL: this account and SYSTEM)
            IntPtr sd;
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW("D:P(A;;GA;;;" + selfSid + ")(A;;GA;;;SY)", 1, out sd, IntPtr.Zero)) throw new Refusal("EXCLUSION.MUTEX_DACL_FAILED");
            var msa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), lpSecurityDescriptor = sd, bInheritHandle = 0 };
            mutex = CreateMutexW(ref msa, false, MutexName); int me = Marshal.GetLastWin32Error(); LocalFree(sd);
            if (mutex == IntPtr.Zero) throw new Refusal(me == ERROR_ACCESS_DENIED ? "EXCLUSION.MUTEX_ACCESS_DENIED" : "EXCLUSION.MUTEX_OPEN_FAILED:" + me);
            if (me == ERROR_ALREADY_EXISTS)
            {
                IntPtr ownerSid, desc;
                if (GetSecurityInfo(mutex, 6 /* SE_KERNEL_OBJECT */, 1 /* OWNER */, out ownerSid, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out desc) != 0) throw new Refusal("EXCLUSION.MUTEX_OWNER_UNREADABLE");
                string owner = SidText(ownerSid); LocalFree(desc);
                if (owner != selfSid) throw new Refusal("EXCLUSION.MUTEX_FOREIGN_OWNER");
            }
            uint w = WaitForSingleObject(mutex, 0);
            string state = w == WAIT_OBJECT_0 ? "acquired" : w == WAIT_ABANDONED ? "abandoned" : null;
            if (state == null) throw new Refusal(w == WAIT_TIMEOUT ? "EXCLUSION.MUTEX_HELD" : "EXCLUSION.MUTEX_WAIT_FAILED");

            // 5. this holder's record (flushed through)
            byte[] rec = Encoding.ASCII.GetBytes("{\"pid\":" + holderPid + ",\"creation_time\":" + holderCreation + ",\"sid\":\"" + selfSid + "\"}\n");
            using (var fs = new FileStream(recordPath, FileMode.Create, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough)) { fs.Write(rec, 0, rec.Length); fs.Flush(true); }

            // 6. the exclusion belongs to the controller process itself
            IntPtr dup;
            if (!DuplicateHandle(GetCurrentProcess(), file, holder, out dup, 0, false, DUPLICATE_SAME_ACCESS)) throw new Refusal("EXCLUSION.HANDLE_TRANSFER_FAILED:" + Marshal.GetLastWin32Error());
            CloseHandle(file); own = false;

            // 7. measured share mode 0
            var probeSa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), lpSecurityDescriptor = IntPtr.Zero, bInheritHandle = 0 };
            IntPtr probe = CreateFileW(lockPath, GENERIC_READ, 7 /* read|write|delete sharing */, ref probeSa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
            int pe = Marshal.GetLastWin32Error();
            if (probe != new IntPtr(-1)) { CloseHandle(probe); throw new Refusal("EXCLUSION.LOCK_NOT_EXCLUSIVE"); }
            if (pe != ERROR_SHARING_VIOLATION) throw new Refusal("EXCLUSION.LOCK_PROBE_FAILED:" + pe);

            Emit("{\"schema\":" + Str(Schema) + ",\"version\":1,\"helper_sha256\":" + Str(selfSha) + ",\"lock_path\":" + Str(lockPath) + ",\"share_mode\":0,\"delete_on_close\":true," +
                 "\"mutex_name\":" + Str(MutexName) + ",\"mutex_state\":" + Str(state) + ",\"holder\":{\"pid\":" + holderPid + ",\"creation_time\":" + holderCreation + ",\"sid\":" + Str(selfSid) + "}," +
                 "\"predecessor\":" + predecessor + ",\"acquired_at\":" + NowMs() + "}");

            while (true)
            {
                string line = Console.In.ReadLine();
                if (line == null) return 3; // the controller died: no release; the mutex is abandoned and the holder record stays for the next acquisition
                if (line == "release") { try { File.Delete(recordPath); } catch (Exception) { } ReleaseMutex(mutex); CloseHandle(mutex); mutex = IntPtr.Zero; return 0; }
                throw new Refusal("NATIVE.BAD_COMMAND");
            }
        }
        finally { if (own) CloseHandle(file); CloseHandle(holder); }
    }

    static string PredecessorProof(int pid, long creation)
    {
        string head = "{\"pid\":" + pid + ",\"creation_time\":" + creation + ",";
        IntPtr p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (p == IntPtr.Zero)
        {
            int e = Marshal.GetLastWin32Error();
            return head + (e == ERROR_INVALID_PARAMETER ? "\"gone\":true,\"proof\":\"process_absent\"}" : "\"gone\":false,\"proof\":\"unknown\"}"); // access denied: it exists, so it is not proven gone
        }
        try { return head + (CreationMicros(p) != creation ? "\"gone\":true,\"proof\":\"creation_time_differs\"}" : "\"gone\":false,\"proof\":\"alive\"}"); }
        finally { CloseHandle(p); }
    }

    static void RequireParent(int pid)
    {
        int self = Process.GetCurrentProcess().Id; int parent = -1;
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0); if (snap == new IntPtr(-1)) throw new Refusal("EXCLUSION.PARENT_UNKNOWN");
        try
        {
            var e = new PROCESSENTRY32W { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W)) };
            if (Process32FirstW(snap, ref e)) do { if (e.th32ProcessID == (uint)self) { parent = (int)e.th32ParentProcessID; break; } } while (Process32NextW(snap, ref e));
        }
        finally { CloseHandle(snap); }
        if (parent != pid) throw new Refusal("EXCLUSION.HOLDER_NOT_PARENT");
        IntPtr p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid); if (p == IntPtr.Zero) throw new Refusal("EXCLUSION.HOLDER_NOT_QUERYABLE");
        try { if (CreationMicros(p) > CreationMicros(GetCurrentProcess())) throw new Refusal("EXCLUSION.HOLDER_NOT_PARENT"); } // a recycled pid: the "parent" was created after this helper
        finally { CloseHandle(p); }
    }

    static long CreationMicros(IntPtr process)
    {
        long c, x, k, u;
        if (!GetProcessTimes(process, out c, out x, out k, out u)) throw new Refusal("EXCLUSION.PROCESS_TIMES_FAILED");
        return (c - UnixEpochFileTime) / 10L;
    }

    static string ProcessSid(IntPtr process)
    {
        IntPtr token; if (!OpenProcessToken(process, TOKEN_QUERY, out token)) throw new Refusal("EXCLUSION.TOKEN_UNREADABLE");
        try
        {
            int len; GetTokenInformation(token, 1 /* TokenUser */, IntPtr.Zero, 0, out len);
            if (len <= 0 || len > 4096) throw new Refusal("EXCLUSION.TOKEN_UNREADABLE");
            IntPtr buf = Marshal.AllocHGlobal(len);
            try { if (!GetTokenInformation(token, 1, buf, len, out len)) throw new Refusal("EXCLUSION.TOKEN_UNREADABLE"); return SidText(Marshal.ReadIntPtr(buf)); }
            finally { Marshal.FreeHGlobal(buf); }
        }
        finally { CloseHandle(token); }
    }

    static string SidText(IntPtr sid)
    {
        IntPtr s; if (!ConvertSidToStringSidW(sid, out s)) throw new Refusal("EXCLUSION.SID_UNREADABLE");
        try { return Marshal.PtrToStringUni(s); } finally { LocalFree(s); }
    }

    static int ParsePid(string s)
    {
        int v; if (!Regex.IsMatch(s, "^[1-9][0-9]{0,9}$") || !int.TryParse(s, out v)) throw new Refusal("NATIVE.BAD_ARGUMENTS");
        return v;
    }

    static string AbsoluteOrRefuse(string p)
    {
        if (string.IsNullOrEmpty(p) || p.IndexOf('\0') >= 0 || !Path.IsPathRooted(p) || p.StartsWith("\\\\")) throw new Refusal("EXCLUSION.LOCK_PATH_NOT_ABSOLUTE");
        string full = Path.GetFullPath(p);
        if (!string.Equals(full, p, StringComparison.OrdinalIgnoreCase)) throw new Refusal("EXCLUSION.LOCK_PATH_NOT_CANONICAL");
        return full;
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
