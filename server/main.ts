import fs from 'node:fs';
import { startHttp } from './api.ts';
import { App } from './app.ts';
import { moveLegacyLogins } from './migrate.ts';
import { loadConfig } from './config.ts';

const config = loadConfig();
fs.mkdirSync(config.defaultCwd, { recursive: true });
const app = new App(config);
// メインセッションの送信は中継を通るので、中継を先に起こしてからセッションを動かす
await app.relay.start();
await app.mcpHttp.start();
// 頭（プラグイン）を読み込んでから、セッションを動かす。以前の置き場所のログインは、先にプラグインの置き場所へ移す
moveLegacyLogins(config.dataDir);
await app.plugins.load();
app.runner.start();
startHttp(app);

console.log(`[iris] 起きた: http://${config.host}:${config.port}`);
console.log(`[iris] データ: ${config.dataDir}`);
console.log(`[iris] モデル: ${config.models.map((m) => m.id).join(', ')}（既定 ${config.defaultModelId}）`);
