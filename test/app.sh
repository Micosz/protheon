#!/bin/sh
# Builds Samut.app with the fake agents, opens a folder with it, sends a message and quits. It needs a Mac with a screen, and Terminal needs
# the Accessibility permission to press keys. Quit Samut first. It uses its own data folder and port.
set -eu
repo=$(cd "$(dirname "$0")/.." && pwd -P)
work=$(mktemp -d)
folder=$(mktemp -d "$HOME/samut-app-test-XXXXXX")
app="$work/Samut.app"
finish() {
  code=$?
  pkill -f "^$app/Contents/MacOS/" || true
  [ $code = 0 ] || { echo 'FAILED'; cat "$HOME/Library/Logs/Samut.log"; } >&2
  rm -rf "${work:?}" "${folder:?}"
}
trap finish EXIT
wait_for() { for _ in $(seq 120); do if "$@" >/dev/null 2>&1; then return; fi; sleep 0.5; done; echo "timed out: $*" >&2; exit 1; }
answers() { curl -sf http://127.0.0.1:4788/; }
gone() { ! pgrep -f "^$app/Contents/MacOS/" && ! answers; }

sh "$repo/app/install.sh" "$work" test/dev-fake.ts
open -a "$app" --env SAMUT_DATA_DIR="$work/data" --env SAMUT_WORKSPACES_DIR="$work/workspaces" --env SAMUT_PORT=4788 "$folder"
snap() { screencapture -x "$work/s.png"; sips -Z 900 -s format jpeg -s formatOptions 45 "$work/s.png" --out "$work/s.jpg" >/dev/null; echo "SHOT$1"; base64 -b 120 -i "$work/s.jpg" | sed 's/^/B64:/'; }
wait_for answers
for i in 1 2 3 4 5 6 7 8 9; do screencapture -x "$work/p$i.png"; sleep 0.4; done
for i in 1 2 3 4 5 6 7 8 9; do sips -Z 700 -s format jpeg -s formatOptions 45 "$work/p$i.png" --out "$work/s.jpg" >/dev/null; echo "SHOT$i"; base64 -b 120 -i "$work/s.jpg" | sed 's/^/B64:/'; done
sleep 8 # The page puts the cursor in the message box once the opening is over.
osascript -e 'tell application "System Events"' -e 'keystroke "hello [edit]"' -e 'key code 36' -e 'end tell' # Return sends it.
wait_for test -s "$folder/notes.txt" # The fake agent wrote it.
sleep 2
osascript -e 'tell application id "io.github.micosz.samut" to quit'
wait_for gone

found=$(sqlite3 "$work/data/samut.sqlite" 'SELECT title, workspace, status FROM chats JOIN runs ON chat_id = chats.id')
[ "$found" = "hello [edit]|$folder|succeeded" ] || { echo "unexpected chats: $found" >&2; exit 1; }
if grep -q 'login?t=' "$HOME/Library/Logs/Samut.log"; then echo 'the login token was logged' >&2; exit 1; fi
echo 'Samut.app works'
