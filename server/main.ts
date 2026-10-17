import fs from 'node:fs';
import { startHttp } from './api.ts';
import { App } from './app.ts';
import { loadConfig } from './config.ts';

const config = loadConfig();
fs.mkdirSync(config.defaultCwd, { recursive: true });
const app = new App(config);
// メインセッションの送信は中継を通るので、中継を先に起こしてからセッションを動かす
await app.relay.start();
await app.mcpHttp.start();
app.runner.start();
startHttp(app);

console.log(`[iris] 起きた: http://${config.host}:${config.port}`);
console.log(`[iris] データ: ${config.dataDir}`);
console.log(`[iris] モデル: ${config.models.map((m) => m.id).join(', ')}（既定 ${config.defaultModelId}）`);
