// Notes' own window on Windows: a WinForms window showing the local Notes
// server in WebView2 (the web engine that ships with Windows). It is its own
// program, so it has its own taskbar button and can be pinned.
//
//   Notes.exe              start the server if needed (window.cfg says how), show the window
//   Notes.exe <url>        show the window for a server that is already running
//   Notes.exe --check      exit 0 if the WebView2 Runtime is installed
//
// window.cfg, beside the exe (key=value; relative paths are relative to it):
//   program=C:\Program Files\nodejs\node.exe
//   arguments="C:\...\server.js" launch --no-window
//   data=...               optional: where the window keeps its own files
//
// Built by scripts/build-window.mjs with the C# 5 compiler in Windows.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("Notes")]
[assembly: AssemblyProduct("Notes")]
[assembly: AssemblyDescription("Notes")]

namespace NotesApp
{
    static class Program
    {
        static readonly string Here = AppDomain.CurrentDomain.BaseDirectory;

        [STAThread]
        static int Main(string[] args)
        {
            if (args.Length == 1 && args[0] == "--check") return RuntimeInstalled() ? 0 : 3;

            Uri url = null;
            if (args.Length == 1 && !(Uri.TryCreate(args[0], UriKind.Absolute, out url) && url.Scheme == "http" && url.IsLoopback))
            {
                Fail("Usage: Notes.exe [http://localhost:port/]");
                return 2;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Dictionary<string, string> cfg = ReadConfig();

            bool first;
            using (Mutex mutex = new Mutex(true, "Local\\NotesWindow." + Hash(Application.ExecutablePath), out first))
            {
                if (!first)
                {
                    // One window: bring it to the front, and make sure its server is up.
                    ActivateOther();
                    if (url == null) try { StartServer(cfg); } catch (Exception err) { Fail(err.Message); return 1; }
                    return 0;
                }
                if (!RuntimeInstalled())
                {
                    // "launch" without --no-window opens a browser instead.
                    if (url == null && cfg.ContainsKey("program"))
                    {
                        Run(cfg, Value(cfg, "arguments").Replace("--no-window", ""));
                        return 0;
                    }
                    Fail("The Microsoft Edge WebView2 Runtime isn't installed.");
                    return 3;
                }
                Application.Run(new NotesForm(url, cfg, DataFolder(cfg)));
                GC.KeepAlive(mutex);
            }
            return 0;
        }

        static bool RuntimeInstalled()
        {
            try { return !string.IsNullOrEmpty(CoreWebView2Environment.GetAvailableBrowserVersionString()); }
            catch (Exception) { return false; }
        }

        static Dictionary<string, string> ReadConfig()
        {
            Dictionary<string, string> cfg = new Dictionary<string, string>();
            string file = Path.Combine(Here, "window.cfg");
            if (!File.Exists(file)) return cfg;
            foreach (string line in File.ReadAllLines(file, Encoding.UTF8))
            {
                int eq = line.IndexOf('=');
                if (eq > 0) cfg[line.Substring(0, eq).Trim()] = line.Substring(eq + 1).Trim();
            }
            return cfg;
        }

        static string Value(Dictionary<string, string> cfg, string key)
        {
            string v;
            return cfg.TryGetValue(key, out v) ? v : "";
        }

        static string Resolve(string p)
        {
            return Path.IsPathRooted(p) ? p : Path.GetFullPath(Path.Combine(Here, p));
        }

        static string DataFolder(Dictionary<string, string> cfg)
        {
            if (Value(cfg, "data") != "") return Resolve(Value(cfg, "data"));
            string dir = Environment.GetEnvironmentVariable("NOTES_APP_DATA_DIR");
            if (string.IsNullOrEmpty(dir))
                dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "notes-app");
            return Path.Combine(dir, "webview");
        }

        static Process Run(Dictionary<string, string> cfg, string arguments)
        {
            ProcessStartInfo info = new ProcessStartInfo(Resolve(Value(cfg, "program")), arguments);
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.WorkingDirectory = Here;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            info.StandardOutputEncoding = Encoding.UTF8;
            info.StandardErrorEncoding = Encoding.UTF8;
            return Process.Start(info);
        }

        /// Runs "launch --no-window", which starts the server if needed and prints its address.
        public static Uri StartServer(Dictionary<string, string> cfg)
        {
            if (Value(cfg, "program") == "")
                throw new InvalidOperationException("Notes doesn't know how to start its server (window.cfg is missing). Install Notes again.");
            using (Process p = Run(cfg, Value(cfg, "arguments")))
            {
                StringBuilder output = new StringBuilder();
                StringBuilder errors = new StringBuilder();
                p.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) lock (output) output.AppendLine(e.Data); };
                p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) lock (errors) errors.AppendLine(e.Data); };
                p.BeginOutputReadLine();
                p.BeginErrorReadLine();
                if (!p.WaitForExit(60000)) throw new TimeoutException("Notes took too long to start.");
                for (int i = 0; i < 40; i++)
                {
                    string text;
                    lock (output) text = output.ToString();
                    Match m = Regex.Match(text, @"http://localhost:\d+/");
                    if (p.ExitCode == 0 && m.Success) return new Uri(m.Value);
                    Thread.Sleep(50);
                }
                string why;
                lock (errors) why = errors.ToString().Trim();
                throw new InvalidOperationException(why != "" ? why : "Notes didn't start.");
            }
        }

        public static void Fail(string message)
        {
            MessageBox.Show(message, "Notes", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }

        [DllImport("user32.dll")]
        static extern bool SetForegroundWindow(IntPtr window);
        [DllImport("user32.dll")]
        static extern bool ShowWindowAsync(IntPtr window, int command);
        [DllImport("user32.dll")]
        static extern bool IsIconic(IntPtr window);

        static void ActivateOther()
        {
            Process me = Process.GetCurrentProcess();
            foreach (Process p in Process.GetProcessesByName(me.ProcessName))
            {
                try
                {
                    if (p.Id == me.Id || p.MainWindowHandle == IntPtr.Zero) continue;
                    if (!string.Equals(p.MainModule.FileName, Application.ExecutablePath, StringComparison.OrdinalIgnoreCase)) continue;
                    if (IsIconic(p.MainWindowHandle)) ShowWindowAsync(p.MainWindowHandle, 9 /* restore */);
                    SetForegroundWindow(p.MainWindowHandle);
                }
                catch (Exception) { /* a process we can't look into isn't ours */ }
            }
        }

        static string Hash(string text)
        {
            using (SHA256 sha = SHA256.Create())
                return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(text.ToLowerInvariant())), 0, 8).Replace("-", "");
        }
    }

    class NotesForm : Form
    {
        readonly Dictionary<string, string> cfg;
        readonly string data;
        readonly WebView2 view = new WebView2();
        readonly Label starting = new Label();
        Uri url;
        bool loaded;   // the app's page is showing, so closing must let it save first
        bool leaving;  // closing: waiting for the page to unload
        bool done;     // safe to close

        public NotesForm(Uri url, Dictionary<string, string> cfg, string data)
        {
            this.url = url;
            this.cfg = cfg;
            this.data = data;
            Text = "Notes " + BuildLabel();
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            RestorePlacement();
            starting.Text = "Starting Notes\u2026";
            starting.Dock = DockStyle.Fill;
            starting.TextAlign = ContentAlignment.MiddleCenter;
            view.Dock = DockStyle.Fill;
            Controls.Add(starting);
            Controls.Add(view);
            view.Visible = false;
        }

        protected override async void OnShown(EventArgs e)
        {
            base.OnShown(e);
            try
            {
                if (url == null) url = await Task.Run(() => Program.StartServer(cfg));
                Directory.CreateDirectory(data);
                CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, data, null);
                await view.EnsureCoreWebView2Async(env);
                Setup(view.CoreWebView2);
                view.CoreWebView2.Navigate(url.AbsoluteUri);
            }
            catch (Exception err)
            {
                if (IsDisposed) return;
                Program.Fail(err.Message);
                done = true;
                Close();
            }
        }

        // "0.4.2+9 54e4443": which build this window is (set when it was compiled).
        static string BuildLabel()
        {
            try { return FileVersionInfo.GetVersionInfo(Application.ExecutablePath).ProductVersion; }
            catch (Exception) { return ""; }
        }

        void Setup(CoreWebView2 core)
        {
            core.Settings.IsStatusBarEnabled = false;
            // The app's shortcuts (Ctrl+P, Ctrl+N...) must not open browser features.
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            view.KeyDown += OnKey;

            // Never leave Notes inside this window; other sites open in the browser.
            core.NavigationStarting += delegate(object s, CoreWebView2NavigationStartingEventArgs e)
            {
                if (e.Uri == "about:blank" || SameOrigin(e.Uri)) return;
                e.Cancel = true;
                OpenOutside(e.Uri);
            };
            core.NewWindowRequested += delegate(object s, CoreWebView2NewWindowRequestedEventArgs e)
            {
                // Notes' own windows (the popped-out terminal) open as WebView2 windows.
                if (SameOrigin(e.Uri)) return;
                e.Handled = true;
                OpenOutside(e.Uri);
            };
            core.WindowCloseRequested += delegate { Close(); };
            // The page asks for native things by name: "pickFolder:<id>" (IDE -> Add folder) answers
            // with one path; "pickFolders:<id>" (Music -> Add folder) with a list of them;
            // "setIcon:<name>" (Appearance -> App icon) takes the server's /icons/<name>.ico, no answer.
            core.WebMessageReceived += delegate(object s, CoreWebView2WebMessageReceivedEventArgs e)
            {
                if (!SameOrigin(e.Source)) return;
                string message;
                try { message = e.TryGetWebMessageAsString(); }
                catch (ArgumentException) { return; }
                Match icon = Regex.Match(message ?? "", "^setIcon:([a-z]{1,20}(?:-hue[0-9]{1,3})?)$");
                if (icon.Success)
                {
                    SetAppIcon(icon.Groups[1].Value);
                    return;
                }
                Match m = Regex.Match(message ?? "", "^pickFolder(s?):([A-Za-z0-9]{1,32})$");
                if (!m.Success) return;
                string id = m.Groups[2].Value;
                if (m.Groups[1].Value == "s")
                {
                    List<string> many = FolderDialog.PickMany(Handle);
                    string list = "null";
                    if (many != null)
                    {
                        List<string> parts = new List<string>();
                        foreach (string f in many) parts.Add(JsonString(f));
                        list = "[" + string.Join(",", parts) + "]";
                    }
                    core.PostWebMessageAsJson("{\"type\":\"pickedFolder\",\"id\":\"" + id + "\",\"path\":" + list + "}");
                    return;
                }
                string picked = PickFolder();
                core.PostWebMessageAsJson("{\"type\":\"pickedFolder\",\"id\":\"" + id + "\",\"path\":" + JsonString(picked) + "}");
            };
            core.ProcessFailed += delegate(object s, CoreWebView2ProcessFailedEventArgs e)
            {
                loaded = false;
                if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited) core.Reload();
            };
            core.NavigationCompleted += delegate(object s, CoreWebView2NavigationCompletedEventArgs e)
            {
                if (leaving)
                {
                    leaving = false;
                    if (core.Source != "about:blank") return; // the page asked to stay
                    // A moment for the last save to leave, then close.
                    System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
                    timer.Interval = 500;
                    timer.Tick += delegate { timer.Dispose(); done = true; Close(); };
                    timer.Start();
                    return;
                }
                loaded = e.IsSuccess;
                starting.Visible = false; // it sits above the page, so it must go
                view.Visible = true;
                view.Focus();
            };
        }

        /// The window's (and its taskbar button's) icon, from the server; a failure keeps the one it has.
        async void SetAppIcon(string name)
        {
            try
            {
                byte[] bytes;
                using (System.Net.WebClient web = new System.Net.WebClient())
                    bytes = await web.DownloadDataTaskAsync(new Uri(url, "/icons/" + name + ".ico"));
                Icon = new Icon(new MemoryStream(bytes));
            }
            catch (Exception)
            {
                /* keep the icon it has */
            }
        }

        string PickFolder()
        {
            using (FolderBrowserDialog dialog = new FolderBrowserDialog())
            {
                dialog.Description = "Choose a project folder to show in Notes (it isn't synced).";
                dialog.ShowNewFolderButton = true;
                return dialog.ShowDialog(this) == DialogResult.OK ? dialog.SelectedPath : null;
            }
        }

        static string JsonString(string value)
        {
            if (value == null) return "null";
            StringBuilder b = new StringBuilder("\"");
            foreach (char c in value)
            {
                if (c == '"' || c == '\\') b.Append('\\').Append(c);
                else if (c < ' ') b.Append("\\u").Append(((int)c).ToString("x4"));
                else b.Append(c);
            }
            return b.Append('"').ToString();
        }

        bool SameOrigin(string address)
        {
            Uri other;
            return Uri.TryCreate(address, UriKind.Absolute, out other)
                && other.GetLeftPart(UriPartial.Authority) == url.GetLeftPart(UriPartial.Authority);
        }

        static void OpenOutside(string address)
        {
            Uri uri;
            if (!Uri.TryCreate(address, UriKind.Absolute, out uri)) return;
            if (uri.Scheme != "http" && uri.Scheme != "https" && uri.Scheme != "mailto") return;
            try { Process.Start(uri.AbsoluteUri); }
            catch (Exception err) { Program.Fail("Couldn't open " + address + ": " + err.Message); }
        }

        void OnKey(object sender, KeyEventArgs e)
        {
            if (e.KeyData == (Keys.Control | Keys.W) || e.KeyData == (Keys.Control | Keys.Q))
            {
                e.Handled = true;
                BeginInvoke(new Action(Close));
            }
            else if (e.KeyData == Keys.F5 || e.KeyData == (Keys.Control | Keys.R))
            {
                e.Handled = true;
                view.CoreWebView2.Reload();
            }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!done && loaded && e.CloseReason != CloseReason.WindowsShutDown)
            {
                // Leaving the page runs its "beforeunload", which saves unsaved text.
                e.Cancel = true;
                if (!leaving)
                {
                    leaving = true;
                    view.CoreWebView2.Navigate("about:blank");
                }
                return;
            }
            SavePlacement();
            base.OnFormClosing(e);
        }

        // --- window size and position ------------------------------------------

        string PlacementFile { get { return Path.Combine(data, "window.txt"); } }

        void RestorePlacement()
        {
            Size = new Size(1280, 860);
            StartPosition = FormStartPosition.CenterScreen;
            try
            {
                string[] p = File.ReadAllText(PlacementFile).Split(',');
                Rectangle r = new Rectangle(int.Parse(p[0]), int.Parse(p[1]), int.Parse(p[2]), int.Parse(p[3]));
                foreach (Screen screen in Screen.AllScreens)
                {
                    if (!screen.WorkingArea.IntersectsWith(r)) continue; // that monitor has gone
                    StartPosition = FormStartPosition.Manual;
                    Bounds = r;
                    break;
                }
                if (p[4] == "max") WindowState = FormWindowState.Maximized;
            }
            catch (Exception) { /* first run */ }
        }

        void SavePlacement()
        {
            try
            {
                Rectangle r = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
                Directory.CreateDirectory(data);
                File.WriteAllText(PlacementFile, string.Join(",", new string[] {
                    r.X.ToString(), r.Y.ToString(), r.Width.ToString(), r.Height.ToString(),
                    WindowState == FormWindowState.Maximized ? "max" : "normal" }));
            }
            catch (Exception) { /* not worth bothering anyone about */ }
        }
    }
    // Windows' own folder chooser (the Explorer-style one), with several folders at once:
    // IFileOpenDialog with FOS_PICKFOLDERS | FOS_ALLOWMULTISELECT. FolderBrowserDialog can only pick one.
    static class FolderDialog
    {
        const uint FOS_PICKFOLDERS = 0x20, FOS_FORCEFILESYSTEM = 0x40, FOS_ALLOWMULTISELECT = 0x200, FOS_PATHMUSTEXIST = 0x800;
        const uint SIGDN_FILESYSPATH = 0x80058000;
        const int ERROR_CANCELLED_HR = unchecked((int)0x800704C7);

        /// The chosen folders' full paths; null when cancelled.
        public static List<string> PickMany(IntPtr owner)
        {
            IFileOpenDialog dialog = (IFileOpenDialog)new FileOpenDialogCom();
            try
            {
                uint options;
                dialog.GetOptions(out options);
                dialog.SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_ALLOWMULTISELECT | FOS_PATHMUSTEXIST);
                dialog.SetTitle("Add music folders (Ctrl+click to choose several)");
                dialog.SetOkButtonLabel("Add folders");
                int hr = dialog.Show(owner);
                if (hr == ERROR_CANCELLED_HR) return null;
                Marshal.ThrowExceptionForHR(hr);
                IShellItemArray items;
                dialog.GetResults(out items);
                uint count;
                items.GetCount(out count);
                List<string> paths = new List<string>();
                for (uint i = 0; i < count; i++)
                {
                    IShellItem item;
                    items.GetItemAt(i, out item);
                    IntPtr name;
                    item.GetDisplayName(SIGDN_FILESYSPATH, out name);
                    try { paths.Add(Marshal.PtrToStringUni(name)); }
                    finally { Marshal.FreeCoTaskMem(name); }
                }
                return paths;
            }
            finally
            {
                Marshal.ReleaseComObject(dialog);
            }
        }

        [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
        class FileOpenDialogCom { }

        // Methods in vtable order: IModalWindow, IFileDialog, then IFileOpenDialog's own.
        [ComImport, Guid("d57c7288-d4ad-4768-be02-9d969532d960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IFileOpenDialog
        {
            [PreserveSig] int Show(IntPtr parent);
            void SetFileTypes(uint count, IntPtr filterSpec);
            void SetFileTypeIndex(uint index);
            void GetFileTypeIndex(out uint index);
            void Advise(IntPtr events, out uint cookie);
            void Unadvise(uint cookie);
            void SetOptions(uint options);
            void GetOptions(out uint options);
            void SetDefaultFolder(IShellItem item);
            void SetFolder(IShellItem item);
            void GetFolder(out IShellItem item);
            void GetCurrentSelection(out IShellItem item);
            void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
            void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
            void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
            void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string text);
            void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
            void GetResult(out IShellItem item);
            void AddPlace(IShellItem item, int where);
            void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string extension);
            void Close(int hr);
            void SetClientGuid(ref Guid guid);
            void ClearClientData();
            void SetFilter(IntPtr filter);
            void GetResults(out IShellItemArray items);
            void GetSelectedItems(out IShellItemArray items);
        }

        [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IShellItem
        {
            void BindToHandler(IntPtr bindCtx, ref Guid handler, ref Guid iid, out IntPtr result);
            void GetParent(out IShellItem parent);
            void GetDisplayName(uint form, out IntPtr name);
            void GetAttributes(uint mask, out uint attributes);
            void Compare(IShellItem other, uint hint, out int order);
        }

        [ComImport, Guid("B63EA76D-1F85-456F-A19C-48159EFA858B"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IShellItemArray
        {
            void BindToHandler(IntPtr bindCtx, ref Guid handler, ref Guid iid, out IntPtr result);
            void GetPropertyStore(int flags, ref Guid iid, out IntPtr result);
            void GetPropertyDescriptionList(IntPtr keyType, ref Guid iid, out IntPtr result);
            void GetAttributes(int flags, uint mask, out uint attributes);
            void GetCount(out uint count);
            void GetItemAt(uint index, out IShellItem item);
            void EnumItems(out IntPtr items);
        }
    }
}
