// iris が預かる秘密（Claude のトークン）。設定とは別のファイルに、本人だけが読める形で置く。
// 画面からは書くだけで、中身は返さない（置いてあるかどうかだけ返す）。

import fs from 'node:fs';
import path from 'node:path';
import { readJson } from './util.ts';

interface Secrets {
  /** `claude setup-token` で作った長期のトークン。iris の中のセッションと、機器の上のセッションが使う */
  claudeToken?: string;
}

const file = (dataDir: string) => path.join(dataDir, 'secrets.json');

export function readSecrets(dataDir: string): Secrets {
  return readJson<Secrets>(file(dataDir), {});
}

export function writeSecrets(dataDir: string, patch: Secrets): void {
  const next = { ...readSecrets(dataDir), ...patch };
  if (!next.claudeToken) delete next.claudeToken;
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = `${file(dataDir)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file(dataDir));
}

/** iris の中で動く Claude Code に渡す環境変数（トークンがあるときだけ） */
export function claudeTokenEnv(dataDir: string): Record<string, string> {
  const t = readSecrets(dataDir).claudeToken;
  return t ? { CLAUDE_CODE_OAUTH_TOKEN: t } : {};
}
