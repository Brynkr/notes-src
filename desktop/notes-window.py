"""Notes' own window on Linux: a GTK window showing the local Notes server.

    python3 notes-window.py http://localhost:4747/
    python3 notes-window.py --check      exit 0 if the libraries are installed

Uses the system's GTK 3 and WebKitGTK (Ubuntu: python3-gi, gir1.2-gtk-3.0,
gir1.2-webkit2-4.1). No web browser is involved; links to other sites open in
the default browser. Opening Notes again brings this window to the front.
"""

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


def origin(url):
    parts = urlsplit(url)
    return (parts.scheme, parts.netloc)


class NotesWindow(Gtk.Application):
    def __init__(self, url):
        port = urlsplit(url).port or 80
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
        os.makedirs(DATA, mode=0o700, exist_ok=True)
        # Layout, theme and unsaved text live in localStorage: keep it on disk.
        manager = WebKit2.WebsiteDataManager(base_data_directory=DATA, base_cache_directory=CACHE)
        context = WebKit2.WebContext.new_with_website_data_manager(manager)
        languages = [code.split(".")[0] for code in GLib.get_language_names() if "_" in code]
        if languages:
            context.set_spell_checking_languages(list(dict.fromkeys(languages)))
            context.set_spell_checking_enabled(True)

        # The page asks for native things by name: "pickFolder:<id>" / "pickFolders:<id>" (on_message).
        content = WebKit2.UserContentManager()
        content.register_script_message_handler("notes")
        content.connect("script-message-received::notes", self.on_message)
        self.view = WebKit2.WebView(web_context=context, user_content_manager=content)
        self.view.get_settings().set_javascript_can_access_clipboard(True)
        self.view.connect("decide-policy", self.on_decide_policy)
        self.view.connect("create", self.on_create)
        self.view.connect("close", self.on_page_closed)
        self.view.connect("web-process-terminated", self.on_web_process_terminated)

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
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, self.on_terminate)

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
        # "pickFolder:<id>" (IDE -> Add folder) answers with one path, "pickFolders:<id>" (Music -> Add folder) with a list.
        many = message.startswith("pickFolders:")
        if not (many or message.startswith("pickFolder:")):
            return
        request = "".join(ch for ch in message.split(":", 1)[1] if ch.isalnum())[:32]
        title = "Add music folders (Ctrl+click to choose several)" if many else "Choose a project folder to show in Notes"
        dialog = Gtk.FileChooserNative.new(title, self.window, Gtk.FileChooserAction.SELECT_FOLDER, "Add folders" if many else "Add folder", "Cancel")
        dialog.set_create_folders(True)
        dialog.set_select_multiple(many)
        if dialog.run() == Gtk.ResponseType.ACCEPT:
            picked = list(dialog.get_filenames()) if many else dialog.get_filename()
        else:
            picked = None
        dialog.destroy()
        script = f"window.__notesNative && window.__notesNative.reply({json.dumps(request)}, {json.dumps(picked)})"
        if hasattr(self.view, "evaluate_javascript"):
            self.view.evaluate_javascript(script, -1, None, None, None, None, None)
        else:
            self.view.run_javascript(script, None, None, None)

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
    log(f"start: pid {os.getpid()}, {args[0]}, WebKitGTK {WebKit2.get_major_version()}.{WebKit2.get_minor_version()}.{WebKit2.get_micro_version()}")
    status = NotesWindow(args[0]).run([])
    log(f"exit {status}")
    return status


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
