// notes-pty.exe: runs one command in a Windows pseudo console (ConPTY,
// Windows 10 1809+) for Notes' terminal panel. Keep to C# 5 (the compiler
// that ships with Windows).
//
//   notes-pty.exe <cols> <rows> <command line>
//
// stdin carries framed messages from the server: one byte kind, a 4-byte
// big-endian length, then the payload. "d" = keyboard input (UTF-8), "r" =
// "cols,rows". stdout is the console's output (UTF-8 with VT sequences). The
// exit code is the command's. Closing stdin ends the command.

using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

static class NotesPty
{
    [StructLayout(LayoutKind.Sequential)]
    struct COORD { public short X; public short Y; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb;
        public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

    const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    const int STARTF_USESTDHANDLES = 0x00000100;
    static readonly IntPtr PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = (IntPtr)0x00020016;

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write, IntPtr attrs, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern int CreatePseudoConsole(COORD size, SafeFileHandle input, SafeFileHandle output, uint flags, out IntPtr pc);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern int ResizePseudoConsole(IntPtr pc, COORD size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern void ClosePseudoConsole(IntPtr pc);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr value, IntPtr size, IntPtr prev, IntPtr retSize);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr h, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr h);

    static IntPtr console = IntPtr.Zero;
    static readonly object consoleLock = new object();

    static COORD Size(int cols, int rows)
    {
        COORD c;
        c.X = (short)Math.Max(1, Math.Min(cols, 1000));
        c.Y = (short)Math.Max(1, Math.Min(rows, 500));
        return c;
    }

    static int Main(string[] args)
    {
        int cols, rows;
        if (args.Length != 3 || !int.TryParse(args[0], out cols) || !int.TryParse(args[1], out rows))
        {
            Console.Error.WriteLine("usage: notes-pty <cols> <rows> <command line>");
            return 2;
        }
        try { return Run(cols, rows, args[2]); }
        catch (Exception e)
        {
            Console.Error.WriteLine("notes-pty: " + e.Message);
            return 1;
        }
    }

    static int Run(int cols, int rows, string commandLine)
    {
        SafeFileHandle inRead, inWrite, outRead, outWrite;
        if (!CreatePipe(out inRead, out inWrite, IntPtr.Zero, 0) || !CreatePipe(out outRead, out outWrite, IntPtr.Zero, 0))
            throw new Win32Exception();
        int hr = CreatePseudoConsole(Size(cols, rows), inRead, outWrite, 0, out console);
        if (hr != 0) throw new Win32Exception(hr, "this version of Windows has no pseudo console (Windows 10 1809 or later is needed)");
        // The console owns its ends now.
        inRead.Dispose();
        outWrite.Dispose();

        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
        IntPtr list = Marshal.AllocHGlobal(size);
        if (!InitializeProcThreadAttributeList(list, 1, 0, ref size)) throw new Win32Exception();
        if (!UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, console, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero))
            throw new Win32Exception();

        STARTUPINFOEX si = new STARTUPINFOEX();
        si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
        // Our own stdin/stdout are pipes to the server: without this the
        // command would inherit them instead of talking to the pseudo console.
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.lpAttributeList = list;
        PROCESS_INFORMATION pi;
        if (!CreateProcessW(null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, false,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT, IntPtr.Zero, null, ref si, out pi))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "couldn't start " + commandLine);
        CloseHandle(pi.hThread);

        Stream stdout = Console.OpenStandardOutput();
        Thread pump = new Thread(delegate ()
        {
            using (FileStream from = new FileStream(outRead, FileAccess.Read, 1))
            {
                byte[] buf = new byte[16384];
                int n;
                try
                {
                    while ((n = from.Read(buf, 0, buf.Length)) > 0)
                    {
                        stdout.Write(buf, 0, n);
                        stdout.Flush();
                    }
                }
                catch (IOException) { }
            }
        });
        pump.IsBackground = true;
        pump.Start();

        IntPtr process = pi.hProcess;
        Thread input = new Thread(delegate ()
        {
            FileStream to = new FileStream(inWrite, FileAccess.Write, 1);
            Stream stdin = Console.OpenStandardInput();
            byte[] head = new byte[5];
            try
            {
                while (ReadFull(stdin, head, 5))
                {
                    int len = (head[1] << 24) | (head[2] << 16) | (head[3] << 8) | head[4];
                    if (len < 0 || len > 16 * 1024 * 1024) break;
                    byte[] body = new byte[len];
                    if (!ReadFull(stdin, body, len)) break;
                    if (head[0] == (byte)'d')
                    {
                        to.Write(body, 0, len);
                        to.Flush();
                    }
                    else if (head[0] == (byte)'r')
                    {
                        string[] cr = Encoding.UTF8.GetString(body).Split(',');
                        int c, r;
                        if (cr.Length == 2 && int.TryParse(cr[0], out c) && int.TryParse(cr[1], out r))
                            lock (consoleLock) { if (console != IntPtr.Zero) ResizePseudoConsole(console, Size(c, r)); }
                    }
                }
            }
            catch (IOException) { }
            // The server closed our input: the terminal was closed.
            TerminateProcess(process, 1);
        });
        input.IsBackground = true;
        input.Start();

        WaitForSingleObject(process, 0xFFFFFFFF);
        uint code;
        GetExitCodeProcess(process, out code);
        CloseHandle(process);
        // Closing the console ends its output pipe, so the pump finishes.
        lock (consoleLock) { ClosePseudoConsole(console); console = IntPtr.Zero; }
        pump.Join(2000);
        DeleteProcThreadAttributeList(list);
        Marshal.FreeHGlobal(list);
        return (int)code;
    }

    static bool ReadFull(Stream s, byte[] buf, int len)
    {
        int got = 0;
        while (got < len)
        {
            int n = s.Read(buf, got, len - got);
            if (n <= 0) return false;
            got += n;
        }
        return true;
    }
}
