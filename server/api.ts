// HTTPサーバー（Hono）。画面からの操作を受ける。

import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { EFFORT_LEVELS, HEAD_LABEL, IRIS_DEVICE_ID, type Device, type EffortLevel } from '../shared/types.ts';
import type { App } from './app.ts';
import { APP_DIR, getSettings, saveSettings } from './config.ts';
import { checkModel, checkOllama } from './providers.ts';
import fs from 'node:fs';
import { BUNDLED_CLAUDE_VERSION, DEVICE_ID, checkDevice, ensureKey, installClaude, pushToken } from './devices.ts';
import { listFolder, mainDir, resolveInside } from './folder.ts';
import { ClaudeLogin, CodexLogin } from './login.ts';
import { codexHome } from './heads/codex.ts';
import { readSecrets, writeSecrets } from './secrets.ts';
import { readTurns } from './transcript.ts';
import { answerResult, finishTodo } from './tools.ts';
import { checkFiles, saveUpload, withAttachments } from './uploads.ts';

/** 記憶画面で開けるファイルの大きさ */
const VIEW_LIMIT = 2 * 1024 * 1024;

const WEB_DIST = path.relative(process.cwd(), path.join(APP_DIR, 'web', 'dist')) || '.';

/** 画面から来た機器の登録を確かめて、保存する形にする */
function toDevice(b: any): Omit<Device, 'createdAt'> {
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const id = str(b.id).toLowerCase();
  if (!DEVICE_ID.test(id)) throw new Error('名前は英小文字・数字・- で（先頭は英数字、32文字まで）');
  if (id === IRIS_DEVICE_ID) throw new Error(`「${IRIS_DEVICE_ID}」は iris 自身の名前なので使えない`);
  const os = b.os === 'windows' ? 'windows' : b.os === 'linux' ? 'linux' : null;
  if (!os) throw new Error('OS は linux か windows');
  const host = str(b.host);
  const user = str(b.user);
  if (!/^[\w.:-]+$/.test(host)) throw new Error('ホストが空か、使えない文字がある');
  if (!/^[\w.$-]+$/.test(user)) throw new Error('ユーザーが空か、使えない文字がある');
  const port = b.port ? Number(b.port) : undefined;
  if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536)) throw new Error('ポートが不正');
  return {
    id,
    label: str(b.label) || id,
    os,
    host,
    port,
    user,
    claudePath: str(b.claudePath) || undefined,
    defaultCwd: str(b.defaultCwd) || undefined,
    note: str(b.note) || undefined,
  };
}

/** 知らないエフォートは受け付けない */
const asEffort = (v: unknown): EffortLevel | undefined =>
  (EFFORT_LEVELS as readonly string[]).includes(String(v)) ? (v as EffortLevel) : undefined;

export function startHttp(app: App): void {
  const api = new Hono();

  /** トークンを預かり、登録してある機器にも配る（配れたかは、機器ごとの確かめた結果に出る） */
  const saveToken = (token: string) => {
    writeSecrets(app.config.dataDir, { claudeToken: token || undefined });
    if (!token) return;
    for (const d of app.store.devices) {
      void pushToken(app.config.dataDir, d, token)
        .then(() => checkDevice(app.config.dataDir, d))
        .catch((e: Error) => ({ at: new Date().toISOString(), ok: false, message: `トークンを配れなかった: ${e.message}` }))
        .then((check) => app.store.device(d.id) && app.store.updateDevice(d.id, { check }));
    }
  };
  const login = new ClaudeLogin(saveToken, () => {});
  const codexLogin = new CodexLogin(codexHome(app.config.dataDir), () => app.touch());

  // 合言葉（設定されているときだけ）
  api.use('*', async (c, next) => {
    const token = app.config.authToken;
    if (token && c.req.header('x-iris-token') !== token && c.req.query('token') !== token) {
      return c.json({ error: '合言葉が違う' }, 401);
    }
    await next();
  });

  api.onError((e, c) => c.json({ error: e.message }, 400));

  api.get('/state', (c) => c.json(app.state()));

  // 状態の変化とセッションの動きを流し続ける
  api.get('/events', (c) =>
    streamSSE(c, async (stream) => {
      const send = (data: string) => void stream.writeSSE({ data });
      app.clients.add(send);
      stream.onAbort(() => {
        app.clients.delete(send);
      });
      send(JSON.stringify({ type: 'state', state: app.state() }));
      while (!stream.aborted) await stream.sleep(25_000).then(() => stream.writeSSE({ event: 'ping', data: '' }));
    }),
  );

  // 画面から預かったファイルを置く。置いたパスを、そのままセッションへのメッセージに添える
  api.post('/uploads', async (c) => {
    const file = (await c.req.parseBody()).file;
    if (!(file instanceof File)) throw new Error('ファイルが無い');
    return c.json(await saveUpload(app.config, file));
  });

  // ---- メイン ----
  // メインへのメッセージ。メインがまだ無ければ作る。作業中なら区切りがついたときに届く
  api.post('/main/message', async (c) => {
    const b = await c.req.json();
    const files = checkFiles(app.config, b.files);
    const text = String(b.text ?? '').trim();
    if (!text && !files.length) throw new Error('メッセージを書いて');
    const main = app.runner.ensureMain();
    return c.json({ result: app.runner.send(main.id, { text: withAttachments(text, files), source: 'user', at: new Date().toISOString() }) });
  });

  api.post('/main/model', async (c) => {
    const b = await c.req.json();
    return c.json(app.runner.setMainModel(String(b.modelId ?? '')));
  });

  // メインに実際に送られた中身（中継が残したもの）
  api.get('/relay/latest', (c) => c.json(app.relay.latestMain() ?? null));
  api.get('/relay/recent', (c) => c.json(app.relay.recent()));
  api.get('/relay/entry/:id', (c) => {
    const e = app.relay.entry(c.req.param('id'));
    return e ? c.json(e) : c.json({ error: '無い' }, 404);
  });

  // メインの専用フォルダ（見るだけ）
  api.get('/main/files', (c) => c.json(listFolder(mainDir(app.config))));
  api.get('/main/file', (c) => {
    const file = resolveInside(mainDir(app.config), c.req.query('path') ?? '');
    const st = fs.statSync(file);
    if (st.isDirectory()) throw new Error('フォルダは開けない');
    if (st.size > VIEW_LIMIT) throw new Error(`大きすぎて開けない（${st.size}バイト）`);
    return c.json({ path: c.req.query('path'), size: st.size, mtime: st.mtime.toISOString(), text: fs.readFileSync(file, 'utf8') });
  });

  api.get('/sessions/:id/transcript', (c) => {
    const s = app.store.session(c.req.param('id'));
    if (!s) return c.json({ error: 'セッションが見つからない' }, 404);
    return c.json({ session: s, turns: readTurns(app.config.dataDir, s, Number(c.req.query('from')) || 1) });
  });

  // セッション画面からの返信。作業中なら区切りがついたときに届く
  api.post('/sessions/:id/message', async (c) => {
    const b = await c.req.json();
    const files = checkFiles(app.config, b.files);
    const text = String(b.text ?? '').trim();
    if (!text && !files.length) throw new Error('メッセージを書いて');
    return c.json({
      result: app.runner.send(c.req.param('id'), {
        text: withAttachments(text, files),
        source: 'user',
        at: new Date().toISOString(),
      }),
    });
  });

  api.post('/sessions/:id/stop', (c) => {
    app.runner.stop(c.req.param('id'));
    return c.json({ ok: true });
  });

  // 考える量の切り替え。動いている最中でも変えられる（null で既定に戻す）
  api.post('/sessions/:id/effort', async (c) => {
    const b = await c.req.json();
    const effort = b.effort === null ? null : asEffort(b.effort);
    if (effort === undefined) throw new Error('知らないエフォート');
    return c.json(app.runner.setEffort(c.req.param('id'), effort));
  });

  // タスク画面：結果への返事・確認、ToDo を済ませる
  api.post('/results/:sessionId/answer', async (c) => c.json(answerResult(app, c.req.param('sessionId'), await c.req.json())));
  api.post('/results/:sessionId/seen', (c) => {
    app.store.updateResult(c.req.param('sessionId'), { seen: true });
    return c.json({ ok: true });
  });
  api.post('/todos/:id/done', async (c) => c.json(finishTodo(app, c.req.param('id'), await c.req.json())));

  // ---- 機器 ----
  api.get('/devices/key', async (c) => c.json({ publicKey: await ensureKey(app.config.dataDir), claudeVersion: BUNDLED_CLAUDE_VERSION }));
  api.post('/devices', async (c) => {
    const d = toDevice(await c.req.json());
    return c.json(app.store.addDevice({ ...d, createdAt: new Date().toISOString() }));
  });
  api.put('/devices/:id', async (c) => {
    const cur = app.store.device(c.req.param('id'));
    if (!cur) throw new Error('機器が見つからない');
    const d = toDevice({ ...(await c.req.json()), id: cur.id });
    // つなぎ方が変わったら、前に確かめた結果は当てにならない
    return c.json(app.store.updateDevice(cur.id, { ...d, check: undefined }));
  });
  api.delete('/devices/:id', (c) => c.json({ ok: app.store.removeDevice(c.req.param('id')) }));
  api.post('/devices/:id/check', async (c) => {
    const d = app.store.device(c.req.param('id'));
    if (!d) throw new Error('機器が見つからない');
    const check = await checkDevice(app.config.dataDir, d);
    return c.json(app.store.updateDevice(d.id, { check }));
  });
  // iris が預かっているトークンを機器に置く
  api.post('/devices/:id/token', async (c) => {
    const d = app.store.device(c.req.param('id'));
    if (!d) throw new Error('機器が見つからない');
    const token = readSecrets(app.config.dataDir).claudeToken;
    if (!token) throw new Error('Claude のトークンがまだ登録されていない（設定で登録する）');
    await pushToken(app.config.dataDir, d, token);
    return c.json(app.store.updateDevice(d.id, { check: await checkDevice(app.config.dataDir, d) }));
  });
  // 機器に Claude Code を入れる（iris と同じ版）
  api.post('/devices/:id/install', async (c) => {
    const d = app.store.device(c.req.param('id'));
    if (!d) throw new Error('機器が見つからない');
    const log = await installClaude(app.config.dataDir, d);
    return c.json({ device: app.store.updateDevice(d.id, { check: await checkDevice(app.config.dataDir, d) }), log });
  });

  // ---- 秘密（書くだけ。中身は返さない） ----
  api.get('/secrets', (c) => c.json({ claudeToken: !!readSecrets(app.config.dataDir).claudeToken }));
  api.put('/secrets', async (c) => {
    const b = await c.req.json();
    if (typeof b.claudeToken === 'string') saveToken(b.claudeToken.trim());
    return c.json({ claudeToken: !!readSecrets(app.config.dataDir).claudeToken });
  });

  // ---- 頭（Claude・Codex）とログイン ----
  // Claude は setup-token を擬似端末で動かし、トークンを預かる（画面には返さない）。Codex は device-auth で、ログインは iris 専用の置き場所に書かれる
  const logins = { claude: login, codex: codexLogin };
  const loginOf = (head: string) => {
    if (head !== 'claude' && head !== 'codex') throw new Error('知らない頭');
    return logins[head];
  };
  api.get('/heads', async (c) =>
    c.json([
      { id: 'claude', label: HEAD_LABEL.claude, loggedIn: !!readSecrets(app.config.dataDir).claudeToken },
      { id: 'codex', label: HEAD_LABEL.codex, loggedIn: await codexLogin.loggedIn() },
    ]),
  );
  api.get('/login/:head', (c) => c.json(loginOf(c.req.param('head')).state));
  api.post('/login/:head/start', async (c) => c.json(await loginOf(c.req.param('head')).start()));
  api.post('/login/claude/code', async (c) => c.json(login.submit(String((await c.req.json()).code ?? ''))));
  api.post('/login/:head/cancel', (c) => {
    const l = loginOf(c.req.param('head'));
    l.stop();
    l.state = { status: 'idle' };
    return c.json(l.state);
  });

  // 設定
  api.get('/settings', (c) => c.json(getSettings(app.config)));
  api.put('/settings', async (c) => {
    const s = saveSettings(app.config, await c.req.json());
    app.touch();
    return c.json(s);
  });
  api.post('/settings/check-ollama', async (c) => {
    const b = await c.req.json();
    return c.json(await checkOllama(String(b.host ?? app.config.ollamaHost)));
  });
  api.post('/settings/check-model', async (c) => {
    const b = await c.req.json();
    return c.json(await checkModel(b.model ?? {}, String(b.host ?? app.config.ollamaHost), app.config.dataDir));
  });

  // ~/.iris/files に置いた画像を返す。画面の Markdown から、そのまま画像として読める
  api.get('/files/:name', async (c) => {
    const name = c.req.param('name');
    const ext = name.split('.').pop()?.toLowerCase() ?? '';
    const types: Record<string, string> = {
      svg: 'image/svg+xml',
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
    };
    if (!/^[A-Za-z0-9._-]+$/.test(name) || !types[ext]) return c.json({ error: '見られない名前' }, 400);
    try {
      const data = await readFile(path.join(app.config.dataDir, 'files', name));
      return c.body(new Uint8Array(data), 200, { 'Content-Type': types[ext], 'Cache-Control': 'no-cache' });
    } catch {
      return c.json({ error: '無い' }, 404);
    }
  });

  const root = new Hono();
  root.route('/api', api);
  root.use('/*', serveStatic({ root: WEB_DIST }));
  root.get('*', serveStatic({ root: WEB_DIST, path: 'index.html' })); // 画面の中の移動（#/...）はすべて index.html

  serve({ fetch: root.fetch, port: app.config.port, hostname: app.config.host });
}
