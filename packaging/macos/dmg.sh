#!/bin/bash
# Assina o GCP-Calc.app e gera o .dmg. Uso: packaging/macos/dmg.sh <GCP-Calc.app> <saida.dmg>
set -euo pipefail
cd "$(dirname "$0")/../.."
APP="$1"; DMG="$2"
ID=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Contents/Info.plist")
# O requisito fixo pelo identificador faz o macOS reconhecer as próximas versões como o mesmo
# programa: as permissões concedidas continuam valendo depois de cada atualização.
codesign --force --sign - --options runtime --entitlements src-tauri/Entitlements.plist \
  --identifier "$ID" -r="designated => identifier \"$ID\"" "$APP"
codesign --verify --deep --strict "$APP"
# confere o que faz o pedido do microfone aparecer
codesign -d --entitlements - --xml "$APP" 2>/dev/null | grep -q com.apple.security.device.audio-input
/usr/libexec/PlistBuddy -c 'Print :NSMicrophoneUsageDescription' "$APP/Contents/Info.plist" >/dev/null
codesign -d -r- "$APP" 2>&1 | grep -q "identifier \"$ID\""

STAGE=$(mktemp -d); trap 'rm -rf "$STAGE"' EXIT
ditto "$APP" "$STAGE/GCP-Calc.app"
ln -s /Applications "$STAGE/Aplicativos"
rm -f "$DMG"
# folga explícita: o cálculo automático do hdiutil às vezes fica pequeno e dá "sem espaço"
SIZE=$(( $(du -sm "$STAGE" | cut -f1) * 12 / 10 + 30 ))
for attempt in 1 2 3 4; do
  hdiutil create -volname GCP-Calc -srcfolder "$STAGE" -fs HFS+ -size "${SIZE}m" -ov -format UDZO "$DMG" && break
  test "$attempt" -lt 4; sleep $((attempt * 10)) # hdiutil às vezes responde "Resource busy"
done
hdiutil verify -quiet "$DMG"
echo "ok: $DMG"
