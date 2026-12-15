#!/bin/sh
set -e
cd "$(dirname "$0")/.."
# Run the build before collecting the credential. Never put the key in an argument.
npm run build
if [ -z "$DASHSCOPE_API_KEY" ]; then
  [ -t 0 ] || { echo 'Set DASHSCOPE_API_KEY or start in an interactive terminal.' >&2; exit 1; }
  original=$(stty -g)
  trap 'stty "$original"' EXIT
  trap 'exit 1' HUP INT TERM
  printf '千问 AI 平台 API Key（不回显）> ' >&2
  stty -echo
  IFS= read -r DASHSCOPE_API_KEY
  stty "$original"
  trap - EXIT HUP INT TERM
  printf '\n' >&2
  [ -n "$DASHSCOPE_API_KEY" ] || exit 1
  export DASHSCOPE_API_KEY
fi
export SKYDIVE_VOICE_START=1
exec node scripts/launch.mjs
