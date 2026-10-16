# iris を動かす入れ物。中身（このリポジトリ）は焼き込まず、docker-compose.yml で /app に差し込む。
# そうすると、セッションが iris 自身を書き換えて restart_self したとき、入れ物を作り直さずに反映できる
# （入れ物が終わる → compose が起こし直す → 入口で画面を組み直して起きる）。
#
# 入っているもの:
#   node（本体）・git（セッションの作業とコミット）・openssh-client（機器の上でセッションを動かす）・tini（子の後始末）
#   Claude Code は本体の依存（@anthropic-ai/claude-agent-sdk）に同梱されている

FROM node:24-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends git openssh-client ca-certificates curl ripgrep tini \
  && rm -rf /var/lib/apt/lists/*

# Claude Code は root では許可なしに動かせないので、node（uid 1000）で動かす。
# ホストの普通のユーザー（Ubuntu の最初のユーザーも 1000）と揃うので、差し込んだリポジトリやデータをそのまま読み書きできる
USER node
ENV HOME=/home/node
WORKDIR /app

EXPOSE 3170
ENTRYPOINT ["tini", "--", "sh", "/app/deploy/docker-entrypoint.sh"]
