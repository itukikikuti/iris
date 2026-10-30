#!/bin/sh
# 入れ物の入口。依存を（変わったときだけ）入れ、画面を組んでから本体を起こす。
# 本体が終わる（設定画面の「再起動」ボタンなど）と入れ物も終わり、compose が起こし直してまたここから始まる。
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
git config --global --get-all safe.directory 2>/dev/null | grep -qx /app || git config --global --add safe.directory /app

# gh でログインしてあれば、git の push も gh の資格情報で通し、コミットの名前もその GitHub のアカウントにする
if gh auth status >/dev/null 2>&1; then
  gh auth setup-git >/dev/null 2>&1 || true
  if [ -z "$(git config --global user.email)" ]; then
    login=$(gh api user -q .login 2>/dev/null || true)
    id=$(gh api user -q .id 2>/dev/null || true)
    if [ -n "$login" ] && [ -n "$id" ]; then
      git config --global user.name "$login"
      git config --global user.email "$id+$login@users.noreply.github.com"
    fi
  fi
fi

# 画面を組めなくても、前に組んだ画面があればそれで起こす（ここで止まると、画面から直せないまま起き直しを繰り返すので）
if ! npm run build --silent; then
  if [ -f web/dist/index.html ]; then
    echo "[iris] 画面を組めなかった。前に組んだ画面のまま起こす（web/dist の持ち主・書き込めるかを確かめて）" >&2
  else
    echo "[iris] 画面を組めず、前に組んだ画面も無い" >&2
    exit 1
  fi
fi
exec node --no-warnings server/main.ts
