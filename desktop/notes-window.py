"""Notes' own window on Linux: a GTK window showing the local Notes server.

    python3 notes-window.py http://localhost:4747/
    python3 notes-window.py --check      exit 0 if the libraries are installed

Uses the system's GTK 3 and WebKitGTK (Ubuntu: python3-gi, gir1.2-gtk-3.0,
gir1.2-webkit2-4.1). No web browser is involved; links to other sites open in
the default browser. Opening Notes again brings this window to the front.
"""

import base64
import faulthandler
import json
import os
import re
import signal
import sys
import time
import threading
import traceback
import urllib.request
from urllib.parse import urlsplit

try:
    import gi

    gi.require_version("Gtk", "3.0")
    gi.require_version("Gdk", "3.0")
    gi.require_version("GdkPixbuf", "2.0")
    try:
        gi.require_version("WebKit2", "4.1")
    except ValueError:
        gi.require_version("WebKit2", "4.0")  # older distributions
    from gi.repository import Gdk, GdkPixbuf, Gio, GLib, Gtk, WebKit2
except (ImportError, ValueError) as err:
    print(f"notes-window: {err}", file=sys.stderr)
    sys.exit(3)
try:  # GLib 2.80 moved it; the old name warns on every start
    gi.require_version("GLibUnix", "2.0")
    from gi.repository import GLibUnix

    signal_add = GLibUnix.signal_add
except (ImportError, ValueError):
    signal_add = GLib.unix_signal_add

# Matches notes-app.desktop, so the dock shows one "Notes" with its icon.
NAME = "notes-app"
HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(GLib.get_user_data_dir(), NAME, "webview")
CACHE = os.path.join(GLib.get_user_cache_dir(), NAME)
STATE = os.path.join(DATA, "window.json")
# The server's event log (server/log.ts): the window's start, exit and crashes go there too.
LOG = os.path.join(os.environ.get("NOTES_APP_DATA_DIR") or os.path.join(GLib.get_user_data_dir(), NAME), "logs", "notes.log")
LOG_MAX = 2_000_000


def log(message):
    """One timestamped line in the event log; best effort, like the server's."""
    try:
        os.makedirs(os.path.dirname(LOG), exist_ok=True)
        try:
            if os.path.getsize(LOG) > LOG_MAX:
                os.replace(LOG, LOG + ".1")
        except OSError:
            pass
        now = time.time()
        stamp = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(now)) + f".{int(now % 1 * 1000):03d}"
        offset = time.strftime("%z", time.localtime(now))  # +1300
        stamp += f"{offset[:3]}:{offset[3:]}"
        text = str(message).replace("\n", "\n    ")
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(f"{stamp} [window] {text}\n")
    except OSError:
        pass


def log_crash(kind, value, tb):
    log("CRASH: " + "".join(traceback.format_exception(kind, value, tb)).rstrip())
    sys.__excepthook__(kind, value, tb)


# GTK, GLib and WebKit report fatal errors (a lost Wayland connection, an abort) on stderr and
# exit without Python seeing it, and the server starts this window with stderr discarded. So
# stderr goes to a file beside the event log, faulthandler adds a traceback on a native crash,
# and a marker file lets the next start say that the last window ended without its "exit" line.
STDERR_LOG = os.path.join(os.path.dirname(LOG), "window-stderr.log")
STDERR_MAX = 1_000_000
stderr_file = None  # kept open for the life of the process


def capture_stderr():
    global stderr_file
    try:
        os.makedirs(os.path.dirname(STDERR_LOG), exist_ok=True)
        try:
            if os.path.getsize(STDERR_LOG) > STDERR_MAX:
                os.replace(STDERR_LOG, STDERR_LOG + ".1")
        except OSError:
            pass
        stderr_file = open(STDERR_LOG, "a", encoding="utf-8", buffering=1)
        stderr_file.write(f"--- {time.strftime('%Y-%m-%dT%H:%M:%S')} window pid {os.getpid()}\n")
        os.dup2(stderr_file.fileno(), 2)
        sys.stderr = stderr_file
        faulthandler.enable(stderr_file)
    except OSError:
        pass


def marker_path(url):
    return os.path.join(os.path.dirname(LOG), f"window-{urlsplit(url).port or 80}.running")


def check_last_exit(marker):
    """The last window for this port left its marker: it was killed or crashed. Say so, with its stderr."""
    try:
        with open(marker, encoding="utf-8") as f:
            pid = int(f.read().strip() or 0)
    except (OSError, ValueError):
        return
    try:
        os.kill(pid, 0)
        return  # still running (a second launch hands over to it)
    except ProcessLookupError:
        pass
    except OSError:
        return
    tail = ""
    try:
        with open(STDERR_LOG, encoding="utf-8", errors="replace") as f:
            lines = f.read().splitlines()
        # The lines from that window's run, last few only.
        start = max((i for i, line in enumerate(lines) if line.startswith("--- ") and line.endswith(f" pid {pid}")), default=None)
        if start is not None:
            ran = [line for line in lines[start + 1 :] if not line.startswith("--- ")][:200]
            tail = "\n".join(ran[-15:])
    except OSError:
        pass
    log(f"the last window (pid {pid}) ended without saying so: killed (often the system running out of memory) or crashed" + (f". Its last stderr lines:\n{tail}" if tail else "; it wrote nothing to stderr"))


def write_marker(marker):
    try:
        with open(marker, "w", encoding="utf-8") as f:
            f.write(str(os.getpid()))
    except OSError:
        pass


def remove_marker(marker):
    try:
        with open(marker, encoding="utf-8") as f:
            if f.read().strip() != str(os.getpid()):
                return  # another window's
        os.remove(marker)
    except OSError:
        pass


def origin(url):
    parts = urlsplit(url)
    return (parts.scheme, parts.netloc)


def clean_id(message):
    """The request id after "kind:", letters and digits only (it goes back into a script)."""
    return "".join(ch for ch in message.split(":", 1)[1] if ch.isalnum())[:32]


class NotesWindow(Gtk.Application):
    def __init__(self, url, marker):
        port = urlsplit(url).port or 80
        self.marker = marker
        # One window per server: a second launch activates the first.
        super().__init__(application_id=f"nz.notesapp.port{port}", flags=Gio.ApplicationFlags.FLAGS_NONE)
        self.url = url
        self.window = None
        self.view = None
        self.quit_timer = 0

    def do_activate(self):
        if self.window is None:
            self.build()
        elif self.quit_timer:
            GLib.source_remove(self.quit_timer)
            self.quit_timer = 0
        self.window.show_all()
        self.window.present()
        self.view.grab_focus()

    def build(self):
        write_marker(self.marker)  # this process owns the window (a second launch only activates it)
        os.makedirs(DATA, mode=0o700, exist_ok=True)
        # Layout, theme and unsaved text live in localStorage: keep it on disk.
        manager = WebKit2.WebsiteDataManager(base_data_directory=DATA, base_cache_directory=CACHE)
        context = WebKit2.WebContext.new_with_website_data_manager(manager)
        languages = [code.split(".")[0] for code in GLib.get_language_names() if "_" in code]
        if languages:
            context.set_spell_checking_languages(list(dict.fromkeys(languages)))
            context.set_spell_checking_enabled(True)

        # The page asks for native things by name: "pickFolder:<id>" / "pickFolders:<id>", "clipboardImage:<id>" (on_message).
        content = WebKit2.UserContentManager()
        content.register_script_message_handler("notes")
        content.connect("script-message-received::notes", self.on_message)
        self.view = WebKit2.WebView(web_context=context, user_content_manager=content)
        self.view.get_settings().set_javascript_can_access_clipboard(True)
        self.view.connect("decide-policy", self.on_decide_policy)
        self.view.connect("create", self.on_create)
        self.view.connect("close", self.on_page_closed)
        self.view.connect("web-process-terminated", self.on_web_process_terminated)
        self.view.connect("permission-request", self.on_permission_request)

        state = read_state()
        self.window = Gtk.ApplicationWindow(application=self, title="Notes")
        self.window.set_default_size(state.get("width", 1280), state.get("height", 860))
        if state.get("maximized"):
            self.window.maximize()
        icon = os.path.join(HERE, "icon.png")
        if os.path.exists(icon):
            self.window.set_icon_from_file(icon)
        self.window.connect("delete-event", self.on_delete)
        self.window.connect("key-press-event", self.on_key)
        self.window.add(self.view)
        self.view.load_uri(self.url)

        # The installer asks an open window to close before replacing the app.
        signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, self.on_terminate)

    # --- links -----------------------------------------------------------------

    def open_outside(self, uri):
        if urlsplit(uri).scheme in ("http", "https", "mailto"):
            try:
                Gtk.show_uri_on_window(self.window, uri, Gdk.CURRENT_TIME)
            except GLib.Error as err:
                print(f"notes-window: couldn't open {uri}: {err}", file=sys.stderr)

    def on_decide_policy(self, _view, decision, kind):
        types = WebKit2.PolicyDecisionType
        if kind not in (types.NAVIGATION_ACTION, types.NEW_WINDOW_ACTION):
            return False
        uri = decision.get_navigation_action().get_request().get_uri()
        if origin(uri) == origin(self.url) or (kind == types.NAVIGATION_ACTION and uri == "about:blank"):
            return False  # Notes' own pages, and its own windows (see on_create)
        # Never leave Notes inside this window (or follow a dropped file).
        decision.ignore()
        self.open_outside(uri)
        return True

    def on_permission_request(self, view, request):
        # Dictation: the microphone, for Notes' own page (WebKitGTK refuses everything unless told otherwise,
        # and has no prompt of its own). The page asks only when dictation is started. No camera, nothing else.
        if (
            isinstance(request, WebKit2.UserMediaPermissionRequest)
            and origin(view.get_uri() or "") == origin(self.url)
            and request.get_property("is-for-audio-device")
            and not request.get_property("is-for-video-device")
        ):
            request.allow()
        else:
            request.deny()
        return True

    def on_create(self, view, action):
        uri = action.get_request().get_uri()
        if origin(uri) != origin(self.url):
            self.open_outside(uri)
            return None
        # Notes' own window (the popped-out terminal): a second, smaller window.
        popup = WebKit2.WebView.new_with_related_view(view)
        popup.connect("decide-policy", self.on_decide_policy)
        win = Gtk.Window(title="Terminal · Notes")
        win.set_default_size(900, 560)
        win.add(popup)
        popup.connect("ready-to-show", lambda _v: win.show_all())
        popup.connect("close", lambda _v: win.destroy())
        return popup

    # --- messages from the page ---------------------------------------------------

    def on_message(self, _content, result):
        try:
            value = result.get_js_value()
            message = value.to_string() if value.is_string() else ""
        except (AttributeError, GLib.Error):
            return
        if origin(self.view.get_uri() or "") != origin(self.url):
            return
        # "setIcon:<name>" (Appearance -> App icon): the window's icon from the server's /icons/<name>-256.png.
        if message.startswith("setIcon:"):
            name = message[len("setIcon:"):]
            if re.fullmatch(r"[a-z]{1,20}(-hue[0-9]{1,3})?", name):
                self.set_app_icon(name)
            return
        # "clipboardImage:<id>" (pasting into a note): WebKitGTK gives the page's paste event nothing for an
        # image on the clipboard, and refuses the page's own clipboard read, so the window reads it.
        if message.startswith("clipboardImage:"):
            self.send_clipboard_image(clean_id(message))
            return
        # "pickFolder:<id>" (IDE -> Add folder) answers with one path, "pickFolders:<id>" (Music -> Add folder) with a list.
        many = message.startswith("pickFolders:")
        if not (many or message.startswith("pickFolder:")):
            return
        request = clean_id(message)
        title = "Add music folders (Ctrl+click to choose several)" if many else "Choose a project folder to show in Notes"
        dialog = Gtk.FileChooserNative.new(title, self.window, Gtk.FileChooserAction.SELECT_FOLDER, "Add folders" if many else "Add folder", "Cancel")
        dialog.set_create_folders(True)
        dialog.set_select_multiple(many)
        if dialog.run() == Gtk.ResponseType.ACCEPT:
            picked = list(dialog.get_filenames()) if many else dialog.get_filename()
        else:
            picked = None
        dialog.destroy()
        self.reply(request, picked)

    def reply(self, request, answer):
        script = f"window.__notesNative && window.__notesNative.reply({json.dumps(request)}, {json.dumps(answer)})"
        if hasattr(self.view, "evaluate_javascript"):
            self.view.evaluate_javascript(script, -1, None, None, None, None, None)
        else:
            self.view.run_javascript(script, None, None, None)

    def send_clipboard_image(self, request):
        """Answer with the clipboard's image as a PNG data URL (None when there's no image)."""

        def got(_clipboard, pixbuf):
            if pixbuf is None:
                self.reply(request, None)
                return
            # The page shrinks images to 1600 px on the longest side anyway (web/editor/images.ts); doing it
            # here first keeps a 4K screenshot from being a 10 MB message. Encoding runs off the main thread.
            w, h = pixbuf.get_width(), pixbuf.get_height()
            scale = min(1.0, 1600 / max(w, h, 1))
            if scale < 1:
                pixbuf = pixbuf.scale_simple(max(1, round(w * scale)), max(1, round(h * scale)), GdkPixbuf.InterpType.BILINEAR)

            def encode():
                try:
                    ok, data = pixbuf.save_to_bufferv("png", [], [])
                    answer = "data:image/png;base64," + base64.b64encode(data).decode("ascii") if ok else None
                except GLib.Error as err:
                    print(f"notes-window: couldn't read the clipboard image: {err}", file=sys.stderr)
                    answer = None

                def send():
                    self.reply(request, answer)
                    return False

                GLib.idle_add(send)

            threading.Thread(target=encode, daemon=True).start()

        Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD).request_image(got)

    def set_app_icon(self, name):
        scheme, host = origin(self.url)
        url = f"{scheme}://{host}/icons/{name}-256.png"

        def fetch():
            try:
                with urllib.request.urlopen(url, timeout=5) as res:
                    data = res.read()
            except OSError:
                return  # keep the icon it has
            GLib.idle_add(apply, data)

        def apply(data):
            try:
                loader = GdkPixbuf.PixbufLoader()
                loader.write(data)
                loader.close()
                self.window.set_icon(loader.get_pixbuf())
            except GLib.Error:
                pass
            return False

        threading.Thread(target=fetch, daemon=True).start()

    # --- keys and closing --------------------------------------------------------

    def on_key(self, _window, event):
        ctrl = event.state & Gtk.accelerator_get_default_mod_mask() == Gdk.ModifierType.CONTROL_MASK
        key = Gdk.keyval_name(Gdk.keyval_to_lower(event.keyval))
        if ctrl and key in ("q", "w"):
            self.window.close()
            return True
        if key == "F5" or (ctrl and key == "r"):
            self.view.reload()
            return True
        return False

    def on_delete(self, *_args):
        if hasattr(self.view, "get_is_web_process_responsive") and not self.view.get_is_web_process_responsive():
            return False  # frozen page: just close
        # Runs the page's "beforeunload", which saves unsaved text; then "close".
        self.view.try_close()
        return True

    def on_page_closed(self, _view):
        width, height = self.window.get_size()
        maximized = self.window.is_maximized()
        previous = read_state()
        if maximized:  # remember the size to go back to when unmaximised
            width, height = previous.get("width", 1280), previous.get("height", 860)
        write_state({"width": width, "height": height, "maximized": maximized})
        self.window.hide()
        # Give WebKit a moment to write localStorage before the process ends.
        if not self.quit_timer:
            self.quit_timer = GLib.timeout_add(700, self.finish)

    def finish(self):
        self.quit_timer = 0
        self.window.destroy()
        return False

    def on_terminate(self):
        log("asked to close (SIGTERM, e.g. an update)")
        self.window.close()
        return True

    def on_web_process_terminated(self, view, reason):
        # The page's renderer died (crash, or too much memory): note why, then bring it back.
        name = getattr(reason, "value_nick", None) or str(reason)
        log(f"the page's web process ended ({name}); reloading it")
        view.reload()


def read_state():
    try:
        with open(STATE, encoding="utf-8") as f:
            state = json.load(f)
        return state if isinstance(state, dict) else {}
    except (OSError, ValueError):
        return {}


def write_state(state):
    try:
        with open(STATE, "w", encoding="utf-8") as f:
            json.dump(state, f)
    except OSError:
        pass


def main(args):
    if args == ["--check"]:
        return 0
    if len(args) != 1 or urlsplit(args[0]).scheme not in ("http", "https"):
        print("usage: notes-window.py URL", file=sys.stderr)
        return 2
    GLib.set_prgname(NAME)
    GLib.set_application_name("Notes")
    Gdk.set_program_class(NAME)
    sys.excepthook = log_crash
    capture_stderr()
    marker = marker_path(args[0])
    check_last_exit(marker)
    log(f"start: pid {os.getpid()}, {args[0]}, WebKitGTK {WebKit2.get_major_version()}.{WebKit2.get_minor_version()}.{WebKit2.get_micro_version()}")
    status = NotesWindow(args[0], marker).run([])
    remove_marker(marker)
    log(f"exit {status}")
    return status


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
