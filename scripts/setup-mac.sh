#!/bin/sh
# Install the optional DSH runtime without changing any system commands.
set -eu
cd "$(dirname "$0")/.."
if [ "$(uname -s)/$(uname -m)" != "Darwin/arm64" ]; then
  echo 'Set DSH_BIN to an absolute path to an existing DSH 0.3.0-rc.2 CLI on this platform.' >&2
  exit 1
fi
mkdir -p .local/host
if [ ! -e .local/host/package.json ]; then
  printf '%s\n' '{"name":"skydive-host-smoke","private":true}' > .local/host/package.json
fi
npm install --prefix .local/host --cache .local/npm-cache --registry=https://registry.npmjs.org/ \
  --ignore-scripts --no-audit --no-fund --save-exact node-bin-darwin-arm64@24.24.0 @deepseek-ai/dsh@0.3.0-rc.2
runtime=.local/host/node_modules
"$runtime/node-bin-darwin-arm64/bin/node" "$runtime/@deepseek-ai/dsh/lib/bin.js" --version
set -- "$runtime"/@deepseek-ai/dsh-cua-macos/native/bin/darwin-arm64/*/'DSH Computer Use.app'
test "$#" -eq 1 && test -d "$1" || exit 1
codesign --verify --deep --strict "$1"
printf 'Verified helper: %s/%s\n' "$PWD" "$1"
