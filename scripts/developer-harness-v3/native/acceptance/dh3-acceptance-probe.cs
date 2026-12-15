// Developer Harness V3 (V3 activation, section 4) - ACCEPTANCE-ONLY probe for the local Windows acceptance of the native helpers (native/acceptance-windows.mjs).
// It is never part of the controller, never pinned and never run by any registered test. Modes (stdout: one JSON object per line):
//   breakaway <abs exe>  try CreateProcessW(<exe>, CREATE_BREAKAWAY_FROM_JOB): inside a job without BREAKAWAY_OK the kernel must refuse (ERROR_ACCESS_DENIED);
//                        a child that DID escape is terminated at once and reported.
//   hold-mutex <name>    open an existing named mutex (SYNCHRONIZE only, never waits on it) and keep the handle until stdin ends: this keeps the kernel object
//                        alive so an unclean holder death is observable as WAIT_ABANDONED by the next acquirer.
using System;
using System.Runtime.InteropServices;
using System.Text;

static class Dh3AcceptanceProbe
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO { public int cb; public string lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
    [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr OpenMutexW(uint access, bool inherit, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();

    static int Main(string[] args)
    {
        if (args.Length == 2 && args[0] == "breakaway")
        {
            // the created child (if any) is LEFT RUNNING (`<exe> -e setInterval`) so the acceptance can measure whether terminate_job of the OUTER job still reaches it
            // (a nested inner job that allows breakaway versus the outer job that denies it); the acceptance script kills it if it survived.
            bool inJob; IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inJob);
            var si = new STARTUPINFO { cb = Marshal.SizeOf(typeof(STARTUPINFO)) }; PROCESS_INFORMATION pi;
            bool ok = CreateProcessW(args[1], new StringBuilder("\"" + args[1] + "\" -e \"setInterval(()=>{},1000)\""), IntPtr.Zero, IntPtr.Zero, false, 0x01000000 /* CREATE_BREAKAWAY_FROM_JOB */ | 0x08000000 /* CREATE_NO_WINDOW */, IntPtr.Zero, null, ref si, out pi);
            int e = Marshal.GetLastWin32Error();
            if (ok) { bool childInJob; IsProcessInJob(pi.hProcess, IntPtr.Zero, out childInJob); CloseHandle(pi.hThread); CloseHandle(pi.hProcess); Console.Out.Write("{\"in_job\":" + (inJob ? "true" : "false") + ",\"breakaway\":\"created\",\"pid\":" + pi.dwProcessId + ",\"child_in_some_job\":" + (childInJob ? "true" : "false") + "}\n"); }
            else Console.Out.Write("{\"in_job\":" + (inJob ? "true" : "false") + ",\"breakaway\":\"refused\",\"error\":" + e + "}\n");
            Console.Out.Flush(); return 0;
        }
        if (args.Length == 2 && args[0] == "hold-mutex")
        {
            IntPtr m = OpenMutexW(0x00100000 /* SYNCHRONIZE */, false, args[1]); int e = Marshal.GetLastWin32Error();
            Console.Out.Write(m == IntPtr.Zero ? "{\"held\":false,\"error\":" + e + "}\n" : "{\"held\":true}\n"); Console.Out.Flush();
            if (m == IntPtr.Zero) return 2;
            Console.In.ReadToEnd(); CloseHandle(m); return 0;
        }
        Console.Out.Write("{\"error\":\"BAD_ARGUMENTS\"}\n"); return 2;
    }
}
