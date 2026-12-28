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
wait_for answers
snap() { screencapture -x /tmp/$1.png; sips -s format jpeg -s formatOptions 60 -Z 1100 /tmp/$1.png --out /tmp/$1.jpg >/dev/null; echo "$1"; base64 -b 1000 -i /tmp/$1.jpg | sed 's/^/B64:/'; }
sleep 9; snap SHOT1; sips -s format jpeg -Z 300 app/icon.svg --out /tmp/SHOT3.jpg >/dev/null 2>&1 && { echo SHOT3; base64 -b 1000 -i /tmp/SHOT3.jpg | sed 's/^/B64:/'; }
sleep 1 # The page puts the cursor in the message box once it has loaded.
osascript -e 'tell application "System Events"' -e 'keystroke "hello [edit]"' -e 'key code 36' -e 'end tell' # Return sends it.
wait_for test -s "$folder/notes.txt" # The fake agent wrote it.
sleep 2; snap SHOT2
osascript -e 'tell application id "io.github.micosz.samut" to quit'
wait_for gone

found=$(sqlite3 "$work/data/samut.sqlite" 'SELECT title, workspace, status FROM chats JOIN runs ON chat_id = chats.id')
[ "$found" = "hello [edit]|$folder|succeeded" ] || { echo "unexpected chats: $found" >&2; exit 1; }
if grep -q 'login?t=' "$HOME/Library/Logs/Samut.log"; then echo 'the login token was logged' >&2; exit 1; fi
echo 'Samut.app works'
