#!/usr/bin/env bash
# Install or update Notes (macOS, Linux, Raspberry Pi): the one way in, first time or any time.
#   ./update.sh          pull, build, install over any older copy, launch
# See scripts/update.mjs for what it does and its options.

# Everything is in a function, read in full before it runs: "git pull" may
# replace this file part-way through.
main() {
  local here pause=0 arg d
  local -a args=()
  here="$(cd "$(dirname "$0")" && pwd)"
  for arg in "$@"; do
    # Used by the desktop shortcut, so an error stays on screen.
    if [ "$arg" = "--pause-on-error" ]; then pause=1; else args+=("$arg"); fi
  done

  node_ok() {
    command -v node >/dev/null 2>&1 &&
      node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)' 2>/dev/null
  }
  if ! node_ok; then
    # The installer's private copy, the usual places, or nvm (desktop launchers have a short PATH).
    for d in "${XDG_DATA_HOME:-$HOME/.local/share}/notes-app/node/bin" "$HOME/Library/Application Support/notes-app/node/bin" /usr/local/bin /opt/homebrew/bin; do
      if [ -x "$d/node" ]; then
        PATH="$d:$PATH"
        node_ok && break
      fi
    done
    if ! node_ok && [ -s "$HOME/.nvm/nvm.sh" ]; then . "$HOME/.nvm/nvm.sh"; fi
  fi

  local status=0
  if command -v node >/dev/null 2>&1; then
    node "$here/scripts/update.mjs" ${args[@]+"${args[@]}"} || status=$?
  else
    echo "Error: Node.js 22.13 or newer is needed. Install it from https://nodejs.org, then run this again." >&2
    status=1
  fi
  if [ "$status" != 0 ] && [ "$pause" = 1 ]; then
    read -r -p "The update did not finish. Press Enter to close. " _ || true
  fi
  return "$status"
}

main "$@"; exit
