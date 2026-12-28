#!/bin/sh
# Builds Samut.app, which runs the code in this folder. Run it again after moving the folder.
set -eu
repo=$(cd "$(dirname "$0")/.." && pwd -P)
target="${1:-/Applications}/Samut.app"
id=io.github.micosz.samut
node=$(command -v node)

if [ -e "$target" ] && [ "$(defaults read "$target/Contents/Info" CFBundleIdentifier 2>/dev/null)" != "$id" ]; then
  echo "มี $target อยู่แล้ว และไม่ใช่แอปนี้ จึงไม่เขียนทับ" >&2
  exit 1
fi
if pgrep -qf "^$target/Contents/MacOS/"; then
  echo 'ปิด Samut ก่อน แล้วรันใหม่' >&2
  exit 1
fi

work=$(mktemp -d)
trap 'rm -rf "${work:?}"' EXIT
app="$work/Samut.app"
osacompile -s -o "$app" "$repo/app/samut.applescript"
resources="$app/Contents/Resources"

quote() { printf "'%s'" "$(printf %s "$1" | sed "s/'/'\\\\''/g")"; }
cat > "$resources/start.sh" <<END
# Apps opened from Finder do not get the terminal's PATH.
export PATH=$(quote "$(dirname "$node")"):"\$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" LANG=en_US.UTF-8
cd $(quote "$repo") || exit 1
exec $(quote "$node") src/main.ts
END

mkdir "$work/icon.iconset"
for size in 16 32 128 256 512; do
  sips -s format png -z $size $size "$repo/app/icon.svg" --out "$work/icon.iconset/icon_${size}x$size.png" >/dev/null
  sips -s format png -z $((size * 2)) $((size * 2)) "$repo/app/icon.svg" --out "$work/icon.iconset/icon_${size}x$size@2x.png" >/dev/null
done
rm -f "$resources/Assets.car"
iconutil -c icns "$work/icon.iconset" -o "$resources/applet.icns"

plist="$app/Contents/Info.plist"
plutil -replace CFBundleIdentifier -string "$id" "$plist"
plutil -remove CFBundleIconName "$plist" 2>/dev/null || true
xattr -cr "$app"
chmod a-w "$resources/Scripts/main.scpt" # An applet saves its variables here, which would break the signature.
codesign --force --sign - "$app" 2>/dev/null
codesign --verify --strict "$app"

if [ -e "$target" ]; then rm -rf "${target:?}"; fi
ditto "$app" "$target"
echo "ติดตั้งแล้ว: $target"
