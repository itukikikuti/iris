// セッションに渡す、この仕組みの道具（サーバーの中に置く MCP サーバー）と、タスク画面からの返事の処理。
//   メイン … 専用フォルダの読み書きと、セッションを作る・送ることだけ（標準の道具は渡さない）
//   作ったセッション … 結果を出す・あなたのToDo・仕組みの再起動（標準の道具はすべて使える）

import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { IRIS_DEVICE_ID, RESULT_LABEL, type SessionResult, type Todo } from '../shared/types.ts';
import { irisDevice } from './devices.ts';
import type { App } from './app.ts';
import { listFolder, mainDir, relInside, resolveInside } from './folder.ts';
import { checkBody } from './self.ts';
import { checkFiles, withAttachments } from './uploads.ts';
import { nowIso, shortId } from './util.ts';

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };
/** 道具1つ（名前・説明・入力の形・処理） */
interface ToolDef {
  name: string;
  description: string;
  shape: z.ZodRawShape;
  handler: (args: any) => Promise<ToolResult>;
}

const tool = <S extends z.ZodRawShape>(name: string, description: string, shape: S, handler: (args: z.infer<z.ZodObject<S>>) => Promise<ToolResult>): ToolDef => ({
  name,
  description,
  shape,
  handler,
});

/** iris の道具の MCP サーバー。どの頭にも同じものを渡す（SDK の中に入れるか、HTTP で出すかは頭の側が決める） */
function irisServer(tools: ToolDef[]): McpServer {
  const server = new McpServer({ name: 'iris', version: '0.5.0' });
  for (const t of tools) server.registerTool(t.name, { description: t.description, inputSchema: t.shape }, t.handler as any);
  return server;
}

const text = (t: string): ToolResult => ({ content: [{ type: 'text', text: t }] });
const fail = (t: string): ToolResult => ({ content: [{ type: 'text', text: t }], isError: true });

/** 一度に読めるファイルの大きさ */
const READ_LIMIT = 512 * 1024;

/** 道具の中で投げられたものは、道具のエラーとして返す */
const guard =
  <A,>(fn: (a: A) => ToolResult | Promise<ToolResult>) =>
  async (a: A) => {
    try {
      return await fn(a);
    } catch (e) {
      return fail((e as Error).message);
    }
  };

function parseTime(s: string | undefined): string | undefined {
  if (!s) return undefined;
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) throw new Error(`時刻の形式が不正: ${s}`);
  return new Date(ms).toISOString();
}

/**
 * メインセッションの道具。
 * Claude の頭では、読む・書く・探すは標準の道具（専用フォルダの中だけに絞る）を使うので、ここには消すだけを置く。
 * Codex の頭ではシェルを使わせないので、読む・書く・探すもここに置く
 */
export function createMainTools(app: App, sessionId: string, withFileTools = false) {
  const { store, runner, config } = app;
  const root = mainDir(config);
  const at = (p: string) => resolveInside(root, p);
  const models = config.models.map((m) => `${m.id}（${m.label}）`).join('、');
  // 登録した機器。セッションをその機器の上で動かせる
  // 使える機器。最初にあるのが iris 自身（既定）
  const devices = [irisDevice(config), ...store.devices]
    .map((d) => `- ${d.id}: ${d.label}（${d.os === 'windows' ? 'Windows' : 'Linux'}、作業フォルダの既定 ${d.defaultCwd || 'ホーム'}）${d.note ? ` … ${d.note}` : ''}`)
    .join('\n');

  /** 専用フォルダの中を読む・書く・探す道具（Codex の頭のときだけ） */
  const fileTools = () => [
      tool(
        'list_files',
        `専用フォルダ（${root}）の中身を、下の階層まで並べる。`,
        { path: z.string().optional().describe('並べるフォルダ（専用フォルダからの相対パス。省略で全体）') },
        guard(async (a) => {
          const items = listFolder(root, a.path ?? '');
          if (!items.length) return text('（空）');
          return text(items.map((e) => (e.dir ? `${e.path}/` : `${e.path}（${e.size}バイト）`)).join('\n'));
        }),
      ),
      tool(
        'read_file',
        '専用フォルダの中のファイルを読む。',
        {
          path: z.string().describe('ファイル（専用フォルダからの相対パス）'),
          offset: z.number().int().min(1).optional().describe('読み始める行（1から）'),
          limit: z.number().int().min(1).optional().describe('読む行数'),
        },
        guard(async (a) => {
          const file = at(a.path);
          const st = fs.statSync(file);
          if (st.isDirectory()) return fail('フォルダは読めない（list_files を使う）');
          if (st.size > READ_LIMIT && !a.offset && !a.limit) return fail(`大きすぎる（${st.size}バイト）。offset と limit で分けて読む`);
          const lines = fs.readFileSync(file, 'utf8').split('\n');
          const from = (a.offset ?? 1) - 1;
          const part = lines.slice(from, a.limit ? from + a.limit : undefined);
          return text(part.join('\n') || '（空のファイル）');
        }),
      ),
      tool(
        'write_file',
        '専用フォルダの中にファイルを書く（無ければ作り、あれば丸ごと置き換える）。途中のフォルダも作る。',
        { path: z.string().describe('ファイル（専用フォルダからの相対パス）'), content: z.string().describe('中身') },
        guard(async (a) => {
          const file = at(a.path);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, a.content);
          return text(`書いた: ${relInside(root, file)}`);
        }),
      ),
      tool(
        'edit_file',
        '専用フォルダの中のファイルの一部を置き換える。old_string はファイルの中でちょうど1か所に当たる必要がある（replace_all なら全部）。',
        {
          path: z.string().describe('ファイル（専用フォルダからの相対パス）'),
          old_string: z.string().describe('置き換える前の文字列'),
          new_string: z.string().describe('置き換えた後の文字列'),
          replace_all: z.boolean().optional().describe('当たる所をすべて置き換える'),
        },
        guard(async (a) => {
          const file = at(a.path);
          const before = fs.readFileSync(file, 'utf8');
          const count = before.split(a.old_string).length - 1;
          if (!a.old_string || count === 0) return fail('old_string がファイルの中に無い');
          if (count > 1 && !a.replace_all) return fail(`old_string が${count}か所に当たる。広げて1か所にするか、replace_all にする`);
          const after = a.replace_all ? before.split(a.old_string).join(a.new_string) : before.replace(a.old_string, () => a.new_string);
          fs.writeFileSync(file, after);
          return text(`置き換えた（${a.replace_all ? count : 1}か所）: ${relInside(root, file)}`);
        }),
      ),
    tool(
      'search_files',
      '専用フォルダの中のファイルから、文字列（正規表現）を探す。',
      {
        pattern: z.string().describe('探す正規表現'),
        path: z.string().optional().describe('探すフォルダ（専用フォルダからの相対パス。省略で全体）'),
      },
      guard(async (a) => {
        const re = new RegExp(a.pattern);
        const hits: string[] = [];
        for (const e of listFolder(root, a.path ?? '')) {
          if (e.dir || e.size > READ_LIMIT) continue;
          const lines = fs.readFileSync(at(e.path), 'utf8').split('\n');
          lines.forEach((l, i) => {
            if (hits.length < 200 && re.test(l)) hits.push(`${e.path}:${i + 1}: ${l.slice(0, 300)}`);
          });
        }
        return text(hits.join('\n') || '見つからなかった');
      }),
    ),
  ];

  return irisServer([
      // ---- 専用フォルダ ----
      ...(withFileTools ? fileTools() : []),
      tool(
        'delete_file',
        '専用フォルダの中のファイルかフォルダを消す（フォルダは中身ごと）。',
        { path: z.string().describe('ファイルかフォルダ（専用フォルダからの相対パス）') },
        guard(async (a) => {
          const file = at(a.path);
          if (file === fs.realpathSync(root)) return fail('専用フォルダそのものは消せない');
          if (!fs.existsSync(file)) return fail('無い');
          fs.rmSync(file, { recursive: true, force: true });
          return text(`消した: ${relInside(root, file)}`);
        }),
      ),

      // ---- セッション ----
      tool(
        'start_session',
        `新しいセッションを作って、指示を渡して動かす。セッションは専用フォルダの外でも、標準の道具（シェル・ファイル・Web など）で何でもできる。セッションがターンを終えるたびに、その結果（完了・質問・途中のどれか）がこの会話に届く。使えるモデル: ${models}\n\n` +
          `セッションは device で指した機器の上で動き、その機器を操作する。使える機器:\n${devices}`,
        {
          prompt: z.string().describe('そのセッションに渡す指示'),
          title: z.string().optional().describe('題名'),
          device: z.string().optional().describe(`動かす機器の名前（省略すると ${IRIS_DEVICE_ID}）`),
          cwd: z.string().optional().describe(`作業フォルダ（絶対パス。機器を指したときはその機器の上のパス。省略時は機器の既定、iris 自身なら ${config.defaultCwd}）`),
          model_id: z.string().optional().describe(`モデルID（省略時は ${config.defaultModelId}）`),
        },
        guard(async (a) => {
          const s = runner.createSession({ message: a.prompt, title: a.title, cwd: a.cwd, modelId: a.model_id, deviceId: a.device, parentId: sessionId });
          const where = s.deviceId ? `、機器「${store.device(s.deviceId)?.label ?? s.deviceId}」の上` : '';
          return text(`セッションを作った（session_id=${s.id}、題名「${s.title}」${where}）。結果はこの会話に届く。`);
        }),
      ),
      tool(
        'send_to_session',
        '作ったセッションにメッセージを送る。相手が作業中なら、区切りがついたときに届く。',
        { session_id: z.string().describe('セッションID'), message: z.string().describe('メッセージ') },
        guard(async (a) => {
          const target = store.session(a.session_id);
          if (!target || target.role === 'main') return fail(`セッションが見つからない: ${a.session_id}`);
          const r = runner.send(target.id, { text: a.message, source: 'session', at: nowIso(), fromSessionId: sessionId });
          return text(r === 'queued' ? '相手は作業中なので、区切りがついたら届く。' : '届けた（相手が動き出した）。');
        }),
      ),
  ]);
}

/** メインが作ったセッションの道具 */
export function createWorkTools(app: App, sessionId: string) {
  const { store, runner } = app;

  const addTodo = (title: string, body?: string, due?: string): Todo => {
    const now = nowIso();
    return store.addTodo({
      id: shortId(),
      sessionId,
      title: title.trim(),
      body: body?.trim() || undefined,
      due,
      status: 'open',
      createdAt: now,
      updatedAt: now,
    });
  };

  return irisServer([
      tool(
        'submit_result',
        'このターンの結果を出す。ターンを終える前に必ず1回呼ぶ（何回か呼んだら最後の1件だけが残る）。結果はタスク画面に載り、このセッションを作ったメインセッションにも届く。呼んだら、そのままターンを終える。',
        {
          kind: z
            .enum(['done', 'question', 'progress'])
            .describe('done=頼まれたことが済んだ / question=返事が無いと進めない / progress=途中（区切りの報告）'),
          body: z.string().describe('中身。Markdown可。これだけ読んで分かるように書く'),
        },
        guard(async (a) => {
          runner.submitResult(sessionId, a.kind, a.body);
          return text(`結果（${RESULT_LABEL[a.kind]}）を出した。このままターンを終えてよい。`);
        }),
      ),
      tool(
        'add_user_todo',
        'その人自身がやるべきことを、タスク画面の「あなたのToDo」に載せる。このセッションの作業の段取り（TaskCreate など）とは別物。',
        {
          title: z.string().describe('やること'),
          detail: z.string().optional().describe('補足'),
          due: z.string().optional().describe('期限（ISO 8601。例: 2026-10-01T18:00:00+09:00）'),
        },
        guard(async (a) => text(`ToDoを載せた（todo_id=${addTodo(a.title, a.detail, parseTime(a.due)).id}）。`)),
      ),
      tool(
        'restart_self',
        'この仕組みのソースコードを書き換えたあと、変更を反映するために仕組みを再起動する。型チェック・画面のビルド・読み込みの確認がすべて通ったときだけ、動いているすべてのセッションが区切りに来たところで再起動する（このセッションもこのターンを終えてから）。',
        { reason: z.string().describe('何を変えたか（ログに残る）') },
        async (a) => {
          const r = await checkBody();
          if (!r.ok) return fail(`確認に失敗したので再起動しない。直してからもう一度呼んで。\n${r.log}`);
          runner.restartWhenIdle(a.reason);
          return text(`確認が通った。動いているセッションが区切りに来たら再起動する。\n${r.log}`);
        },
      ),
  ]);
}

/** メインに届ける、作ったセッションの結果の文 */
export function resultMessage(app: App, r: SessionResult): string {
  const s = app.store.session(r.sessionId);
  const note = r.auto ? '（セッションが結果を出さなかったので、仕組みが代わりに作った）' : '';
  return `【セッション「${s?.title ?? ''}」（session_id=${r.sessionId}）の結果：${RESULT_LABEL[r.kind]}】${note}\n${r.body}`;
}

/** タスク画面から、結果への返事をそのセッションに送る */
export function answerResult(app: App, sessionId: string, body: { text?: string; files?: string[] }): SessionResult {
  const { store, runner, config } = app;
  const r = store.result(sessionId);
  if (!r) throw new Error('結果が見つからない');
  const t = body.text?.trim() ?? '';
  const files = checkFiles(config, body.files);
  if (!t && !files.length) throw new Error('返事を入力して');
  runner.send(sessionId, {
    text: withAttachments(`【タスク画面からの返事】（${RESULT_LABEL[r.kind]}「${r.body.split('\n')[0].slice(0, 60)}」に）\n${t}`, files),
    source: 'answer',
    at: nowIso(),
  });
  store.updateResult(sessionId, { seen: true });
  return store.result(sessionId)!;
}

/** あなたのToDoを済ませる。ひとこと添えたら、そのセッションに届ける */
export function finishTodo(app: App, id: string, body: { text?: string; files?: string[] }): Todo {
  const { store, runner, config } = app;
  const todo = store.todo(id);
  if (!todo) throw new Error('ToDoが見つからない');
  if (todo.status === 'done') throw new Error('このToDoはもう済んでいる');
  const t = body.text?.trim() ?? '';
  const files = checkFiles(config, body.files);
  const updated = store.updateTodo(id, { status: 'done', answer: t || '完了', closedAt: nowIso() });
  if ((t || files.length) && store.session(todo.sessionId)) {
    runner.send(todo.sessionId, {
      text: withAttachments(`【ToDoについて】\nToDo: ${todo.title}\n完了した。${t ? `コメント: ${t}` : ''}\n（todo_id=${todo.id}）`, files),
      source: 'answer',
      at: nowIso(),
    });
  }
  return updated;
}

