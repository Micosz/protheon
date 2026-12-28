#!/bin/sh
# Builds Samut.app, opens a folder with it, creates a chat and quits. It needs a Mac with a screen, and Terminal needs
# the Accessibility permission to press keys. Quit Samut first. It uses its own data folder and port.
set -eu
repo=$(cd "$(dirname "$0")/.." && pwd -P)
work=$(mktemp -d)
folder=$(mktemp -d "$HOME/samut-app-test-XXXXXX")
app="$work/Samut.app"
finish() {
  code=$?
  pkill -f "^$app/Contents/MacOS/" || true
  [ $code = 0 ] || { echo 'FAILED'; cat "$HOME/Library/Logs/Samut.log" "$work/err"; } >&2
  rm -rf "${work:?}" "${folder:?}"
}
trap finish EXIT
wait_for() { for _ in $(seq 120); do if "$@" >/dev/null 2>&1; then return; fi; sleep 0.5; done; echo "timed out: $*" >&2; exit 1; }
answers() { curl -sf http://127.0.0.1:4788/; }
gone() { ! pgrep -f "^$app/Contents/MacOS/" && ! answers; }

sh "$repo/app/install.sh" "$work"
open -a "$app" --stderr "$work/err" --env SAMUT_DATA_DIR="$work/data" --env SAMUT_WORKSPACES_DIR="$work/workspaces" --env SAMUT_PORT=4788 "$folder"
wait_for answers
sleep 5 # The page asks for the chat's name once it has loaded.
[ -z "${SCREENSHOT:-}" ] || screencapture -x "$SCREENSHOT-1.png"
osascript -e 'tell application "System Events" to key code 36' # Return creates the chat.
sleep 3
[ -z "${SCREENSHOT:-}" ] || screencapture -x "$SCREENSHOT-2.png"
osascript -e 'tell application id "io.github.micosz.samut" to quit'
wait_for gone

found=$(sqlite3 "$work/data/samut.sqlite" 'SELECT title, workspace FROM chats')
[ "$found" = "$(basename "$folder")|$folder" ] || { echo "unexpected chats: $found" >&2; exit 1; }
if grep -q 'login?t=' "$HOME/Library/Logs/Samut.log"; then echo 'the login token was logged' >&2; exit 1; fi
echo 'Samut.app works'
