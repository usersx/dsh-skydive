#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
bundle=".local/Skydive Lab.app/Contents"
mkdir -p "$bundle/MacOS"
swiftc -module-cache-path .local/swift-cache native/lab.swift -o "$bundle/MacOS/SkydiveLab"
cat > "$bundle/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>io.github.usersx.dsh-skydive.lab</string>
<key>CFBundleExecutable</key><string>SkydiveLab</string>
<key>CFBundleName</key><string>Skydive Lab</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
codesign --force --sign - ".local/Skydive Lab.app"
