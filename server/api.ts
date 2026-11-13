// HTTPサーバー（Hono）。画面からの操作を受ける。

import crypto from 'node:crypto';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { EFFORT_LEVELS, IRIS_DEVICE_ID, type Device, type DeviceCheck, type EffortLevel, type TurnInput } from '../shared/types.ts';
import type { App } from './app.ts';
import { APP_DIR, getSettings, saveCallConfig, saveSettings, saveWorkDefault } from './config.ts';
import fs from 'node:fs';
import { DEVICE_ID, checkConnection, ensureKey } from './devices.ts';
import { contentOf, readTurnPage, readTurns, slimTurn, turnImage, type ContentBlock } from './transcript.ts';
import { callSettings, createRealtimeSession, loadAsr, setOpenAiKey, speakable, synthesize, transcribe } from './call.ts';
import { answerResult, finishTodo, settleApproval } from './tools.ts';
import { checkBody } from './self.ts';
import { MAX_UPLOAD_BYTES, checkFiles, saveUpload, withAttachments } from './uploads.ts';
import { imageHeaders, resolveImage } from './images.ts';
import { FileError, IMAGE_TYPES, listDir, rawImage, readFileContent } from './files.ts';

/** 合言葉を、かかる時間で中身が漏れない形で比べる */
function sameSecret(given: string | undefined, secret: string): boolean {
  if (given === undefined) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}

/** 記録を少しずつ送るときの、1回の中身の上限（文字数。画像は URL にしてから数える） */
const TRANSCRIPT_PAGE_CHARS = 2_000_000;
/** 記録の画像として返す種類（SVG は返さない） */
const RASTER_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

const WEB_DIST = path.relative(process.cwd(), path.join(APP_DIR, 'web', 'dist')) || '.';

/** 画面から来た機器の登録を確かめて、保存する形にする */
function toDevice(b: Record<string, unknown>): Omit<Device, 'createdAt'> {
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const id = str(b.id).toLowerCase();
  if (!DEVICE_ID.test(id)) throw new Error('名前は英小文字・数字・- で入力してください（先頭は英数字、32 文字まで）');
  if (id === IRIS_DEVICE_ID) throw new Error(`「${IRIS_DEVICE_ID}」は iris 自身の名前のため使えません`);
  const os = b.os === 'windows' ? 'windows' : b.os === 'linux' ? 'linux' : null;
  if (!os) throw new Error('OS は linux か windows を指定してください');
  const host = str(b.host);
  const user = str(b.user);
  // 先頭が - だと ssh のオプションに化けるので、先頭は英数字か _ に限る
  if (!/^[\w][\w.:-]*$/.test(host)) throw new Error('ホストが空か、使えない文字が含まれています（先頭は英数字）');
  if (!/^[\w][\w.$-]*$/.test(user)) throw new Error('ユーザーが空か、使えない文字が含まれています（先頭は英数字）');
  const port = b.port ? Number(b.port) : undefined;
  if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536)) throw new Error('ポートが正しくありません');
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

  /** 機器を確かめる：SSH でつながるか、入れている頭（プラグイン）ごとに、その機器の上で動かせるか */
  const checkDevice = async (d: Device): Promise<DeviceCheck> => {
    const check = await checkConnection(app.config.dataDir, d);
    if (!check.ok) return check;
    const heads: DeviceCheck['heads'] = {};
    for (const p of app.plugins.enabled()) {
      if (!p.device) continue;
      heads[p.id] = await p.device.status(d, app.plugins.host(p.id)).catch((e: Error) => ({ ready: false, message: e.message }));
    }
    return { ...check, heads };
  };
  const deviceOf = (id: string) => {
    const d = app.store.device(id);
    if (!d) throw new Error('デバイスが見つかりません');
    return d;
  };
  /** 画面から送られたメッセージ（本文と添付）を、セッションに渡す形にする */
  const userInput = (b: { text?: unknown; files?: unknown }): TurnInput => {
    const files = checkFiles(app.config, b.files);
    const text = String(b.text ?? '').trim();
    if (!text && !files.length) throw new Error('メッセージを入力してください');
    return { text: withAttachments(text, files), source: 'user', at: new Date().toISOString() };
  };
  const pluginOf = (id: string) => {
    const p = app.plugins.get(id);
    if (!p) throw new Error(`プラグインが見つかりません: ${id}`);
    return p;
  };

  // 合言葉（設定されているときだけ）
  api.use('*', async (c, next) => {
    const token = app.config.authToken;
    if (token && !sameSecret(c.req.header('x-iris-token'), token) && !sameSecret(c.req.query('token'), token)) {
      return c.json({ error: 'アクセストークンが正しくありません' }, 401);
    }
    await next();
  });

  // ほかのサイトの頁から、利用者のブラウザ経由で書き換えの要求を送らせない（CSRF）。
  // ブラウザは Sec-Fetch-Site を必ず付ける。付けない呼び手（サーバーからの呼び出し・curl・別の入れ物の bot）は、これまでどおり通る
  api.use('*', async (c, next) => {
    const site = c.req.header('sec-fetch-site');
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && (site === 'cross-site' || site === 'same-site')) {
      return c.json({ error: 'ほかのサイトからのリクエストは受け付けません' }, 403);
    }
    await next();
  });

  // 失敗は画面にそのまま返す。入力の間違いだけでなく中の失敗（書き込めない等）もここに来るので、記録にも残す
  api.onError((e, c) => {
    console.error(`[iris] ${c.req.method} ${c.req.path}: ${e.message}`);
    return c.json({ error: e.message }, 400);
  });

  api.get('/state', (c) => c.json(app.state()));

  // Create a work session for an external caller.
  api.post('/sessions', async (c) => {
    const b = await c.req.json();
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error('Invalid input');
    const allowed = new Set(['title', 'message', 'modelId', 'effort']);
    if (Object.keys(b).some((key) => !allowed.has(key))) throw new Error('Unexpected field');
    if (typeof b.title !== 'string' || !b.title.trim() || b.title.length > 200) throw new Error('Invalid title');
    if (typeof b.message !== 'string' || !b.message.trim() || b.message.length > 8000) throw new Error('Invalid message');
    if (b.modelId !== undefined && (typeof b.modelId !== 'string' || !b.modelId.trim() || b.modelId.length > 200)) throw new Error('Invalid modelId');
    const effort = b.effort === undefined ? undefined : asEffort(b.effort);
    if (b.effort !== undefined && effort === undefined) throw new Error('Invalid effort');
    const session = app.runner.createSession({
      title: b.title.trim(),
      message: b.message.trim(),
      modelId: b.modelId?.trim() ?? app.config.workDefault?.modelId,
      effort: effort ?? app.config.workDefault?.effort,
      source: 'user',
    });
    return c.json({ id: session.id }, 201);
  });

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
  api.post('/uploads', bodyLimit({ maxSize: MAX_UPLOAD_BYTES + 1024 * 1024, onError: (c) => c.json({ error: 'ファイルが大きすぎます。32MB まで添付できます' }, 413) }), async (c) => {
    const file = (await c.req.parseBody()).file;
    if (!(file instanceof File)) throw new Error('ファイルが見つかりません');
    return c.json(await saveUpload(app.config, file));
  });

  // ---- メイン ----
  // メインへのメッセージ。メインがまだ無ければ作る。作業中なら区切りがついたときに届く
  api.post('/main/message', async (c) => {
    const input = userInput(await c.req.json());
    const main = app.runner.ensureMain();
    return c.json({ result: app.runner.send(main.id, input) });
  });

  // ---- 通話 ----
  // 画面の調査ログ
  api.post('/call/log', async (c) => {
    const line = String((await c.req.json()).line ?? '').slice(0, 2000);
    fs.appendFileSync(path.join(app.config.dataDir, 'call-debug.log'), `${line}\n`);
    return c.json({ ok: true });
  });

  // 音声通話の設定（API キーの中身は返さない）
  api.get('/call/settings', (c) => c.json(callSettings(app.config.dataDir, app.config.call)));

  // 音声通話のモデルと声を変える
  api.put('/call/settings', async (c) => {
    saveCallConfig(app.config, await c.req.json());
    return c.json(callSettings(app.config.dataDir, app.config.call));
  });

  // OpenAI の API キーを預かる（保存するだけで、画面には返さない）
  api.put('/call/key', async (c) => {
    const b = await c.req.json();
    setOpenAiKey(app.config.dataDir, String(b.value ?? ''));
    return c.json(callSettings(app.config.dataDir, app.config.call));
  });

  api.delete('/call/key', (c) => {
    setOpenAiKey(app.config.dataDir, '');
    return c.json(callSettings(app.config.dataDir, app.config.call));
  });

  // Realtime の短時間トークンを作る。長く使える API キーはブラウザに渡さない
  api.post('/call/realtime/session', async (c) => c.json(await createRealtimeSession(app.config.dataDir, app.config.call)));

  // 発信したら、認識モデルを先に読み込んでおく
  api.post('/call/warm', (c) => {
    void loadAsr(app.config.dataDir).catch(() => {});
    return c.json({ ok: true });
  });

  // 話した声（16kHz の Float32 PCM）を文字にする
  api.post('/call/stt', async (c) => {
    const buf = await c.req.arrayBuffer();
    if (buf.byteLength < 3200 || buf.byteLength > 16000 * 4 * 120) throw new Error('音声の長さが正しくありません');
    return c.json({ text: await transcribe(new Float32Array(buf), app.config.dataDir) });
  });

  // 文字を声（mp3）にする
  api.post('/call/tts', async (c) => {
    const text = speakable(String((await c.req.json()).text ?? '')).slice(0, 1500);
    if (!text) throw new Error('読み上げるテキストがありません');
    return new Response(new Uint8Array(await synthesize(text)), { headers: { 'content-type': 'audio/mpeg' } });
  });

  // 通話の発言を送る。sessionId が無ければ、通話専用のセッションを新しく作る（メインの会話を汚さない）。返事は /call/reply で受け取る
  api.post('/call/say', async (c) => {
    const b = await c.req.json();
    const text = String(b.text ?? '').trim();
    if (!text) throw new Error('音声を認識できませんでした');
    const at = new Date().toISOString();
    if (!b.sessionId) {
      const t = new Date();
      const title = `通話 ${t.getMonth() + 1}/${t.getDate()} ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
      const s = app.runner.createSession({
        title,
        message: `（これは音声通話。話し言葉で短く返す。記号・URL・コードは声で読めないので避ける。相手の言葉は音声認識なので、聞き間違いがありうる）\n${text}`,
        source: 'user',
      });
      return c.json({ id: s.id, from: 1 });
    }
    const s = app.store.session(String(b.sessionId));
    if (!s) throw new Error('セッションが見つかりません');
    // 動いている最中に届いたものは、待っている分とまとめて次の1ターンになる。どちらでも返事は次のターンから
    const from = s.turns + 1;
    app.runner.send(s.id, { text, source: 'user', at });
    return c.json({ id: s.id, from });
  });

  api.get('/call/reply', (c) => {
    const s = app.store.session(c.req.query('id') ?? '');
    if (!s) return c.json({ error: 'セッションが見つかりません' }, 404);
    const from = Number(c.req.query('from')) || 1;
    const turns = readTurns(app.config.dataDir, s, from);
    const text = turns
      .flatMap((t) => t.events)
      .filter((ev) => ev.type === 'assistant' && !ev.parent_tool_use_id)
      .flatMap((ev) => ((contentOf(ev) ?? []) as ContentBlock[]).filter((x) => x.type === 'text' && x.text?.trim()).map((x) => x.text!.trim()))
      .join('\n');
    return c.json({ done: s.status !== 'running' && s.turns >= from && !s.queue.length, text });
  });

  api.post('/main/model', async (c) => {
    const b = await c.req.json();
    return c.json(app.runner.setMainModel(String(b.modelId ?? '')));
  });

  // モデルを種類とモデル名で指す。設定に無ければ足して、そのモデルの id を返す
  const ensureModelId = (body: { kind?: unknown; name?: unknown; label?: unknown }): string => {
    const kind = String(body.kind ?? '').trim() || 'claude';
    const name = String(body.name ?? '').trim();
    let m = app.config.models.find((x) => x.kind === kind && x.name === name);
    if (!m) {
      const id = `${kind}-${name.replace(/[^\w.-]+/g, '-') || 'default'}`;
      const label = String(body.label ?? '').trim() || name || kind;
      saveSettings(app.config, { models: [...app.config.models, { id, label, kind, name }], defaultModelId: app.config.defaultModelId });
      m = app.config.models.find((x) => x.id === id)!;
    }
    return m.id;
  };
  api.post('/main/claude-model', async (c) => {
    const meta = app.runner.setMainModel(ensureModelId(await c.req.json()));
    app.touch();
    return c.json(meta);
  });
  // ---- エージェント（メインと同じ種類のセッション。分野ごとに作る） ----
  // { name, description?, model?: { kind, name, label }, effort? }。モデルは Claude のものだけ（省略時はメインと同じ決め方）。最初のメッセージは /sessions/:id/message で送る
  api.post('/teams', async (c) => {
    const b = await c.req.json();
    const m = b.model && typeof b.model === 'object' ? b.model : undefined;
    if (m && app.plugins.forKind(String(m.kind ?? '').trim() || 'claude')?.plugin.id !== 'claude') throw new Error('エージェントは Claude のモデルのみ使用できます');
    const effort = b.effort === undefined || b.effort === null || b.effort === '' ? undefined : asEffort(b.effort);
    if (b.effort && effort === undefined) throw new Error('不明なエフォートです');
    const meta = app.runner.createTeam({
      name: b.name,
      description: typeof b.description === 'string' ? b.description.slice(0, 500) : undefined,
      modelId: m ? ensureModelId(m) : undefined,
      effort,
    });
    return c.json(meta, 201);
  });
  // 役割を変える { description }
  api.patch('/teams/:id', async (c) => {
    const b = await c.req.json();
    return c.json(app.runner.updateTeam(c.req.param('id'), { description: typeof b.description === 'string' ? b.description.slice(0, 500) : undefined }));
  });
  // 一覧から外す（専用フォルダと記録は残る）
  api.delete('/teams/:id', (c) => {
    app.runner.removeTeam(c.req.param('id'));
    return c.json({ ok: true });
  });

  api.post('/sessions/:id/claude-model', async (c) => {
    const meta = app.runner.setSessionModel(c.req.param('id'), ensureModelId(await c.req.json()));
    app.touch();
    return c.json(meta);
  });

  // セッションの画像。path はファイルの絶対パスか、作業ディレクトリ（メインとエージェントはワークスペース）からの相対パス。
  // 画面の Markdown の `![説明](パス)` は、ここを指す URL に直して読む。出せる場所は files.ts が決める（ファイル画面と同じ）
  api.get('/sessions/:id/image', async (c) => {
    const s = app.store.session(c.req.param('id'));
    if (!s) return c.json({ error: 'セッションが見つかりません' }, 404);
    try {
      const { file, type } = resolveImage(app, s, c.req.query('path') ?? '');
      return c.body(new Uint8Array(await readFile(file)), 200, imageHeaders(type, path.basename(file)));
    } catch (e) {
      if (e instanceof FileError) return c.json({ error: e.message }, e.status);
      return c.json({ error: '画像を読み込めませんでした' }, 404);
    }
  });

  // ファイル画面（見るだけ）。path はデータの置き場所からの相対パスか絶対パス。見られる範囲は files.ts が決める。
  // 中身は JSON の文字列で返し、HTML としてブラウザに解釈させない（直接開かれても動かないよう CSP sandbox・nosniff も付ける）
  const fsHeaders = {
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'private, no-cache',
  };
  const fsFail = (e: unknown) => {
    const err = e instanceof FileError ? e : new FileError(404, '読み込めませんでした');
    return new Response(JSON.stringify({ error: err.message }), { status: err.status, headers: { ...fsHeaders, 'Content-Type': 'application/json' } });
  };
  api.get('/fs/list', (c) => {
    try {
      return c.json(listDir(app.config, c.req.query('path') ?? ''), 200, fsHeaders);
    } catch (e) {
      return fsFail(e);
    }
  });
  api.get('/fs/read', (c) => {
    try {
      return c.json(readFileContent(app.config, c.req.query('path') ?? ''), 200, fsHeaders);
    } catch (e) {
      return fsFail(e);
    }
  });
  // 画像だけ、そのままの形で返す（<img> で読む）。ほかの種類は返さない
  api.get('/fs/raw', async (c) => {
    try {
      const { file, type } = rawImage(app.config, c.req.query('path') ?? '');
      return c.body(new Uint8Array(await readFile(file)), 200, imageHeaders(type, path.basename(file)));
    } catch (e) {
      return fsFail(e);
    }
  });

  api.get('/sessions/:id/transcript', (c) => {
    const s = app.store.session(c.req.param('id'));
    if (!s) return c.json({ error: 'セッションが見つかりません' }, 404);
    const dataDir = app.config.dataDir;
    // limit があれば、before（無ければ最後）より前を新しい方から少しずつ。from なら、そこから最後まで（繋ぎ直したときの取り直し）
    const limit = Number(c.req.query('limit'));
    if (limit > 0) {
      const before = Number(c.req.query('before')) || s.turns + 1;
      return c.json({ session: s, turns: readTurnPage(dataDir, s, before, Math.min(limit, 200), TRANSCRIPT_PAGE_CHARS) });
    }
    return c.json({ session: s, turns: readTurns(dataDir, s, Number(c.req.query('from')) || 1).map((t) => slimTurn(s.id, t)) });
  });

  // 記録の中の画像（Read で読んだ画像など）。記録を送るときは base64 の代わりに、ここを指す URL を入れる
  api.get('/sessions/:id/turn-image', (c) => {
    const s = app.store.session(c.req.param('id'));
    if (!s) return c.json({ error: 'セッションが見つかりません' }, 404);
    const turn = Number(c.req.query('turn'));
    const n = Number(c.req.query('n'));
    if (!Number.isInteger(turn) || turn < 1 || turn > s.turns || !Number.isInteger(n) || n < 0) return c.json({ error: '画像が見つかりません' }, 404);
    const img = turnImage(app.config.dataDir, s.id, turn, n);
    if (!img || !RASTER_TYPES.has(img.type)) return c.json({ error: '画像が見つかりません' }, 404);
    // 書き終えたターンの画像は変わらない
    return c.body(new Uint8Array(img.data), 200, { ...imageHeaders(img.type), 'Cache-Control': 'private, max-age=604800' });
  });

  // セッション画面からの返信。作業中なら区切りがついたときに届く
  api.post('/sessions/:id/message', async (c) => {
    const input = userInput(await c.req.json());
    return c.json({ result: app.runner.send(c.req.param('id'), input) });
  });

  api.post('/sessions/:id/stop', (c) => {
    app.runner.stop(c.req.param('id'));
    return c.json({ ok: true });
  });

  // 考える量の切り替え。動いている最中でも変えられる（null で既定に戻す）
  api.post('/sessions/:id/effort', async (c) => {
    const b = await c.req.json();
    const effort = b.effort === null ? null : asEffort(b.effort);
    if (effort === undefined) throw new Error('不明なエフォートです');
    return c.json(app.runner.setEffort(c.req.param('id'), effort));
  });

  // タスク画面：結果への返事・確認、ToDo を済ませる
  api.post('/results/:sessionId/answer', async (c) => c.json(answerResult(app, c.req.param('sessionId'), await c.req.json())));
  api.post('/results/:sessionId/seen', (c) => {
    app.store.updateResult(c.req.param('sessionId'), { seen: true });
    return c.json({ ok: true });
  });
  api.post('/todos/:id/done', async (c) => c.json(finishTodo(app, c.req.param('id'), await c.req.json())));
  // 会話のカード：start_session の許可・拒否
  api.post('/approvals/:id/approve', (c) => c.json(settleApproval(app, c.req.param('id'), true)));
  api.post('/approvals/:id/reject', (c) => c.json(settleApproval(app, c.req.param('id'), false)));

  // ---- 機器 ----
  api.get('/devices/key', async (c) => c.json({ publicKey: await ensureKey(app.config.dataDir) }));
  api.post('/devices', async (c) => {
    const d = toDevice(await c.req.json());
    return c.json(app.store.addDevice({ ...d, createdAt: new Date().toISOString() }));
  });
  api.put('/devices/:id', async (c) => {
    const cur = app.store.device(c.req.param('id'));
    if (!cur) throw new Error('デバイスが見つかりません');
    const d = toDevice({ ...(await c.req.json()), id: cur.id });
    // つなぎ方が変わったら、前に確かめた結果は当てにならない
    return c.json(app.store.updateDevice(cur.id, { ...d, check: undefined }));
  });
  api.delete('/devices/:id', (c) => c.json({ ok: app.store.removeDevice(c.req.param('id')) }));
  api.post('/devices/:id/check', async (c) => {
    const d = deviceOf(c.req.param('id'));
    return c.json(app.store.updateDevice(d.id, { check: await checkDevice(d) }));
  });
  // その頭（プラグイン）を機器に入れる（Claude なら Claude Code を iris と同じ版で）
  api.post('/devices/:id/install/:plugin', async (c) => {
    const d = deviceOf(c.req.param('id'));
    const p = pluginOf(c.req.param('plugin'));
    if (!p.device?.install) throw new Error(`${p.label} はデバイスにインストールできません`);
    const log = await p.device.install(d, app.plugins.host(p.id));
    return c.json({ device: app.store.updateDevice(d.id, { check: await checkDevice(d) }), log });
  });
  // その頭のログインを機器に配る（Claude ならトークン）
  api.post('/devices/:id/prepare/:plugin', async (c) => {
    const d = deviceOf(c.req.param('id'));
    const p = pluginOf(c.req.param('plugin'));
    if (!p.device?.prepare) throw new Error(`${p.label} には同期するログイン情報がありません`);
    await p.device.prepare(d, app.plugins.host(p.id));
    return c.json(app.store.updateDevice(d.id, { check: await checkDevice(d) }));
  });

  // ---- プラグイン（頭）：入れる・外す・ログイン ----
  api.get('/plugins', async (c) => c.json(await app.plugins.info()));
  // 使用量をまとめて取り直す（メーターをクリックしたときなど）。直前に取れたばかりのものは省く
  api.post('/usage/refresh', async (c) => {
    await app.plugins.refreshAllUsage();
    return c.json(await app.plugins.info());
  });
  api.post('/plugins/:id/enable', async (c) => {
    app.plugins.setEnabled(pluginOf(c.req.param('id')).id, true);
    return c.json(await app.plugins.info());
  });
  api.post('/plugins/:id/disable', async (c) => {
    app.plugins.setEnabled(pluginOf(c.req.param('id')).id, false);
    return c.json(await app.plugins.info());
  });
  const loginOf = (id: string) => {
    const p = pluginOf(id);
    if (!p.login) throw new Error(`${p.label} にはログインがありません`);
    return { p, login: p.login, host: app.plugins.host(p.id) };
  };
  api.get('/plugins/:id/login', (c) => c.json(loginOf(c.req.param('id')).login.state?.() ?? { status: 'idle' }));
  api.post('/plugins/:id/login/start', async (c) => {
    const { p, login, host } = loginOf(c.req.param('id'));
    if (!login.start) throw new Error(`${p.label} は画面からログインできません（キーを貼り付けてください）`);
    // account を指せば、そのアカウントのログインし直し。無ければアカウントを足す
    const b = await c.req.json().catch(() => ({}));
    return c.json(await login.start(host, typeof b?.account === 'string' ? b.account : undefined));
  });
  // 画面から貼ってもらったコード（Claude）。トークンを預かったら、登録してある機器にも配る
  api.post('/plugins/:id/login/code', async (c) => {
    const { p, login } = loginOf(c.req.param('id'));
    if (!login.submit) throw new Error(`${p.label} ではコードの入力は不要です`);
    return c.json(login.submit(String((await c.req.json()).code ?? '')));
  });
  api.post('/plugins/:id/login/cancel', (c) => {
    const { login } = loginOf(c.req.param('id'));
    login.cancel?.();
    return c.json(login.state?.() ?? { status: 'idle' });
  });
  // 手でトークンなどを貼る（書くだけ。中身は返さない）
  api.put('/plugins/:id/secret', async (c) => {
    const { p, login, host } = loginOf(c.req.param('id'));
    if (!login.setSecret) throw new Error(`${p.label} にはトークンを貼り付ける項目がありません`);
    await login.setSecret(host, String((await c.req.json()).value ?? ''));
    void app.plugins.refreshUsage(p.id);
    app.touch();
    return c.json(await app.plugins.info());
  });
  // ---- アカウント（複数のアカウントを持てるプラグイン） ----
  const accountsOf = (id: string) => {
    const p = pluginOf(id);
    if (!p.accounts) throw new Error(`${p.label} はアカウントを複数追加できません`);
    return { p, accounts: p.accounts, host: app.plugins.host(p.id) };
  };
  api.post('/plugins/:id/accounts/:account/activate', async (c) => {
    const { p, accounts, host } = accountsOf(c.req.param('id'));
    await accounts.activate(host, c.req.param('account'));
    void app.plugins.refreshUsage(p.id);
    return c.json(await app.plugins.info());
  });
  api.post('/plugins/:id/accounts/:account/rename', async (c) => {
    const { accounts, host } = accountsOf(c.req.param('id'));
    await accounts.rename(host, c.req.param('account'), String((await c.req.json()).label ?? ''));
    return c.json(await app.plugins.info());
  });
  api.post('/plugins/:id/accounts/:account/usage', async (c) => {
    const { accounts, host } = accountsOf(c.req.param('id'));
    await accounts.refreshUsage(host, c.req.param('account'));
    return c.json(await app.plugins.info());
  });
  api.delete('/plugins/:id/accounts/:account', async (c) => {
    const { p, accounts, host } = accountsOf(c.req.param('id'));
    await accounts.remove(host, c.req.param('account'));
    void app.plugins.refreshUsage(p.id);
    return c.json(await app.plugins.info());
  });
  // プラグインの設定（Ollama の場所など）
  api.put('/plugins/:id/settings', async (c) => {
    app.plugins.setValues(pluginOf(c.req.param('id')).id, await c.req.json());
    return c.json(await app.plugins.info());
  });
  // 登録してある機器に、その頭のログインを配り直す（ログインし直したあとに）
  api.post('/plugins/:id/prepare-devices', async (c) => {
    const p = pluginOf(c.req.param('id'));
    if (!p.device?.prepare) throw new Error(`${p.label} には同期するログイン情報がありません`);
    const results: Record<string, string> = {};
    for (const d of app.store.devices) {
      try {
        await p.device.prepare(d, app.plugins.host(p.id));
        results[d.id] = '同期しました';
      } catch (e) {
        results[d.id] = (e as Error).message;
      }
      app.store.updateDevice(d.id, { check: await checkDevice(d) });
    }
    return c.json(results);
  });

  // 設定
  api.get('/settings', (c) => c.json(getSettings(app.config)));
  api.put('/settings', async (c) => {
    const s = saveSettings(app.config, await c.req.json());
    app.touch();
    return c.json(s);
  });
  api.put('/settings/work-default', async (c) => {
    const b = await c.req.json();
    // モデルは種類と名前で指せる
    if (b.kind && b.modelId === undefined) b.modelId = ensureModelId(b);
    saveWorkDefault(app.config, b);
    app.touch();
    return c.json(getSettings(app.config));
  });
  // モデルが実際に答えるか（そのモデルの頭のプラグインが確かめる）
  api.post('/settings/check-model', async (c) => {
    const b = await c.req.json();
    const m = { kind: String(b.model?.kind ?? ''), name: String(b.model?.name ?? '') };
    const found = app.plugins.forKind(m.kind);
    if (!found) return c.json({ ok: false, message: `種類「${m.kind}」を実行するプラグインがインストールされていません` });
    if (!found.plugin.checkModel) return c.json({ ok: true, message: '確認する方法がありません' });
    return c.json(await found.plugin.checkModel(m, app.plugins.host(found.plugin.id)));
  });
  // その種類で選べるモデルの一覧（設定画面の候補）
  api.get('/settings/models/:kind', async (c) => {
    try {
      return c.json({ ok: true, models: await app.plugins.listModels(c.req.param('kind')) });
    } catch (e) {
      return c.json({ ok: false, models: [], message: (e as Error).message });
    }
  });

  // 設定画面の「再起動」。確かめて（壊れていれば再起動しない）、動いているセッションの区切りで再起動する
  api.post('/restart', async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const reason = String(b?.reason ?? '設定画面の再起動ボタン').slice(0, 200);
    const r = await checkBody();
    if (!r.ok) throw new Error(`確認に失敗したため再起動しませんでした\n${r.log}`);
    app.runner.restartWhenIdle(reason);
    app.touch();
    return c.json({ ok: true, log: r.log });
  });

  // ~/.iris/files に置いた画像を返す。画面の Markdown から、そのまま画像として読める
  api.get('/files/:name', async (c) => {
    const name = c.req.param('name');
    const ext = name.split('.').pop()?.toLowerCase() ?? '';
    const type = IMAGE_TYPES[ext];
    if (!/^[A-Za-z0-9._-]+$/.test(name) || !type) return c.json({ error: 'このファイル名は表示できません' }, 400);
    try {
      const data = await readFile(path.join(app.config.dataDir, 'files', name));
      return c.body(new Uint8Array(data), 200, imageHeaders(type, name));
    } catch {
      return c.json({ error: '見つかりません' }, 404);
    }
  });

  const root = new Hono();
  root.route('/api', api);
  root.use('/*', serveStatic({ root: WEB_DIST }));
  root.get('*', serveStatic({ root: WEB_DIST, path: 'index.html' })); // 画面の中の移動（#/...）はすべて index.html

  serve({ fetch: root.fetch, port: app.config.port, hostname: app.config.host });
}
