#!/usr/bin/env bash
# Removes the Notes app for this user. Your notes folder, settings and search
# index are left in place. Tailscale serve (if you set it up) is left alone;
# stop it with: tailscale serve --https=443 off
set -uo pipefail

OS="$(uname -s)"
if [ "$OS" = "Darwin" ]; then
  BASE="${NOTES_APP_PREFIX:-$HOME/Library/Application Support/notes-app/program}/.."
else
  BASE="${NOTES_APP_PREFIX:-${XDG_DATA_HOME:-$HOME/.local/share}/notes-app/program}/.."
fi
WRAPPER="$HOME/.local/bin/notes-app"

# 1. Unregister the background service first, so nothing restarts the server.
if [ "$OS" = "Darwin" ]; then
  AGENT="$HOME/Library/LaunchAgents/nz.notes-app.server.plist"
  launchctl bootout "gui/$(id -u)/nz.notes-app.server" >/dev/null 2>&1 ||
    launchctl bootout "gui/$(id -u)" "$AGENT" >/dev/null 2>&1 || true
  rm -f "$AGENT"
elif command -v systemctl >/dev/null 2>&1; then
  systemctl --user disable --now notes-app.service >/dev/null 2>&1 || true
  rm -f "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/notes-app.service"
  systemctl --user daemon-reload >/dev/null 2>&1 || true
fi

# Close the Notes window if it's open.
if command -v pkill >/dev/null 2>&1; then
  if [ "$OS" = "Darwin" ]; then WINDOW="$HOME/Applications/Notes.app/Contents/MacOS/NotesWindow"; else WINDOW="$BASE/program/notes-window.py"; fi
  pkill -TERM -f "$WINDOW" >/dev/null 2>&1 && sleep 2 || true
fi

# 2. Stop any copy still running (it syncs first), and wait until it has exited.
if [ -x "$WRAPPER" ]; then
  "$WRAPPER" stop >/dev/null 2>&1 || true
  for _ in $(seq 1 30); do
    "$WRAPPER" running >/dev/null 2>&1 || break
    sleep 0.5
  done
fi

if [ "$OS" = "Darwin" ]; then
  rm -rf "$HOME/Applications/Notes.app"
else
  rm -f "${XDG_CONFIG_HOME:-$HOME/.config}/autostart/notes-app.desktop"
  rm -f "${XDG_DATA_HOME:-$HOME/.local/share}/applications/notes-app.desktop"
fi
rm -f "$WRAPPER"
DESKTOP_DIR="$HOME/Desktop"
if command -v xdg-user-dir >/dev/null 2>&1; then DESKTOP_DIR="$(xdg-user-dir DESKTOP)"; fi
rm -f "$DESKTOP_DIR/Update Notes.command" "$DESKTOP_DIR/notes-update.desktop"
# Only the program files (and the private Node.js copy, if one was installed).
rm -rf "$BASE/program" "$BASE/node"
echo "Notes has been removed. Your notes and settings were left in place."
