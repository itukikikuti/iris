#!/usr/bin/env bash
# iris をこのユーザーに入れて常駐させる（Ubuntu / sudo 不要）。何度実行してもよい。
#   Node.js・Ollama は ~/.local に、Claude Code は Node.js の中に入れる。
#   systemd のユーザーサービスとして iris と ollama を動かす。
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
PREFIX="$HOME/.local"
NODE_MAJOR="${NODE_MAJOR:-24}"
export PATH="$PREFIX/node/bin:$PREFIX/ollama/bin:$PREFIX/bin:$PATH"

say() { printf '\n== %s\n' "$*"; }

say "Node.js $NODE_MAJOR"
if ! node --version 2>/dev/null | grep -q "^v$NODE_MAJOR\."; then
  file=$(curl -fsSL "https://nodejs.org/dist/latest-v$NODE_MAJOR.x/SHASUMS256.txt" | awk '/linux-x64.tar.xz$/ {print $2}')
  rm -rf "$PREFIX/node" && mkdir -p "$PREFIX/node"
  curl -fsSL "https://nodejs.org/dist/latest-v$NODE_MAJOR.x/$file" | tar -xJ -C "$PREFIX/node" --strip-components=1
fi
node --version

say "Claude Code（Claude のモデルを使うときのログイン用。iris 自身は同梱の Claude Code で動く）"
npm install -g @anthropic-ai/claude-code >/dev/null
claude --version

say "Ollama（CPU で動かす分だけ。GPU 用のライブラリは入れない）"
if [ ! -x "$PREFIX/ollama/lib/ollama/llama-server" ]; then
  mkdir -p "$PREFIX/ollama"
  curl -fsSL https://ollama.com/download/ollama-linux-amd64.tar.zst |
    tar --zstd -x -C "$PREFIX/ollama" --exclude='lib/ollama/cuda_*' --exclude='lib/ollama/rocm*' --exclude='lib/ollama/vulkan'
fi
ollama --version 2>/dev/null | tail -1 || true

systemctl --user start ollama.service 2>/dev/null || true

say "以前の名前（allama）からの引っ越し"
# 古いサービスが動いたままだと、データを移している最中に書き込まれる。止めて外す
if [ -f "$HOME/.config/systemd/user/allama.service" ]; then
  systemctl --user disable --now allama.service 2>/dev/null || true
  rm -f "$HOME/.config/systemd/user/allama.service"
  echo "allama.service を止めて外した"
fi
# データは ~/.allama → ~/.iris。先に移さないと、下で空の ~/.iris ができてしまう
if [ -d "$HOME/.allama" ] && [ ! -e "$HOME/.iris" ]; then
  mv "$HOME/.allama" "$HOME/.iris"
  echo "データを ~/.iris へ移した"
fi

say "iris"
cd "$APP_DIR"
npm ci
npm run build
# 設定はデータと同じ ~/.iris に置く（本体のフォルダに古い config.json があれば、本体がそこへ移す）
mkdir -p "$HOME/.iris"
if [ ! -f "$HOME/.iris/config.json" ] && [ ! -f config.json ]; then
  cp config.example.json "$HOME/.iris/config.json"
fi
# 秘書が自分でコミットするときの名前（未設定のときだけ）
git config user.name >/dev/null || git config user.name iris
git config user.email >/dev/null || git config user.email iris@localhost

say "systemd（ユーザーサービス）"
mkdir -p "$HOME/.config/systemd/user"
sed "s#%APP_DIR%#$APP_DIR#g" deploy/iris.service >"$HOME/.config/systemd/user/iris.service"
cp deploy/ollama.service "$HOME/.config/systemd/user/ollama.service"
systemctl --user daemon-reload
systemctl --user enable --now ollama.service
systemctl --user enable iris.service
systemctl --user restart iris.service
systemctl --user --no-pager status iris.service | head -5

cat <<'EOF'

入れ終わった。
- ログを見る:       journalctl --user -u iris -f
- Ollama にサインイン（初回だけ）: ollama signin
- ログアウト中も動かすには、一度だけ: sudo loginctl enable-linger "$USER"
EOF
