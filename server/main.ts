import fs from 'node:fs';
import { startHttp } from './api.ts';
import { App } from './app.ts';
import { loadConfig } from './config.ts';

const config = loadConfig();
fs.mkdirSync(config.defaultCwd, { recursive: true });
const app = new App(config);
// メインセッションの送信は中継を通るので、中継を先に起こしてからセッションを動かす
await app.relay.start();
app.runner.start();
startHttp(app);

console.log(`[allama] 起きた: http://${config.host}:${config.port}`);
console.log(`[allama] データ: ${config.dataDir}`);
console.log(`[allama] モデル: ${config.models.map((m) => m.id).join(', ')}（既定 ${config.defaultModelId}）`);
