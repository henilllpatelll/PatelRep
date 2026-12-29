// Developer Harness V3 (Gamma E-4, AC-1) - dh3-pipe-helper: the reviewed native helper that OWNS both ends of every account-service named pipe, so peer identity is measured by the
// kernel, never a shared secret (Node cannot read a pipe peer's SID): the CLIENT's account is the token-user SID of its impersonation token, the SERVER's account is the owner and the exact
// access list of the pipe object it made (doc 92). Its Node driver is transports/pipe-helper.mjs. Source only: the owner builds
// (csc.exe, .NET Framework 4.x), reviews and pins the binary by sha256 in the owner-signed policy (contract.live_authority.native_helpers.pipe); until that pin exists the driver
// refuses every call (NATIVE.HELPER_UNPINNED).
//
//   connect --pipe <\\.\pipe\patelrep-dh3-NAME> --expect-sid <SID> --timeout-ms <n>          (the CONTROLLER side; one connection, then it exits)
//     0. --expect-sid must not be this process's own account (a service never runs in its client's account): refused before anything is opened;
//     1. CreateFileW(pipe, FILE_GENERIC_READ | FILE_WRITE_DATA, OVERLAPPED, SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION): the server may IDENTIFY this client, never act as it;
//     2. GetSecurityInfo on THAT handle: the pipe object's OWNER must EQUAL --expect-sid and its access list must be PROTECTED and hold exactly the three entries `serve` sets (PipeSddl: one
//        definition for both sides); anything else refuses BEFORE a byte is written. The kernel lets no ordinary account name another account as owner, and the list lets nobody but the owner's account
//        and SYSTEM add an instance under the name. The server's PROCESS is never opened: Windows refuses that between two ordinary accounts in two sign-ins;
//     3. writes the one-byte protocol hello (0x01, never application data), prints ONE line
//        {"event":"connected","helper_sha256":..,"server_pid":..,"server_proof":"pipe-owner-and-access-list","server_sid":<the owner that was READ>} and from then on relays raw bytes:
//        stdin -> pipe, pipe -> stdout. Pipe end -> exit 0. `server_pid` is information only: a process id is no identity and nothing is decided by it.
//   serve --pipe <\\.\pipe\patelrep-dh3-NAME> --allow-sid <SID> --max-instances <1..16>       (an ACCOUNT SERVICE side; runs until stdin ends)
//     1. the FIRST instance is created with FILE_FLAG_FIRST_PIPE_INSTANCE (a name someone else created is refused, never joined), this account as OWNER and a PROTECTED DACL: the allowed client account
//        may read / write DATA only (not FILE_CREATE_PIPE_INSTANCE), SYSTEM and this account full, nobody else; PIPE_REJECT_REMOTE_CLIENTS; a service never runs as the allowed account;
//     2. per connection: read the hello (bounded deadline) -> ImpersonateNamedPipeClient -> OpenThreadToken(as self) -> RevertToSelf ALWAYS (a failed revert kills the process) ->
//        the token-user SID must EQUAL --allow-sid; a refused client gets no byte and reaches nothing (an audit frame names the refusal);
//     3. stdout carries binary frames [type u8][conn u32 BE][len u32 BE][payload <= 65536]: L listening (conn 0, JSON), O open (JSON {client_sid, client_pid}), D data, C closed,
//        A refused (JSON {refused}), X fatal (JSON {error}). stdin carries D (data to the client), E (flush, then end), K (kill). A per-connection writer queue is BOUNDED:
//        a client that does not read is disconnected, never buffered without limit.
//   Any refusal of `connect` (or of an unknown mode): the line {"error":"<CODE>"} and exit 2. Any refusal of `serve`, including a bad argument, is an X frame (conn 0, JSON {"error":"<CODE>"}) and exit 2.
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32.SafeHandles;

static class Dh3PipeHelper
{
    const uint OPEN_EXISTING = 3, FILE_FLAG_OVERLAPPED = 0x40000000, SECURITY_SQOS_PRESENT = 0x00100000, SECURITY_IDENTIFICATION = 0x00010000;
    const uint CLIENT_ACCESS = 0x0012008B; // FILE_GENERIC_READ | FILE_WRITE_DATA (no FILE_APPEND_DATA = FILE_CREATE_PIPE_INSTANCE)
    const uint PIPE_ACCESS_DUPLEX = 3, FILE_FLAG_FIRST_PIPE_INSTANCE = 0x00080000, PIPE_REJECT_REMOTE_CLIENTS = 8;
    const uint TOKEN_QUERY = 0x8;
    const int ERROR_ACCESS_DENIED = 5, ERROR_PIPE_BUSY = 231, MaxPayload = 65536, HeaderBytes = 9, HelloTimeoutMs = 5000, QueueFrames = 64;
    static readonly Regex SidRe = new Regex("^S-1-5-21-[0-9]{1,10}-[0-9]{1,10}-[0-9]{1,10}-[0-9]{1,10}$", RegexOptions.CultureInvariant);
    static readonly Regex PipeRe = new Regex(@"^\\\\\.\\pipe\\patelrep-dh3-[a-z0-9][a-z0-9._-]{2,63}$", RegexOptions.CultureInvariant);
    static readonly IntPtr INVALID = new IntPtr(-1);
    static readonly Stream Out = Console.OpenStandardOutput();
    static readonly object OutLock = new object();

    [StructLayout(LayoutKind.Sequential)] struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool WaitNamedPipeW(string name, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateNamedPipeW(string name, uint openMode, uint pipeMode, uint maxInstances, uint outBuffer, uint inBuffer, uint defaultTimeout, ref SECURITY_ATTRIBUTES sa);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentThread();
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr mem);
    // Gamma S8 (T4), doc 92: owner and access list of the pipe OBJECT, from its kernel security descriptor (SE_KERNEL_OBJECT = 6, OWNER_SECURITY_INFORMATION = 1 | DACL_SECURITY_INFORMATION = 4)
    [DllImport("advapi32.dll", SetLastError = true)] static extern uint GetSecurityInfo(IntPtr handle, int objectType, uint securityInfo, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32.dll")] static extern int GetSecurityDescriptorLength(IntPtr descriptor);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool ImpersonateNamedPipeClient(IntPtr pipe);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool RevertToSelf();
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenThreadToken(IntPtr thread, uint access, bool openAsSelf, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr info, int length, out int returned);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertSidToStringSidW(IntPtr sid, out IntPtr text);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint revision, out IntPtr descriptor, IntPtr size);

    sealed class Refusal : Exception { public readonly string Code; public Refusal(string code) { Code = code; } }
    sealed class Conn { public NamedPipeServerStream Pipe; public BlockingCollection<byte[]> Queue = new BlockingCollection<byte[]>(QueueFrames); public volatile bool Ending; }
    static readonly Dictionary<uint, Conn> Conns = new Dictionary<uint, Conn>();
    static int Live; static SECURITY_ATTRIBUTES Sa;

    static int Main(string[] args)
    {
        try
        {
            if (args.Length == 7 && args[0] == "connect" && args[1] == "--pipe" && args[3] == "--expect-sid" && args[5] == "--timeout-ms") return Connect(PipeName(args[2]), Sid(args[4]), Bounded(args[6], 100, 120000));
            if (args.Length == 7 && args[0] == "serve" && args[1] == "--pipe" && args[3] == "--allow-sid" && args[5] == "--max-instances") return Serve(PipeName(args[2]), Sid(args[4]), Bounded(args[6], 1, 16));
            throw new Refusal("NATIVE.BAD_ARGUMENTS");
        }
        catch (Refusal r) { Refuse(args, r.Code); return 2; }
        catch (Exception) { Refuse(args, "NATIVE.HELPER_INTERNAL"); return 2; }
    }
    // serve mode owns a FRAME stream on stdout (its driver reads 9-byte headers), so a serve refusal is an X frame, exactly like Fatal; connect and an unknown mode keep the one JSON text line
    static void Refuse(string[] args, string code)
    {
        string json = "{\"error\":" + Str(code) + "}";
        if (args.Length > 0 && args[0] == "serve") Frame('X', 0, Encoding.ASCII.GetBytes(json)); else Line(json);
    }

    // ---------------------------------------------------------------- client (controller side)
    static int Connect(string pipe, string expectSid, int timeoutMs)
    {
        string selfSha = SelfSha256(); string selfSid = ProcessSid(GetCurrentProcess());
        if (string.Equals(selfSid, expectSid, StringComparison.Ordinal)) throw new Refusal("PIPE.SERVICE_IN_CLIENT_ACCOUNT"); // nothing was opened yet
        if (!WaitNamedPipeW(pipe, (uint)timeoutMs)) throw new Refusal("PIPE.UNREACHABLE");
        IntPtr h = CreateFileW(pipe, CLIENT_ACCESS, 0, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, IntPtr.Zero);
        // a genuine pipe always lets this client in (PipeSddl): "access denied" means that somebody else made it, so it is an identity refusal and not a missing service
        if (h == INVALID) { int e = Marshal.GetLastWin32Error(); throw new Refusal(e == ERROR_PIPE_BUSY ? "PIPE.BUSY" : e == ERROR_ACCESS_DENIED ? "PIPE.SERVER_ACCESS_DENIED" : "PIPE.UNREACHABLE"); }
        var stream = new NamedPipeClientStream(PipeDirection.InOut, true, true, new SafePipeHandle(h, true));
        try
        {
            uint pid; if (!GetNamedPipeServerProcessId(h, out pid) || pid == 0) throw new Refusal("PIPE.SERVER_PID_UNREADABLE"); // reported, never used as proof
            string ownerSid; // ProvenServerSid throws unless owner and access list are exactly the expected ones: nothing was written to the pipe
            try { ownerSid = ProvenServerSid(h, expectSid, selfSid); } catch (Refusal) { throw; } catch (Exception) { throw new Refusal("PIPE.SERVER_SECURITY_UNREADABLE"); }
            stream.Write(new byte[] { 0x01 }, 0, 1); stream.Flush();
            Line("{\"event\":\"connected\",\"helper_sha256\":" + Str(selfSha) + ",\"server_pid\":" + pid + ",\"server_proof\":\"pipe-owner-and-access-list\",\"server_sid\":" + Str(ownerSid) + "}");
            Stream stdin = Console.OpenStandardInput();
            var up = new Thread(() => { byte[] b = new byte[MaxPayload]; try { for (;;) { int n = stdin.Read(b, 0, b.Length); if (n <= 0) break; stream.Write(b, 0, n); stream.Flush(); } } catch (Exception) { } });
            up.IsBackground = true; up.Start();
            byte[] buf = new byte[MaxPayload];
            for (;;) { int n; try { n = stream.Read(buf, 0, buf.Length); } catch (Exception) { break; } if (n <= 0) break; lock (OutLock) { Out.Write(buf, 0, n); Out.Flush(); } }
            return 0;
        }
        finally { stream.Dispose(); }
    }

    // ---------------------------------------------------------------- server (account service side)
    static int Serve(string pipe, string allowSid, int maxInstances)
    {
        string selfSha = SelfSha256();
        string selfSid = ProcessSid(GetCurrentProcess());
        if (string.Equals(selfSid, allowSid, StringComparison.Ordinal)) throw new Refusal("PIPE.SERVICE_IN_CLIENT_ACCOUNT");
        IntPtr sd; if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(PipeSddl(selfSid, allowSid), 1, out sd, IntPtr.Zero)) throw new Refusal("PIPE.DACL_INVALID");
        Sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), lpSecurityDescriptor = sd, bInheritHandle = 0 };
        var slots = new Semaphore(maxInstances, maxInstances);
        NamedPipeServerStream first = NewInstance(pipe, maxInstances); // FIRST_PIPE_INSTANCE: refused when anyone else holds the name
        Frame('L', 0, Encoding.ASCII.GetBytes("{\"event\":\"listening\",\"helper_sha256\":" + Str(selfSha) + ",\"pipe\":" + Str(pipe) + ",\"self_sid\":" + Str(selfSid) + "}"));
        var down = new Thread(Downlink); down.IsBackground = true; down.Start();
        uint next = 1; NamedPipeServerStream inst = first;
        for (;;)
        {
            if (inst == null) { slots.WaitOne(); try { inst = NewInstance(pipe, maxInstances); } catch (Refusal r) { Fatal(r.Code); } }
            else slots.WaitOne();
            try { inst.WaitForConnection(); } catch (Exception) { inst.Dispose(); Interlocked.Decrement(ref Live); slots.Release(); inst = null; continue; }
            uint id = next++; NamedPipeServerStream s = inst; inst = null;
            var t = new Thread(() => { try { Handle(id, s, allowSid); } finally { lock (Conns) Conns.Remove(id); s.Dispose(); Interlocked.Decrement(ref Live); slots.Release(); } });
            t.IsBackground = true; t.Start();
        }
    }

    static NamedPipeServerStream NewInstance(string pipe, int maxInstances)
    {
        bool first = Interlocked.Increment(ref Live) == 1; // no instance of ours exists: the name must be created anew, never joined
        IntPtr h = CreateNamedPipeW(pipe, PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | (first ? FILE_FLAG_FIRST_PIPE_INSTANCE : 0), PIPE_REJECT_REMOTE_CLIENTS, (uint)maxInstances, MaxPayload, MaxPayload, 0, ref Sa);
        if (h == INVALID) { Interlocked.Decrement(ref Live); throw new Refusal(first ? "PIPE.NAME_SQUATTED_OR_INVALID" : "PIPE.INSTANCE_FAILED"); }
        return new NamedPipeServerStream(PipeDirection.InOut, true, false, new SafePipeHandle(h, true));
    }

    static void Handle(uint id, NamedPipeServerStream s, string allowSid)
    {
        byte[] one = new byte[1]; int n = 0;
        using (var timer = new Timer(_ => { try { s.Disconnect(); } catch (Exception) { } }, null, HelloTimeoutMs, Timeout.Infinite)) { try { n = s.Read(one, 0, 1); } catch (Exception) { n = 0; } }
        if (n != 1 || one[0] != 0x01) { Audit(id, "PIPE.CLIENT_NO_HELLO"); return; }
        IntPtr h = s.SafePipeHandle.DangerousGetHandle(); IntPtr tok = IntPtr.Zero;
        if (!ImpersonateNamedPipeClient(h)) { Audit(id, "PIPE.IMPERSONATION_FAILED"); return; }
        try { if (!OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, true, out tok)) tok = IntPtr.Zero; }
        finally { if (!RevertToSelf()) Environment.FailFast("dh3-pipe-helper: RevertToSelf failed"); } // this thread never continues as the client
        if (tok == IntPtr.Zero) { Audit(id, "PIPE.CLIENT_TOKEN_UNREADABLE"); return; }
        string sid; try { sid = TokenUserSid(tok); } catch (Refusal) { Audit(id, "PIPE.CLIENT_TOKEN_UNREADABLE"); return; } finally { CloseHandle(tok); }
        uint cpid; if (!GetNamedPipeClientProcessId(h, out cpid)) cpid = 0;
        if (!string.Equals(sid, allowSid, StringComparison.Ordinal)) { Audit(id, "PIPE.CLIENT_NOT_ALLOWED"); return; }
        var c = new Conn { Pipe = s };
        lock (Conns) Conns[id] = c;
        var writer = new Thread(() => { try { foreach (byte[] b in c.Queue.GetConsumingEnumerable()) { s.Write(b, 0, b.Length); s.Flush(); } if (c.Ending) { s.WaitForPipeDrain(); } } catch (Exception) { } try { s.Disconnect(); } catch (Exception) { } });
        writer.IsBackground = true; writer.Start();
        Frame('O', id, Encoding.ASCII.GetBytes("{\"client_sid\":" + Str(sid) + ",\"client_pid\":" + cpid + "}"));
        byte[] buf = new byte[MaxPayload];
        for (;;) { int r; try { r = s.Read(buf, 0, buf.Length); } catch (Exception) { break; } if (r <= 0) break; byte[] p = new byte[r]; Buffer.BlockCopy(buf, 0, p, 0, r); Frame('D', id, p); }
        c.Queue.CompleteAdding(); writer.Join(10000);
        Frame('C', id, new byte[0]);
    }

    /** Node -> helper frames. Node ending stdin ends the service (the kernel closes every instance). */
    static void Downlink()
    {
        Stream inp = Console.OpenStandardInput(); byte[] hdr = new byte[HeaderBytes];
        for (;;)
        {
            if (!ReadExact(inp, hdr, HeaderBytes)) Environment.Exit(3);
            byte type = hdr[0]; uint id = BE32(hdr, 1); uint len = BE32(hdr, 5);
            if (len > MaxPayload) Fatal("PIPE.DOWNLINK_FRAME_TOO_LARGE");
            byte[] p = new byte[len]; if (!ReadExact(inp, p, (int)len)) Environment.Exit(3);
            Conn c; lock (Conns) { if (!Conns.TryGetValue(id, out c)) continue; }
            if (type == (byte)'D') { bool ok; try { ok = !c.Queue.IsAddingCompleted && c.Queue.TryAdd(p); } catch (InvalidOperationException) { ok = false; } if (!ok) Kill(c); } // bounded: a client that does not read is cut
            else if (type == (byte)'E') { c.Ending = true; try { c.Queue.CompleteAdding(); } catch (Exception) { } }
            else if (type == (byte)'K') Kill(c);
            else Fatal("PIPE.DOWNLINK_FRAME_UNKNOWN");
        }
    }
    static void Kill(Conn c) { try { c.Queue.CompleteAdding(); } catch (Exception) { } try { c.Pipe.Disconnect(); } catch (Exception) { } }
    static void Audit(uint id, string code) { Frame('A', id, Encoding.ASCII.GetBytes("{\"refused\":" + Str(code) + "}")); }
    static void Fatal(string code) { Frame('X', 0, Encoding.ASCII.GetBytes("{\"error\":" + Str(code) + "}")); Environment.Exit(2); }

    static void Frame(char type, uint id, byte[] payload)
    {
        byte[] h = new byte[HeaderBytes]; h[0] = (byte)type; PutBE32(h, 1, id); PutBE32(h, 5, (uint)payload.Length);
        lock (OutLock) { Out.Write(h, 0, h.Length); if (payload.Length > 0) Out.Write(payload, 0, payload.Length); Out.Flush(); }
    }
    static bool ReadExact(Stream s, byte[] b, int n) { int got = 0; while (got < n) { int r = s.Read(b, got, n - got); if (r <= 0) return false; got += r; } return true; }
    static uint BE32(byte[] b, int o) { return ((uint)b[o] << 24) | ((uint)b[o + 1] << 16) | ((uint)b[o + 2] << 8) | b[o + 3]; }
    static void PutBE32(byte[] b, int o, uint v) { b[o] = (byte)(v >> 24); b[o + 1] = (byte)(v >> 16); b[o + 2] = (byte)(v >> 8); b[o + 3] = (byte)v; }

    // ---------------------------------------------------------------- identity helpers
    /** THE owner and access list of every account-service pipe: `serve` sets exactly this, `connect` demands exactly this. */
    static string PipeSddl(string serviceSid, string allowSid) { return "O:" + serviceSid + "D:P(A;;0x0012008B;;;" + allowSid + ")(A;;FA;;;SY)(A;;FA;;;" + serviceSid + ")"; }
    /** The account that made the pipe behind this handle: its owner, as READ, when owner, protection and every entry of the access list are the expected ones. Refuses otherwise. */
    static string ProvenServerSid(IntPtr pipe, string expectSid, string selfSid)
    {
        IntPtr owner, group, dacl, sacl, sd;
        if (GetSecurityInfo(pipe, 6, 1 | 4, out owner, out group, out dacl, out sacl, out sd) != 0 || sd == IntPtr.Zero) throw new Refusal("PIPE.SERVER_SECURITY_UNREADABLE");
        RawSecurityDescriptor actual;
        try { byte[] b = new byte[GetSecurityDescriptorLength(sd)]; Marshal.Copy(sd, b, 0, b.Length); actual = new RawSecurityDescriptor(b, 0); }
        finally { LocalFree(sd); }
        if (actual.Owner == null || !string.Equals(actual.Owner.Value, expectSid, StringComparison.Ordinal)) throw new Refusal("PIPE.SERVER_NOT_EXPECTED_ACCOUNT");
        if ((actual.ControlFlags & ControlFlags.DiscretionaryAclProtected) == 0 || actual.DiscretionaryAcl == null) throw new Refusal("PIPE.SERVER_DACL_NOT_EXPECTED");
        List<string> found = Entries(actual.DiscretionaryAcl), want = Entries(new RawSecurityDescriptor(PipeSddl(expectSid, selfSid)).DiscretionaryAcl);
        if (found.Count != want.Count) throw new Refusal("PIPE.SERVER_DACL_NOT_EXPECTED");
        for (int i = 0; i < want.Count; i++) if (!string.Equals(found[i], want[i], StringComparison.Ordinal)) throw new Refusal("PIPE.SERVER_DACL_NOT_EXPECTED");
        return actual.Owner.Value;
    }
    /** Every entry as its exact bytes (kind, flags, rights and account in one), sorted: the order of allow entries has no meaning. */
    static List<string> Entries(RawAcl acl)
    {
        var all = new List<string>();
        foreach (GenericAce ace in acl) { byte[] b = new byte[ace.BinaryLength]; ace.GetBinaryForm(b, 0); all.Add(Convert.ToBase64String(b)); }
        all.Sort(StringComparer.Ordinal); return all;
    }
    static string ProcessSid(IntPtr process)
    {
        IntPtr token; if (!OpenProcessToken(process, TOKEN_QUERY, out token)) throw new Refusal("PIPE.TOKEN_UNREADABLE");
        try { return TokenUserSid(token); } finally { CloseHandle(token); }
    }
    static string TokenUserSid(IntPtr token)
    {
        int len; GetTokenInformation(token, 1 /* TokenUser */, IntPtr.Zero, 0, out len);
        if (len <= 0 || len > 4096) throw new Refusal("PIPE.TOKEN_UNREADABLE");
        IntPtr buf = Marshal.AllocHGlobal(len);
        try
        {
            if (!GetTokenInformation(token, 1, buf, len, out len)) throw new Refusal("PIPE.TOKEN_UNREADABLE");
            IntPtr s; if (!ConvertSidToStringSidW(Marshal.ReadIntPtr(buf), out s)) throw new Refusal("PIPE.SID_UNREADABLE");
            try { return Marshal.PtrToStringUni(s); } finally { LocalFree(s); }
        }
        finally { Marshal.FreeHGlobal(buf); }
    }
    static string PipeName(string s) { if (s == null || !PipeRe.IsMatch(s)) throw new Refusal("PIPE.NAME_INVALID"); return s; }
    static string Sid(string s) { if (s == null || !SidRe.IsMatch(s)) throw new Refusal("PIPE.SID_INVALID"); return s; }
    static int Bounded(string s, int min, int max) { int v; if (s == null || !Regex.IsMatch(s, "^[1-9][0-9]{0,8}$") || !int.TryParse(s, out v) || v < min || v > max) throw new Refusal("NATIVE.BAD_ARGUMENTS"); return v; }
    static string SelfSha256()
    {
        string self = Process.GetCurrentProcess().MainModule.FileName;
        using (var fs = new FileStream(self, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete))
        using (var sha = SHA256.Create()) { byte[] h = sha.ComputeHash(fs); var sb = new StringBuilder(64); foreach (byte b in h) sb.Append(b.ToString("x2")); return sb.ToString(); }
    }
    static string Str(string s)
    {
        var sb = new StringBuilder("\"");
        foreach (char c in s) { if (c == '"') sb.Append("\\\""); else if (c == '\\') sb.Append("\\\\"); else if (c < 0x20 || c > 0x7e) sb.Append("\\u").Append(((int)c).ToString("x4")); else sb.Append(c); }
        return sb.Append('"').ToString();
    }
    static void Line(string json) { byte[] b = Encoding.ASCII.GetBytes(json + "\n"); lock (OutLock) { Out.Write(b, 0, b.Length); Out.Flush(); } }
}
