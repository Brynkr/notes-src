# Notes

Plain Markdown notes in a git repo, synced through GitHub. The same small app runs as a desktop app on Windows, macOS and Linux, and on a Raspberry Pi that serves it to your phone and other devices, at home or away.

- Notes are ordinary `.md` files. Any editor can read them, and there's no lock-in.
- Sync is automatic: commit, fetch, merge, push in the background. It never rebases, never leaves conflict markers in a note, and never throws away text. If the same lines changed in two places, you get both versions side by side.
- Quick switcher (Ctrl/⌘+P), full-text search, `[[wiki links]]` with backlinks, today's note, clickable checklists, and split screen up to four panes.
- Deleted notes go to a Trash you can restore from, and every note has a version history (from git) you can browse and restore.
- Works offline, including on your phone through the Pi.

![Editor](docs/screenshot.png)

## How it fits together

```
Windows / macOS / Linux ──git──┐
                               ├── GitHub (your private notes repo)
Raspberry Pi ───────────git────┘
  │  serves the same app over the network:
  ├─ at home:      http://<pi>:4747       phone, tablet, KindleHub
  └─ anywhere:     https://<pi>.<tailnet>.ts.net   (Tailscale)
```

Every machine that runs the app is an ordinary git client of your notes repo. The Pi is one of them that also serves the app to devices that can't run git. See [docs/API.md](docs/API.md) for how KindleHub syncs.

## 1. Make the notes repository (once)

Create an **empty private repository** on GitHub, e.g. `notes` (<https://github.com/new>; don't add a README). Copy its URL: `git@github.com:YOU/notes.git` (SSH) or `https://github.com/YOU/notes.git` (HTTPS).

## 2. Install

### From the source folder (stays up to date)

Clone this repository, then run one command. It's the same command for a first install and for every update: it pulls the latest version, builds it, installs it over whatever version is installed, and opens it:

```powershell
.\update.cmd
```

(Windows PowerShell; you can also double-click `update.cmd`.) On macOS, Linux or the Pi:

```sh
./update.sh                      # first time on a home server: ./update.sh --server
```

The first install puts **Update Notes** on your desktop. Double-click it whenever there's a new version (after a `git pull`, or to pull and install in one go). It needs Git and Node.js 22.13+.

There's only one way to install from the source folder, so it can't go wrong by picking the wrong one: `npm run update`, `installer/install.sh`, `installer\install.ps1` and `installer\Install Notes (Windows).cmd` all do exactly what `update.sh` / `update.cmd` do (they never install an old build left in `dist/`). And so an old copy can't replace a newer one:

- It installs **main**, from the main source folder. Run from another branch or a worktree, it stops and says where to run it (`--this-branch` installs that branch anyway).
- No installer replaces an installed copy that's newer than the one it's installing (an old release package, say). It says what's installed and stops; `--force` (Windows: `-Force`) installs the older one anyway.

It only fast-forwards: if files in the source folder have been edited, or there's no connection, it says so and installs what's already there. Options: `--no-pull`, `--no-install`, `--this-branch`, `--force`; anything else is passed to the installer (e.g. `-NoStartup`).

### From a release package

Build the package (`npm install && npm run package` → `release/notes-app-<version>.zip`) and extract it on the machine you're installing on. A release package installs its own version, so it can't fetch a newer one; it won't replace a newer installed copy (see above).

### Windows

Notes opens in its own window with its own taskbar button, not in a browser. To pin it, right-click that button (or **Notes** in the Start menu) and choose *Pin to taskbar*; if you pinned an older version, unpin it first. The window uses the WebView2 Runtime that comes with Windows (without it, Notes opens in a browser). Links to other sites open in your browser, Ctrl+W closes the window and F5 reloads it. Its layout and appearance settings are separate from any browser's.

Double-click **Install Notes (Windows).cmd**. If Windows warns about an unknown publisher, choose *More info → Run anyway*.

The installer offers to install Node.js and Git with winget if they're missing. Then it adds **Notes** to the Start menu, keeps sync running in the background from login, and registers an uninstaller under *Settings → Apps*. It installs for your user only, with no admin rights. Options: `-NoStartup`, `-NoLaunch`.

When Notes opens, paste the repository URL and click **Test connection**. With an HTTPS URL, Git Credential Manager (part of Git for Windows) opens a GitHub sign-in the first time.

### Windows, portable (no install)

Build it on a Windows PC (`npm install && npm run exe` → `release\Notes.exe`, about 84 MB), then put it in any folder (or on a USB stick) and double-click it. It's a single file with everything built in, including Node.js; only **Git for Windows** has to be installed for syncing (`winget install Git.Git`). Windows may show *Windows protected your PC* the first time, because the file isn't signed: choose *More info → Run anyway*.

The window can be pinned to the taskbar (it's unpacked into `Notes-data`, so pin it again if you move the folder). The first double-click starts Notes in the background and opens its window; later double-clicks just open the window. Settings and the search index are kept in a `Notes-data` folder next to the exe, so moving the folder moves everything (if that folder can't be written, the normal per-user folders are used). The notes themselves live wherever you choose during setup. To stop Notes, run `Notes.exe stop` (or sign out). It doesn't start at login by itself: for that, put a shortcut to it in `shell:startup` with the argument `--no-window`.

Use either the installer or the portable exe on one PC, not both: both use port 4747.

### macOS / Linux

```sh
./install.sh
```

Adds Notes to your applications (macOS: `~/Applications/Notes.app`; Linux: the app menu) and runs sync in the background from login (a LaunchAgent on macOS, a systemd user service on Linux). It needs git (`xcode-select --install` on a Mac). If Node.js 22.13+ is missing, the installer offers to download a private, checksum-verified copy.

**macOS app:** Notes.app is its own app with its own Dock icon (right-click it → *Options → Keep in Dock*). The installer compiles it with Apple's command line tools, the same ones that provide git; if that fails, Notes opens in a browser instead.

**Linux window:** Notes opens in its own window, not in a web browser. It uses the system's GTK and WebKitGTK (`python3-gi`, `gir1.2-gtk-3.0`, `gir1.2-webkit2-4.1` on Ubuntu 22.04 or newer); the installer offers to install them with `sudo apt`. Links to other sites open in your browser. Ctrl+Q or Ctrl+W closes the window (sync carries on in the background), and F5 reloads it. Without those packages, Notes opens in a browser instead. The window keeps its own layout and appearance settings, separate from any browser's.

### Raspberry Pi (home server)

```sh
./install.sh --server               # home network only
./install.sh --server --tailscale   # also reachable away from home (see below)
```

This asks for a password for the web UI, listens on your home network, creates an SSH key for GitHub, and starts at boot. Then, from any browser on your network, open the address it prints (e.g. `http://192.168.1.20:4747`). The setup page shows the Pi's SSH key: add it to your notes repo on GitHub (*Settings → Deploy keys → Add deploy key*, tick *Allow write access*). Then paste the repo's **SSH** URL and start.

**Raspberry Pi 2 / 32-bit OS:** Node.js 24 no longer ships 32-bit ARM builds, but Node 22 (supported until April 2027) does, and Notes runs on it. If the Pi's Node is missing or too old, the installer fetches Node 22 for the Pi automatically. Notes used about 65 MB of memory with 300 notes in testing, so it fits alongside other services on a Pi 2's 1 GB.

### Uninstall

Windows: *Settings → Apps → Notes → Uninstall*. Elsewhere: `./uninstall.sh`. Your notes folder and settings are kept.

## 3. Reaching the Pi from outside home (Tailscale)

[Tailscale](https://tailscale.com) puts your devices on a private network that works from anywhere, with no port forwarding and nothing exposed to the internet.

1. Install Tailscale on the Pi (`curl -fsSL https://tailscale.com/install.sh | sh`, then `sudo tailscale up`) and on your phone/laptop, signed in to the same account.
2. In the Tailscale admin console, turn on **MagicDNS** and **HTTPS certificates** (*DNS* page).
3. On the Pi: `./install.sh --server --tailscale` (or, if it's already installed: `tailscale serve --bg 4747` and add the Pi's `*.ts.net` name under *Settings → Access → Tailscale name(s)*).

Then open `https://<pi-name>.<your-tailnet>.ts.net/` from anywhere. It's real HTTPS, so on a phone you can "Install app" / "Add to Home Screen" for a full-screen app. The password still applies.

Don't forward port 4747 on your router, and don't use `tailscale funnel` (that publishes to the whole internet).

## Using it

| | |
| --- | --- |
| Go to a note (fuzzy) | **Ctrl/⌘+P**. Type part of a title; Enter opens, Ctrl/⌘+Enter opens to the side, Shift+Enter creates a note with that title. Before you type, the notes you were in last come first, so **Ctrl/⌘+P, Enter** goes back and forth between two |
| New note | **Ctrl/⌘+N** (in the app window; a plain browser tab keeps Ctrl+N for a new window), **Alt+N**, or **+** in the sidebar |
| Home / Work | the **Home \| Work** switch under "Notes", or **Alt+M**. Each is a folder (`Home/`, `Work/`) with its own list, search, daily note and Trash |
| Today's note | **Alt+D**, or the calendar button: opens (or creates) a note titled with today's date |
| A note's menu | right-click a note in the list: open to the side, pin, copy a `[[link]]` to it, duplicate, move to Trash |
| Checklists | `- [ ] item` shows a checkbox; click or tap it to tick. **Alt+X** makes the line (or every selected line) a task, ticks it, unticks it |
| Coloured highlights | `$$green$$`, `!!red!!`, `??light blue??`, `@@yellow@@` and `..purple..`: the text is drawn on that colour. The markers touch the text, on one line. **Appearance → Coloured highlights** changes each marker's colour, or turns one or all of them off (per device) |
| Images | paste or drop an image into a note, or use the picture button on the note. It's shrunk (to 1600 px, WebP), saved in `Home/images/` or `Work/images/`, and shown under its `![](…)` line. Synced like notes |
| Jama links | set your Jama address in **Settings → Links**; IDs like `PROJ-REQ-123` and `GID-4567` become links. **Ctrl/⌘+click** (or **Alt+Enter**) opens Jama's search for that ID |
| Several cursors | **Ctrl+Alt+↑/↓** (or Alt+Shift+↑/↓; ⌃⇧↑/↓ on a Mac) adds a cursor on the line above/below; **Ctrl+D** adds the next match, **Alt+F3** all matches, **Ctrl+Shift+L** a cursor on every selected line; **Alt+drag** selects a column; **Esc** goes back to one cursor |
| Editing keys | Sublime Text's: **Ctrl+Shift+D** duplicate, **Ctrl+Shift+K** delete line, **Ctrl+Shift+↑/↓** move line, **Ctrl+L** select line, **Ctrl+J** join lines, **Ctrl+/** comment, **Ctrl+Enter / Ctrl+Shift+Enter** new line below/above, **Ctrl+K Ctrl+U / Ctrl+K Ctrl+L** upper/lower case, **F9** sort lines, **Ctrl+G** go to line, **Ctrl+B / Ctrl+I** bold/italic. Brackets and quotes close themselves (Appearance → Editor turns that off) |
| Change shortcuts | **Settings → Keyboard shortcuts…** (or **Ctrl+K Ctrl+S**): every app and editor command, filterable; click **+** and press the new keys (two in a row for a chord). Saved per device |
| Command palette | **Ctrl/⌘+Shift+P** (or **F1**): every command with its shortcut, recently used first; type to filter, Enter runs it |
| Go to symbol | **Ctrl/⌘+R** (or **Ctrl+Shift+O**) in an editor: the file's functions, classes and methods (or a note's headings). Moving through the list shows each one; Esc goes back. IDE mode also has an **Outline** tab |
| Search inside notes | **Ctrl/⌘+Shift+F** (was Ctrl+K, which now starts two-key shortcuts like Sublime's; in IDE mode it opens find in files) |
| Link to a note | type `[[` and pick a title. `[[Title|shown text]]` and `[[Title#Heading]]` work too. A web address pasted over selected words links them |
| Follow a link | **Ctrl/⌘+click** it (or **Alt+Enter** with the cursor on it). A link to a note that doesn't exist yet (dashed) creates it |
| Backlinks | "Linked from N notes" under each note |
| Split screen | **Ctrl/⌘+\\**, Ctrl/⌘+click a note, or the layout buttons at the bottom right. **Alt+1…4** focuses a pane, **Alt+W** closes it. Drag a note from the list onto a pane to open it there; drag a pane's title bar onto another pane to swap them |
| Pin and reorder notes | hover a note and click the pin (or **Alt+P** for the open note) to keep it at the top. Drag notes in the list to put them in your own order; new notes still appear at the top. **Newest first** (next to the "Notes" label) forgets the dragged order. Pins and order are per mode and sync to all your devices |
| Note list | the button at the top left hides it; the same spot shows it again (or **Ctrl+K Ctrl+B**) |
| IDE mode | the **`</>`** button at the top right. Adds a file tree (with folders, and **Outside folders** for projects elsewhere on this computer, desktop only: **Add folder…** opens your system's folder chooser in the Notes window, or Notes' own folder browser in a plain browser tab), code highlighting (Python, C/C++, JS/TS, Rust, Go, Java, SQL…), file actions (right-click for open, rename, copy path, new file or folder and a terminal in that folder; **F2** to rename, **Delete** to move to the Trash, drag files and folders onto a folder to move them, collapse all, show the open file; **Ctrl+Shift+E** puts the keyboard in the tree, arrow keys move through it, **Esc** goes back to the editor), **tabs** in each pane (click to switch, × or middle-click to close, **Ctrl+PageUp/PageDown** to move between them, **Ctrl+F4** to close, right-click for close others, copy path and show in the tree; drag a tab onto another pane to open it there; each tab keeps its cursor; two tabs with the same name say their folders), folder breadcrumbs above each file, **find and replace in files** (the **Search** tab, or **Ctrl+Shift+F** in IDE mode; match case, whole word, regular expressions with `$1`; Replace all asks once before it changes files), a **Changes** view with diffs, git for outside project folders (tick files, commit, pull, push), and a minimap (its button sits next to `</>`). Code files get a fold gutter, completions (words from your open files plus the language's own), marks in the gutter for lines changed since the last commit, and indentation from `.editorconfig` or detected from the file (shown in the file's header). **Ctrl+P** matches folders too (`sens/drv` finds `sensor/driver.c`) and includes outside folders. Makefiles, Dockerfiles, `.gitignore` and `.editorconfig` open too; outside folders that are git repositories leave out what `.gitignore` ignores. Notes mode is unchanged |
| IDE mode: Basic or Comprehensive | **Settings → IDE mode** (kept on this device). **Basic** (the default) is the fast editor above. **Comprehensive** adds what a language server knows about **C, C++ and Python**: problems underlined as you type and listed in a **Problems** panel (**Ctrl+Alt+P**, or click the count in the status bar; **F4** / **Shift+F4** step through them), documentation on hover, completions with documentation and parameter hints, go to definition (**F12** or **Ctrl+click**), find references (**Shift+F12**), rename everywhere (**F2**), format (**Shift+Alt+F**), quick fixes (**Ctrl+.**), header ↔ source (**Alt+O**) and go to symbol in the project (**Ctrl+Shift+R**). It needs a language server installed on the computer, which Notes finds by itself: **clangd** for C and C++ (`sudo apt install clangd`, `brew install llvm`, `winget install LLVM.LLVM`), **Pyright** for Python (`pip install pyright`; python-lsp-server also works). The status bar shows the server's name; click it for its log or to restart it. For C and C++, clangd needs to know how the project is built (a `compile_commands.json`: CMake with `-DCMAKE_EXPORT_COMPILE_COMMANDS=ON`, `bear -- make`, or `pio run -t compiledb`); without one Notes says it is guessing. Desktop only (not over the network), off in performance mode, and nothing of it is loaded or run in Basic or in notes mode |
| Test runs with RemoteVnV | IDE mode in **Work** mode, desktop only. In a Python file of a testware repository (a folder named `pyIntegrationTestFramework` somewhere above it), **right-click a test's `def` line** (names starting `test_` or `manual_`) to run `rv <product> <test> <flags>`: the first time asks for the product and flags and shows the exact command; after that the last products are one click. **Alt+T** runs the test the cursor is in, **Alt+Shift+T** asks first, **Alt+Shift+R** runs the last one again; a testware file's right-click in the tree, and a test in the **Outline** tab, offer the same. The run gets its own terminal tab (a dot shows running, passed or failed) and starts at the top of the repository. **Settings → Test runs with RemoteVnV** sets where the script is (empty: `RemoteVnV.sh` is looked for in the repository), the testware folder names and the test prefixes |
| Image viewer mode | the **picture** button beside `</>` (desktop only; press it again to return to your notes). In the spirit of FastStone Image Viewer: folders of this computer down the side (paste a path, or use the places), the folder's pictures as thumbnails (sort by name, date or size; **+**/**−** or the slider for their size; arrows, **Enter**, **Backspace** for the folder above, **Alt+←/→** back and forward). **Enter** or a double click shows the picture over the whole window: **wheel**, **arrows**, **Space/Backspace**, **PgUp/PgDn** for the next and previous (already decoded, so it's instant), **hold the left button** to zoom in where the pointer is, **Ctrl+wheel** or **+**/**−** to zoom and then drag or use the arrows to move, **/** to fit, **\*** for actual size, **L**/**R** to turn, **S** slideshow, **I** details, **F** full screen, **Ctrl+C** to copy it, **Esc** back. Move to the top edge for a film strip, the bottom edge for the buttons, the right edge for details. It only looks: it never renames, moves or deletes a file |
| PDF viewer mode | the **document** button beside it (desktop only). In the spirit of SumatraPDF: a tab per document, one toolbar (page, zoom, find), **Bookmarks** or **Files** down the side, a start page of the documents you read most, and every document opens where you left it. **Ctrl+O** open (paste a path, or pick from Files), **Ctrl+W** close the tab, **Ctrl+Tab** next tab; **n**/**p** or **←/→** page, **j**/**k** line, **Space**, **Home/End**; **Ctrl+G** go to page; **+**/**−**, **Ctrl+wheel**, **Ctrl+0** fit page, **Ctrl+1** actual size, **Ctrl+2** fit width; **Ctrl+F** or **/** find (**F3**/**Shift+F3** next and previous, **Aa** match case); **Alt+←/→** back and forward after a link, bookmark or match; **Ctrl+Shift++**/**−** turn. Text can be selected and copied; links in the page work. It never changes a PDF |
| Delete / Trash | the bin button on a note moves it to the **Trash** (Undo in the message that pops up). The bin button in the sidebar opens the Trash: preview, restore, or delete forever. The Trash syncs to all your devices |
| History | the clock button on a note: every synced version, with what restoring it would change. Restoring is an ordinary edit (Ctrl/⌘+Z undoes it) |
| Appearance | the palette button at the top right: 32 themes including pastels (or Automatic, following your system's light/dark), colour-blind friendly colours, note font, interface font, line spacing and width, borders, corners (sharp to round), shadows, tinted highlights, section-label style, spacing, line numbers, current-line highlight, spell check, cursor shape and blinking, animations. **Text styling**: heading size and weight, text weight, bold weight, letter spacing, inline-code size and shading, italic quotes, link underlines, and your own installed font for notes and for code. Saved per device |
| App icon | **Appearance → App icon**: a drawn kererū in violet (the default), indigo or green, a kererū photo, or a pīwakawaka (fantail). **Icon colour** turns the colours of the three drawings. Changes the tab's icon and, in the app window, the window's and its taskbar button's (the Dock icon on a Mac). A shortcut already pinned to the taskbar or Start keeps the icon it was installed with. Per device |
| Plain look | **Appearance → Look**: one button that turns down everything that makes the app look machine-made (no accent colour, flat panels, outlined buttons, no shadows or tints, square corners, no shortcut hints); **Default look** puts it back. Each part is also its own setting there, plus thin/regular/bold icon lines. **Layout** adds thin scroll bars and hiding the dates under note titles |
| Text size | the **− 100% +** control at the top right, or **Ctrl/⌘ +**, **Ctrl/⌘ −**, **Ctrl/⌘ 0** |
| Settings | **Ctrl/⌘+,** or the gear at the bottom right |
| Performance mode | **Settings → Performance**, or the ⚡ button in the top bar (left of `</>`): one switch that turns off image previews, code-block colours in notes, Jama links, matching-word and current-line highlights, spell check, the minimap, animations and shadows, for the lightest possible typing. Per device. **Diagnostics…** beside it shows start-up time, loaded code, slow key presses, and the server's own timings |
| Smooth scrolling | **Appearance → Layout → Smooth scrolling** (on by default). Off: each turn of the mouse wheel moves the text at once instead of gliding. Per device |
| Terminal | **Ctrl+`** or the terminal button at the bottom right (desktop only, not on the Pi or over the network): a shell under the panes that starts in the open note's folder. Git Bash if Git for Windows is installed (pick PowerShell or Command Prompt from the list), your login shell on macOS/Linux. **+** adds a tab; the arrow button moves a terminal into its own window, and closing that window brings it back. Ctrl+C copies when text is selected (otherwise it stops the running program), Ctrl+V pastes. Terminals keep running across a reload. On macOS/Linux a full terminal needs Python 3 (normally there) |
| Jama previews | Optional, on top of Jama links: in **Settings → Links**, add a Jama **API client ID** and **secret** (in Jama: your profile → Set API Credentials) and press **Test**. Then hovering over an ID shows the item's name, type, project, last change and the start of its description, with **Open in Jama**; Ctrl+click still opens Jama's search. The secret is kept only in your system's credential store (Windows Credential Manager, macOS Keychain, or the keyring through `secret-tool` on Linux), never in the settings file. The hover can be switched off per device there; performance mode turns it off too |
| Jama reader | An add-on for **Work** mode, off until you switch it on in **Appearance → Jama reader** (or Settings → Links); it needs the Jama address and API client that previews use. Then **Ctrl/⌘+click** a Jama ID in a note (or **Alt+Enter** on it, or **Read here** on the hover card) and the whole item opens in a panel beside the note: its text with tables and pictures, its fields, where it sits, its children, and what it traces up and down to (suspect links are marked). Everything named there opens in the same panel, with back and forward; the box at the top takes an ID or words to search Jama for, and its first page lists your projects, so you can walk down from the top without an ID. The **tree** button at the left of its bar shows your projects as a tree beside the item (above it when the panel is narrow): it opens to whatever you are reading and marks it, a click reads an item, the arrows open a level, and the arrow keys work too. It says when an item has changed in Jama since you last read it. **Insert ID** puts the ID into your note, and **Insert as quote** the item's wording (which is then part of your notes, and synced with them). **Alt+J** goes to it, and again (or **Esc**) closes it; the button at the bottom right opens and closes it. **Shift** with a click opens Jama in the browser instead. Read-only. Items you have read open at once the next time: they are kept in Notes' data folder on this computer, never in your notes (Settings → Links can switch that off) |
| Music player | An add-on, off until you switch it on in **Appearance → Music player** (desktop only, not on the Pi or over the network). The note button at the bottom left of the status bar, or **Ctrl+M** (which also switches the add-on on), opens the library over the panes: choose your music folder (**Add folder…** takes several at once: Ctrl+click them in the window's chooser, or tick them in a browser), then browse **Albums**, **Artists**, **Songs** or **Folders**, search, and see the **Queue**. The **genre box** shows one broad genre (Hip-Hop has every kind of rap in it): artists get theirs from their songs' tags, and an artist's page adds or takes off any that aren't right, and ticking several in **Artists** (or Ctrl+click, Shift+click) does it for all of them at once. Every genre is a playlist too (**Playlists**). Double-click or Enter plays; the buttons on a row play it next or add it to the queue. The playing bar sits in the sidebar, the status bar or a full-width row (Appearance → Playing bar); sorting and covers-or-list are there too. The play button on an album's cover (on hover) plays it; **Shuffle all** plays the whole library shuffled. Clicking the song in the bar opens its album; **Space** plays/pauses in the library; the mouse wheel over the volume changes it, 2.5% a step (Ctrl+F7/Ctrl+F9 too). A music folder that has been moved or renamed shows as *missing* on its chip: **Find…** points it at the new place. With several folders, the tags can be hidden (click the **N folders** button, or Appearance → **Show a tag for each music folder**); missing ones still show. Pressing play after the queue has finished starts it again from the top (Appearance → **Play at the end of the queue starts it again**). The **×** on the bar stops the music and hides the bar until you play something again. Media keys work. MP3, M4A/AAC, FLAC, Ogg, Opus and WAV; tags are read from the files, or from `Artist/Album/01 - Title` names |
| Podcasts | An add-on, off until you switch it on in **Appearance → Music, podcasts and audiobooks → Podcast player** (desktop only). The microphone button in the status bar, or **Ctrl+Shift+M**, opens it: **Discover** has the top podcasts by country and genre and searches Apple's podcast directory; **Follow** a podcast and its new episodes show under **Updates**. A podcast's page has **Search episodes**, by title. Episodes stream from the internet, or **download** them to listen offline (per podcast, *Download new episodes* does it for you). **Playlist** plays one after another; the bar has skip back/forward, speed and a sleep timer, and remembers where you're up to in every episode. Times in show notes (like 12:34) jump there. Moving from Podbean or another app: export OPML there, then **Import OPML…** here (and **Export OPML** to go back). F8/F9/F7 and media keys control whichever player you used last. Your follows, where you're up to and the playlist sync with your notes to your other computers (downloads stay on each one) |
| Audiobooks | An add-on, off until you switch it on in **Appearance → Music, podcasts and audiobooks → Audiobook player** (desktop only). The book button in the status bar, right of the podcast one, opens it. **Add folder…** chooses where your audiobooks are: a book is one file (.m4b, .m4a, .mp3, .ogg, .opus, .flac…) or a folder of them, and "CD 1"-style folders belong to the book above. Chapters come from the file (M4B chapters, MP3 chapter frames), else each file is a chapter. Books you are part-way through come first; a book's page lists its chapters to jump to. The bar has previous/next chapter, skip back/forward, speed, time left in the chapter and the book, and a sleep timer (minutes, or the end of the chapter). It remembers where you got to in every book and marks the ones you finish. F8/F9/F7 and media keys control whichever player you used last. Where you got to is kept on each computer (it doesn't sync with your notes yet) |
| Image viewer | An add-on, off until you switch it on in **Appearance → Image viewer** (on every device, not only the desktop). Click a picture in a note and it fills the window. **Hold the left mouse button** to zoom in where the pointer is, and move the mouse to look around the picture; let go and it fits the window again. Arrow keys, the mouse wheel or the side buttons show the note's other pictures. **Esc** (or the ×) goes back to your notes |
| Save / sync now | **Ctrl/⌘+S** / the ↻ button (both happen automatically) |

Notes save as you type and sync about 8 seconds after you stop typing, every 3 minutes, when the window gets focus, and on exit.

Links point at a note's **title** (its first `# Heading`). Renaming a title doesn't update links to it; the old ones show as dashed (missing) until you fix them.

**Conflicts:** if a note was changed in two places, the version you were editing stays in the note and the other one is saved next to it as `name (conflict 2026-11-27 laptop).md`. A banner lists these. Click one to open it beside the original, copy across what you want, then press **Done, move copy to Trash**.

**Offline:** on the desktop, and on a phone using the Pi's `https://…ts.net` address, the app keeps working without a connection. It opens, shows your notes (it keeps a copy of each), and keeps what you type until it can save. Over plain `http://` on the home network, browsers don't allow this, so use the Tailscale address on your phone.

**Appearance** (top right): themes, fonts, **Syntax colours** for code and Markdown (separate from the theme), layout, **Hover highlight** for the buttons of panes you haven't selected (off by default), and editor options. Saved per device.

**If git refuses:** a note is always saved on this device first. If git won't commit or push it (a leftover lock file, a commit hook, sign-in, an ignore rule), a message says why and how to fix it.

**Size limits:** a single note can be up to 2 MB. Files over 5 MB in the notes folder (videos, archives…) are never synced, so they can't bloat the repository; the status bar lists any it skipped.

**Passwords:** after 5 wrong passwords from one device, that device has to wait 30 seconds, doubling with each further miss (up to 15 minutes).

## Settings

Everything is in the Settings dialog: notes folder, repository URL (with a connection test), sync timing, branch, this machine's name, who can connect (this computer / home network), Tailscale names, and the password. Changes apply immediately, except the network address and port, which apply after a restart.

Where things live:

| | Windows | macOS | Linux / Pi |
| --- | --- | --- | --- |
| Settings | `%APPDATA%\notes-app\config.json` | `~/Library/Application Support/notes-app/config.json` | `~/.config/notes-app/config.json` |
| Search index, log | `%LOCALAPPDATA%\notes-app` | `~/Library/Application Support/notes-app` (log: `~/Library/Logs/notes-app.log`) | `~/.local/share/notes-app` |
| Program | `%LOCALAPPDATA%\Programs\notes-app` | `~/Library/Application Support/notes-app/program` | `~/.local/share/notes-app/program` |

The search index is disposable and rebuilds itself if deleted. Window layout is remembered per browser.

### If Notes crashes or closes by itself

Every run writes a few timestamped lines to the **event log**, `logs/notes.log` in the search index folder above (Linux: `~/.local/share/notes-app/logs/notes.log`): when the server started (version, how it was started), why it stopped, crashes with their stack trace, its exit status, and from the Linux window, its own start and exit, crashes, and the page's renderer dying. Errors in the web page are logged there too. A `start` line with no `exit` line after it means the process was killed from outside (out of memory, a power cut). *Diagnostics* (in the menu) shows the latest lines, and *Copy as text* includes them. The log is kept to about 2 MB (the previous one is `notes.log.1`).

The server's own output is also kept: on Linux in the journal (`journalctl --user -u notes-app`), on macOS in `~/Library/Logs/notes-app.log`, and when started by `notes-app launch` in `notes-app.log` in the same folder.

### Command line

The installers add a `notes-app` command (Windows: `node "%LOCALAPPDATA%\Programs\notes-app\server.js"`):

```
notes-app                  run the server in the foreground (logs to the terminal)
notes-app launch           start it in the background if needed and open the app window
notes-app stop             stop it (after a final sync)
notes-app set-password     set the web UI password
notes-app configure ...    save options, e.g. --port 4800 --machine-name laptop
notes-app --help           all options
```

## Development

```sh
npm install
npm run build              # dist/: server.js + web/ (all the server needs; no runtime npm deps)
node dist/server.js --repo /tmp/test-notes --no-sync --open
npm run typecheck
npm test                   # unit + sync scenarios with real git in temp repos
npm run test:ui            # end-to-end in headless Chrome; screenshots in tests/ui/screenshots
npm run update             # pull, build, install and launch main (the one way to install from source)
npm run package            # release/*.zip and *.tar.gz with the installers
npm run exe                # release/Notes.exe (on Windows) or release/notes: portable single executable
npm run release            # bump the version, package + exe + test:exe, then commit and tag (run on Windows for Notes.exe)
```

**Making a release (on the Windows PC):** commit your work, then `npm install && npm run release`. It:

1. Raises the version by one patch step (0.4.0 → 0.4.1). Use `npm run release -- minor` or `-- major` for bigger steps, or `-- --no-bump` to rebuild the same version. `package.json`, `package-lock.json` and the version the app reports stay in step.
2. Builds `release/`: `notes-app-<version>.zip` and `.tar.gz` (installers for every OS) and `Notes.exe` (portable Windows app), then smoke-tests the exe.
3. If all of that passes, commits "Release v<version>" and tags it `v<version>`. Nothing is pushed: `git push --follow-tags` when you're ready. If anything fails, the version goes back to what it was.

It refuses to start with uncommitted changes, so every release matches a commit.

`npm run exe` uses Node's [single executable applications](https://nodejs.org/api/single-executable-applications.html) feature: it bundles the server as CommonJS, embeds `dist/web/` as assets, injects both into a copy of the running `node` binary with `postject`, sets the icon and version with `rcedit`, and marks the exe as a windowed app so no console opens (`--console` keeps one, for debugging). A Windows exe has to be built on Windows (macOS/Linux builds a `release/notes` for that OS). On Windows the build also compiles the app window (`scripts/build-window.mjs`: the C# compiler in Windows, plus Microsoft's WebView2 SDK from nuget.org, downloaded once); `npm run test:window` tests it. `npm run test:exe` then runs the built exe through launch → setup → new note → sync → stop, using port 4799 and a temp folder.

There is no CI: builds and tests are run by hand. Before a change is done, run `npm run typecheck`, `npm test` and (for UI changes) `npm run test:ui`; after touching the exe or installers, also build and try them on the OS concerned (`npm run exe && npm run test:exe`, or install → launch → uninstall).

The design, decisions and remaining work are in [HANDOVER.md](HANDOVER.md). The HTTP API and the sync protocol for non-git clients are in [docs/API.md](docs/API.md).
