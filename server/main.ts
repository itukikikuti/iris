import fs from 'node:fs';
import { startHttp } from './api.ts';
import { App } from './app.ts';
import { moveLegacyLogins } from './migrate.ts';
import { loadConfig } from './config.ts';

// 拾われなかった失敗で、動いている全部のセッションごと落ちないようにする（記録だけ残して動き続ける）。
// ただし起きる途中の失敗と、待ち受けができない失敗（ポートが使われている等）は、これまでどおり終わって起こし直してもらう
let booted = false;
const fatal = (e: unknown) => !booted || ['EADDRINUSE', 'EACCES', 'EADDRNOTAVAIL'].includes((e as NodeJS.ErrnoException)?.code ?? '');
process.on('unhandledRejection', (e) => {
  console.error('[iris] 拾われなかった失敗（Promise）:', e);
  if (fatal(e)) process.exit(1);
});
process.on('uncaughtException', (e) => {
  console.error('[iris] 拾われなかった失敗:', e);
  if (fatal(e)) process.exit(1);
});

const config = loadConfig();
fs.mkdirSync(config.defaultCwd, { recursive: true });
const app = new App(config);
await app.mcpHttp.start();
// 頭（プラグイン）を読み込んでから、セッションを動かす。以前の置き場所のログインは、先にプラグインの置き場所へ移す
moveLegacyLogins(config.dataDir);
await app.plugins.load();
app.runner.start();
startHttp(app);
console.log(`[iris] 起きた: http://${config.host}:${config.port}`);
// 再起動を待つ間に届いたメッセージは、名前解決が通るのを少し待ってから渡す
void app.runner.resumeQueued();
booted = true;

console.log(`[iris] データ: ${config.dataDir}`);
console.log(`[iris] モデル: ${config.models.map((m) => m.id).join(', ')}（既定 ${config.defaultModelId}）`);
