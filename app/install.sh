#!/bin/sh
# Builds Protheon.app, which runs the code in this folder. Run it again after moving the folder.
# install.sh [FOLDER [ENTRY]]: ENTRY is what the app runs, for tests.
set -eu
repo=$(cd "$(dirname "$0")/.." && pwd -P)
target="${1:-/Applications}/Protheon.app"
old="${1:-/Applications}/Samut.app" # The app's name until December 2026.
entry="${2:-src/main.ts}"
id=io.github.micosz.samut
node=$(command -v node)
if ! xcrun --find swiftc >/dev/null 2>&1; then
  echo "Apple's Command Line Tools are needed. Run xcode-select --install, then try again" >&2
  exit 1
fi

is_ours() { [ "$(defaults read "$1/Contents/Info" CFBundleIdentifier 2>/dev/null)" = "$id" ]; }
if [ -e "$target" ] && ! is_ours "$target"; then
  echo "$target already exists and is not this app, so it was left alone" >&2
  exit 1
fi
if pgrep -qf "^($target|$old)/Contents/MacOS/"; then
  echo 'Quit the app first, then run this again' >&2
  exit 1
fi

work=$(mktemp -d)
trap 'rm -rf "${work:?}"' EXIT
app="$work/Protheon.app"
resources="$app/Contents/Resources"
mkdir -p "$resources" "$app/Contents/MacOS"
xcrun swiftc -swift-version 5 -O -o "$app/Contents/MacOS/Protheon" "$repo/app/main.swift"
cp "$repo/app/Info.plist" "$app/Contents/Info.plist"

quote() { printf "'%s'" "$(printf %s "$1" | sed "s/'/'\\\\''/g")"; }
cat > "$resources/start.sh" <<END
# Apps opened from Finder do not get the terminal's PATH.
export PATH=$(quote "$(dirname "$node")"):"\$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" LANG=en_US.UTF-8
cd $(quote "$repo") || exit 1
exec $(quote "$node") $(quote "$entry")
END

mkdir "$work/icon.iconset"
for size in 16 32 128 256 512; do
  sips -s format png -z $size $size "$repo/app/icon.svg" --out "$work/icon.iconset/icon_${size}x$size.png" >/dev/null
  sips -s format png -z $((size * 2)) $((size * 2)) "$repo/app/icon.svg" --out "$work/icon.iconset/icon_${size}x$size@2x.png" >/dev/null
done
iconutil -c icns "$work/icon.iconset" -o "$resources/icon.icns"

xattr -cr "$app"
codesign --force --sign - "$app" 2>/dev/null
codesign --verify --strict "$app"

if [ -e "$target" ]; then rm -rf "${target:?}"; fi
ditto "$app" "$target"
if is_ours "$old"; then rm -rf "${old:?}"; fi
echo "Installed: $target"
