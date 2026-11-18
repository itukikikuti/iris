# iris を動かす入れ物。中身（このリポジトリ）は焼き込まず、docker-compose.yml で /app に差し込む。
# そうすると、セッションが iris 自身を書き換えたあと、設定画面の「再起動」ボタンで入れ物を作り直さずに反映できる
# （入れ物が終わる → compose が起こし直す → 入口で画面を組み直して起きる）。Dockerfile と docker-compose.yml の変更だけは作り直しが要る。
#
# 入っているもの:
#   node（本体）・git（セッションの作業とコミット）・gh（GitHub への push や PR）・openssh-client（セッションがデバイスに SSH で入って作業する）・tini（子の後始末）
#   procps（Claude Code が、止めるときに自分の起こしたシェルを ps で探して片づける）
#   Claude Code は本体の依存（@anthropic-ai/claude-code）に同梱されている

FROM node:24-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends git openssh-client ca-certificates curl ripgrep tini procps \
  && rm -rf /var/lib/apt/lists/*

# GitHub CLI（公式の apt の置き場所から）。ログインは入れ物の外に残す（GH_CONFIG_DIR。docker-compose.yml）
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/*

# Claude Code は root では許可なしに動かせないので、node（uid 1000）で動かす。
# ホストの普通のユーザー（Ubuntu の最初のユーザーも 1000）と揃うので、差し込んだリポジトリやデータをそのまま読み書きできる
USER node
ENV HOME=/home/node
WORKDIR /app

EXPOSE 3170
ENTRYPOINT ["tini", "--", "sh", "/app/deploy/docker-entrypoint.sh"]
