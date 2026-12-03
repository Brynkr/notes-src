// notes-hotkeys.exe: system-wide hotkeys for the music player (they work while
// another program has the focus). Started by the server (server/hotkeys.ts),
// no window. Keep to C# 5 (the compiler that ships with Windows).
//
// stdin, one line each:  keys <id>:<mods>:<vk>[:r],...   (the whole list; "keys" alone = none)
//   mods: RegisterHotKey's MOD_ALT 1, MOD_CONTROL 2, MOD_SHIFT 4, MOD_WIN 8.
//   ":r" lets the key repeat while held (volume); otherwise a held key fires once.
// stdout, one line each:  ok <id> | taken <id> (another program has that key) | press <id>
// Closing stdin (the server stopped) ends it.

using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class NotesHotkeys
{
    [StructLayout(LayoutKind.Sequential)]
    struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public POINT pt; }

    [DllImport("user32.dll", SetLastError = true)] static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
    [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr hWnd, int id);
    [DllImport("user32.dll")] static extern int GetMessage(out MSG msg, IntPtr hWnd, uint min, uint max);
    [DllImport("user32.dll")] static extern bool PeekMessage(out MSG msg, IntPtr hWnd, uint min, uint max, uint remove);
    [DllImport("user32.dll")] static extern bool PostThreadMessage(uint threadId, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

    const uint WM_HOTKEY = 0x0312;
    const uint WM_APP = 0x8000;
    const uint WM_QUIT = 0x0012;
    const uint MOD_NOREPEAT = 0x4000;

    static readonly Queue<string> lines = new Queue<string>();
    static readonly List<int> registered = new List<int>();
    static TextWriter output;

    static void Say(string s)
    {
        output.WriteLine(s);
        output.Flush();
    }

    static int Main()
    {
        output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
        uint main = GetCurrentThreadId();
        MSG msg;
        PeekMessage(out msg, IntPtr.Zero, 0, 0, 0); // make this thread's message queue before the reader posts to it

        var reader = new Thread(() =>
        {
            var input = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
            string line;
            while ((line = input.ReadLine()) != null)
            {
                lock (lines) lines.Enqueue(line);
                PostThreadMessage(main, WM_APP, IntPtr.Zero, IntPtr.Zero);
            }
            PostThreadMessage(main, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
        });
        reader.IsBackground = true;
        reader.Start();

        // Hotkeys belong to the thread that registered them: everything happens here.
        while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
        {
            if (msg.message == WM_HOTKEY) Say("press " + msg.wParam.ToInt64());
            else if (msg.message == WM_APP)
            {
                while (true)
                {
                    string next;
                    lock (lines)
                    {
                        if (lines.Count == 0) break;
                        next = lines.Dequeue();
                    }
                    Apply(next);
                }
            }
        }
        foreach (int id in registered) UnregisterHotKey(IntPtr.Zero, id);
        return 0;
    }

    static void Apply(string line)
    {
        line = line.Trim();
        if (line != "keys" && !line.StartsWith("keys ")) return;
        foreach (int id in registered) UnregisterHotKey(IntPtr.Zero, id);
        registered.Clear();
        string list = line.Length > 5 ? line.Substring(5) : "";
        foreach (string item in list.Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries))
        {
            string[] p = item.Split(':');
            int id;
            uint mods, vk;
            if (p.Length < 3 || !int.TryParse(p[0], out id) || !uint.TryParse(p[1], out mods) || !uint.TryParse(p[2], out vk)) continue;
            bool repeat = p.Length > 3 && p[3] == "r";
            if (RegisterHotKey(IntPtr.Zero, id, mods | (repeat ? 0 : MOD_NOREPEAT), vk))
            {
                registered.Add(id);
                Say("ok " + id);
            }
            else Say("taken " + id);
        }
    }
}
