#!/usr/bin/env bash
# Builds universal (arm64 + x86_64) Noetrel Core.app and Noetrel-Core-<version>.dmg on macOS.
# Signs with Developer ID Application + notarizes & staples when KC / NOTARY_PROFILE are available.
set -euo pipefail
cd "$(dirname "$0")"
ROOT=../..
NODE_VERSION=v24.22.1
NODE_SHA256_arm64=89c682593d76cd44233fa53b1563264e7de9cbb189cad169135c5b4fadfbc0a7
NODE_SHA256_x64=d132557e7ee2b85af08b0c8c34338e65c6430f2238d01f727728ef42dc83b035
CACHE="${CORE_BUILD_CACHE:-$HOME/Library/Caches/sara-build}"
VERSION=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$ROOT/package.json" | head -1)
[ -n "$VERSION" ] || VERSION="1.0.0"

rm -rf build && mkdir -p "build/Noetrel Core.app/Contents/MacOS" "build/Noetrel Core.app/Contents/Resources"
APP="build/Noetrel Core.app/Contents"

for arch in arm64 x86_64; do
  swiftc -O -swift-version 5 -target "$arch-apple-macos13.0" -framework Cocoa -framework WebKit \
    -o "build/NoetrelCore-$arch" Sources/main.swift
done
lipo -create -output "$APP/MacOS/NoetrelCore" build/NoetrelCore-arm64 build/NoetrelCore-x86_64

cp Info.plist "$APP/Info.plist"
plutil -replace CFBundleShortVersionString -string "$VERSION" "$APP/Info.plist"
plutil -replace CFBundleVersion -string "$VERSION" "$APP/Info.plist"

mkdir -p build/AppIcon.iconset
for s in 16 32 128 256 512; do
  sips -z $s $s AppIcon.png --out "build/AppIcon.iconset/icon_${s}x${s}.png" >/dev/null
  d=$((s * 2)); sips -z $d $d AppIcon.png --out "build/AppIcon.iconset/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns build/AppIcon.iconset -o "$APP/Resources/AppIcon.icns"
cp TrayTemplate.png TrayTemplate@2x.png "$APP/Resources/"

mkdir -p "$CACHE"
for a in arm64 x64; do
  f="node-$NODE_VERSION-darwin-$a.tar.gz"
  if [ ! -f "$CACHE/$f" ]; then
    curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/$f" -o "$CACHE/$f.part" && mv "$CACHE/$f.part" "$CACHE/$f"
  fi
  if [ "$a" = arm64 ]; then want=$NODE_SHA256_arm64; else want=$NODE_SHA256_x64; fi
  echo "$want  $CACHE/$f" | shasum -a 256 -c --quiet -
  rm -rf "build/node-$a" && mkdir -p "build/node-$a" && tar xzf "$CACHE/$f" -C "build/node-$a" --strip-components 1
done
N="$APP/Resources/node"
mkdir -p "$N/bin"
lipo -create -output "$N/bin/node" build/node-arm64/bin/node build/node-x64/bin/node
cp build/node-arm64/LICENSE "$N/LICENSE"

S="$APP/Resources/server"
mkdir -p "$S"
cp -R "$ROOT/src" "$ROOT/web" "$ROOT/skills" "$ROOT/plugins" "$ROOT/clients" "$S/"
cp "$ROOT/package.json" "$ROOT/LICENSE" "$S/"
find "$S" -name '.DS_Store' -delete

SIGN_ID="${CORE_SIGN_ID:-}"
if [ -z "$SIGN_ID" ]; then
  SIGN_ID=$(security find-identity -v -p codesigning | grep -o '"Developer ID Application[^"]*"' | head -1 | tr -d '"' || true)
fi

if [ -n "$SIGN_ID" ]; then
  SIGN=(--force --options runtime --timestamp --sign "$SIGN_ID")
else
  SIGN=(--force --sign -)
fi

codesign "${SIGN[@]}" --entitlements node.entitlements "$N/bin/node"
codesign "${SIGN[@]}" --deep "build/Noetrel Core.app"
codesign --verify --strict --verbose=2 "build/Noetrel Core.app"

STAGE="build/dmg-stage"
rm -rf "$STAGE" && mkdir -p "$STAGE"
cp -R "build/Noetrel Core.app" "$STAGE/"
ln -s /Applications "$STAGE/Applications"

DMG="build/Noetrel-Core-$VERSION.dmg"
rm -f "$DMG"
hdiutil create -volname "Noetrel Core $VERSION" -srcfolder "$STAGE" -ov -format UDZO "$DMG" >/dev/null

if [ -n "$SIGN_ID" ]; then
  codesign --force --timestamp --sign "$SIGN_ID" "$DMG"
  if [ -n "${NOTARY_PROFILE:-}" ]; then
    xcrun notarytool submit "$DMG" --keychain-profile "$NOTARY_PROFILE" ${NOTARY_KEYCHAIN:+--keychain "$NOTARY_KEYCHAIN"} --wait
    xcrun stapler staple "$DMG"
    spctl --assess --type open --context context:primary-signature -vv "$DMG"
  fi
fi

shasum -a 256 "$DMG"
echo "CORE_MAC_BUILD_PASS $DMG"
