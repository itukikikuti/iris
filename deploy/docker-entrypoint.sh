#!/bin/sh
# 入れ物の入口。依存を（変わったときだけ）入れ、画面を組んでから本体を起こす。
# 本体が終わる（restart_self など）と入れ物も終わり、compose が起こし直してまたここから始まる。
set -e
cd /app

# 依存は package-lock.json が変わったときだけ入れ直す（node_modules は差し込んだリポジトリの中に置く）
lock=$(sha256sum package-lock.json | cut -d' ' -f1)
if [ ! -f node_modules/.iris-lock ] || [ "$(cat node_modules/.iris-lock)" != "$lock" ]; then
  echo "[iris] 依存を入れる"
  npm ci --no-audit --no-fund
  echo "$lock" > node_modules/.iris-lock
fi

# セッションが /app で git を使えるように（持ち主の確認で止まらないように）
git config --global --add safe.directory /app 2>/dev/null || true

npm run build --silent
exec node --no-warnings server/main.ts
