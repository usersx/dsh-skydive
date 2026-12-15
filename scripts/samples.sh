#!/bin/sh
# Synthetic local inputs only. No screen capture, microphone or network.
set -eu
cd "$(dirname "$0")/.."
mkdir -p .local
generate() {
  say -v Tingting -o ".local/$1.aiff" "$2"
  ffmpeg -nostdin -loglevel error -y -i ".local/$1.aiff" -ac 1 -ar 16000 -f s16le ".local/$1.pcm"
  test -s ".local/$1.pcm" || { echo 'No speech generated. Check the Tingting voice.' >&2; exit 1; }
}
generate calc '请帮我计算，一百二十三乘以四百五十六。'
generate correct '改一下，请计算一百二十三乘以七百八十九。'
generate frame '请计算图片中显示的乘法算式。'
swiftc -module-cache-path .local/swift-cache scripts/test-frame.swift -o .local/test-frame
.local/test-frame > .local/calc.jpg
test -s .local/calc.jpg
