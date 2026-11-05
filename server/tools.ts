// セッションに渡す、この仕組みの道具（サーバーの中に置く MCP サーバー）と、タスク画面からの返事の処理。
//   メイン … 専用フォルダのファイルを消す・セッションを作る/送る・タスク画面（ToDo と結果）を見る/片づける
//            （読む・書く・探すは標準の道具。専用フォルダの外は hook で断る）
//   作ったセッション … 結果を出す・あなたのToDo（標準の道具はすべて使える）

import fs from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { IRIS_DEVICE_ID, RESULT_LABEL, type SessionResult, type Todo } from '../shared/types.ts';
import { irisDevice } from './devices.ts';
import type { App } from './app.ts';
import { mainDir, relInside, resolveInside } from './folder.ts';
import { checkFiles, withAttachments } from './uploads.ts';
import { firstLine, nowIso, shortId } from './util.ts';

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };
/** 道具1つ（名前・説明・入力の形・処理）。並べるときは入力の形を問わないので、処理はメソッドの形で書く（引数の型を広げて受けられるように） */
interface ToolDef<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  description: string;
  shape: S;
  handler(args: z.infer<z.ZodObject<S>>): Promise<ToolResult>;
}

const tool = <S extends z.ZodRawShape>(name: string, description: string, shape: S, handler: (args: z.infer<z.ZodObject<S>>) => Promise<ToolResult>): ToolDef<S> => ({
  name,
  description,
  shape,
  handler,
});

/** iris の道具の MCP サーバー。どの頭にも同じものを渡す（SDK の中に入れるか、HTTP で出すかは頭の側が決める） */
function irisServer(tools: ToolDef[]): McpServer {
  const server = new McpServer({ name: 'iris', version: '0.5.0' });
  for (const t of tools) server.registerTool(t.name, { description: t.description, inputSchema: t.shape }, t.handler);
  return server;
}

/** submit_result の body の目安と、受け付ける上限（字数）。上限を超えたら、縮めて出し直させる */
const RESULT_GUIDE = 3000;
const RESULT_MAX = 12000;

const text = (t: string): ToolResult => ({ content: [{ type: 'text', text: t }] });
const fail = (t: string): ToolResult => ({ content: [{ type: 'text', text: t }], isError: true });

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
  if (Number.isNaN(ms)) throw new Error(`時刻の形式が正しくありません: ${s}`);
  return new Date(ms).toISOString();
}

/**
 * メインセッションの道具。
 * 読む・書く・探すは Claude の標準の道具（専用フォルダの中だけに絞る）を使うので、ここには消すだけを置く
 */
export function createMainTools(app: App, sessionId: string) {
  const { store, runner, config } = app;
  const root = mainDir(config);
  const at = (p: string) => resolveInside(root, p);
  const models = config.models.map((m) => `${m.id}（${m.label}）`).join('、');
  // 使える機器。最初にあるのが iris 自身（既定）
  const devices = [irisDevice(config), ...store.devices]
    .map((d) => `- ${d.id}: ${d.label}（${d.os === 'windows' ? 'Windows' : 'Linux'}、作業フォルダの既定 ${d.defaultCwd || 'ホーム'}）${d.note ? ` … ${d.note}` : ''}`)
    .join('\n');

  return irisServer([
      // ---- 専用フォルダ ----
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
          model_id: z.string().optional().describe(`モデルID（省略時は ${config.workDefault?.modelId ?? config.defaultModelId}）`),
        },
        guard(async (a) => {
          const s = runner.createSession({ message: a.prompt, title: a.title, cwd: a.cwd, modelId: a.model_id ?? config.workDefault?.modelId, effort: config.workDefault?.effort, deviceId: a.device, parentId: sessionId });
          const where = s.deviceId ? `、機器「${store.device(s.deviceId)?.label ?? s.deviceId}」の上` : '';
          return text(`セッションを作った（session_id=${s.id}、題名「${s.title}」${where}）。結果はこの会話に届く。`);
        }),
      ),
      tool(
        'send_to_session',
        '作ったセッションにメッセージを送る。相手が作業中なら、今のターンが終わってから次のターンとして渡す（先に届く今のターンの結果には反映されていない）。',
        { session_id: z.string().describe('セッションID'), message: z.string().describe('メッセージ') },
        guard(async (a) => {
          const target = store.session(a.session_id);
          if (!target || target.role === 'main') return fail(`セッションが見つからない: ${a.session_id}`);
          // 送る前の様子（保留していたか・作業中か）で、返す文を変える
          const held = target.held && target.status !== 'running' ? target.queue.length : 0;
          const running = target.status === 'running';
          const r = runner.send(target.id, { text: a.message, source: 'session', at: nowIso(), fromSessionId: sessionId });
          if (r === 'started') return text(held ? `相手は前のターンがエラーで止まり、待たせていたメッセージ ${held} 件を保留していた。それとこのメッセージを合わせて、すぐ次のターンを始めた。` : '届けた（相手が動き出した）。');
          if (running) return text('相手は作業中。このメッセージは今のターンが終わってから、次のターンとして渡す。先に届く今のターンの結果には、このメッセージは反映されていない（結果にその旨の注記が付く）。確認を送り直さず、次の結果を待って。');
          return text(`iris の再起動を待っているので、起き直してから渡す${held ? `（保留していたメッセージ ${held} 件と合わせて）` : ''}。確認を送り直さず、結果を待って。`);
        }),
      ),

      // ---- タスク画面（ToDoと結果） ----
      tool(
        'list_todos',
        'タスク画面の「あなたのToDo」の一覧（1件1行）。',
        { status: z.enum(['open', 'done', 'all']).optional().describe('省略すると open（未完了）') },
        guard(async (a) => {
          const st = a.status ?? 'open';
          const list = store.todos.filter((t) => st === 'all' || t.status === st);
          if (!list.length) return text('該当なし');
          return text(
            list
              .map((t) => `${t.id} [${t.status === 'done' ? '済' : '未'}] ${t.title}${t.due ? ` 期限=${t.due}` : ''}${t.body ? ` / ${firstLine(t.body, 60)}` : ''}${t.status === 'done' && t.answer ? ` → ${firstLine(t.answer, 40)}` : ''}`)
              .join('\n'),
          );
        }),
      ),
      tool(
        'finish_todo',
        'ToDoを完了にする。ひとこと添えると、そのToDoを載せたセッションに届く。',
        { todo_id: z.string(), comment: z.string().optional().describe('ひとこと') },
        guard(async (a) => text(`完了にした: ${finishTodo(app, a.todo_id, { text: a.comment }).title}`)),
      ),
      tool(
        'update_todo',
        'ToDoのタイトル・詳細・期限を変える（指定したものだけ）。詳細や期限を空文字にすると消える。',
        {
          todo_id: z.string(),
          title: z.string().optional(),
          detail: z.string().optional(),
          due: z.string().optional().describe('ISO 8601。空文字で消す'),
        },
        guard(async (a) => {
          if (!store.todo(a.todo_id)) return fail(`ToDoが見つからない: ${a.todo_id}`);
          const patch: Partial<Todo> = {};
          if (a.title !== undefined) {
            if (!a.title.trim()) return fail('タイトルは空にできない');
            patch.title = a.title.trim();
          }
          if (a.detail !== undefined) patch.body = a.detail.trim() || undefined;
          if (a.due !== undefined) patch.due = parseTime(a.due);
          return text(`更新した: ${store.updateTodo(a.todo_id, patch).title}`);
        }),
      ),
      tool(
        'delete_todo',
        'ToDoを削除する（元に戻せない）。',
        { todo_id: z.string() },
        guard(async (a) => (store.removeTodo(a.todo_id) ? text('削除した') : fail(`ToDoが見つからない: ${a.todo_id}`))),
      ),
      tool(
        'list_results',
        'タスク画面の結果（セッションごとの最新の完了・質問・途中）の一覧（1件1行）。',
        { unseen_only: z.boolean().optional().describe('true なら、人がまだ片づけていないものだけ') },
        guard(async (a) => {
          const list = store.results.filter((r) => !a.unseen_only || !r.seen);
          if (!list.length) return text('該当なし');
          return text(
            list
              .map((r) => `${r.sessionId} 「${store.session(r.sessionId)?.title ?? ''}」 ${RESULT_LABEL[r.kind]}${r.seen ? '（確認済）' : ''} ${r.at}: ${firstLine(r.body, 80)}`)
              .join('\n'),
          );
        }),
      ),
  ]);
}

/** メインが作ったセッションの道具 */
export function createWorkTools(app: App, sessionId: string) {
  const { store, runner } = app;

  const addTodo = (title: string, body?: string, due?: string): Todo => {
    if (!title.trim()) throw new Error('やること（title）が空');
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
        'このターンの結果を出す。ターンを終える前に必ず1回呼ぶ（何回か呼んだら最後の1件だけが残る）。結果はタスク画面に載り、このセッションを作ったメインセッションにも届く。呼んだら、そのままターンを終える。\n\n' +
          `body は ${RESULT_GUIDE} 字以内を目安にする（細かいことはファイルや記録に残して、その場所を書けばよい）。エラーになったり途中で切れたりしたら、短くして出し直す。それでも出せなければ、最後の返答に結果を書く（仕組みがそれを届ける）。`,
        {
          kind: z
            .enum(['done', 'question', 'progress'])
            .describe('done=頼まれたことが済んだ / question=返事が無いと進めない / progress=途中（区切りの報告）'),
          body: z.string().describe(`中身。Markdown可。これだけ読んで分かるように書く（${RESULT_GUIDE} 字以内が目安）`),
        },
        guard(async (a) => {
          const len = a.body.trim().length;
          if (len > RESULT_MAX) return fail(`body が長すぎる（${len} 字）。${RESULT_GUIDE} 字くらいまで縮めて（細かいことはファイルに残して、その場所を書く）、出し直して。`);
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
  ]);
}

/** メインに届ける、作ったセッションの結果の文。queueNote は、待たせているメッセージについての一言（メイン向けなので、タスク画面の結果には載せない） */
export function resultMessage(app: App, r: SessionResult, queueNote?: string): string {
  const s = app.store.session(r.sessionId);
  const note = r.auto ? '（セッションが結果を出さなかったので、仕組みが代わりに作った）' : '';
  return `【セッション「${s?.title ?? ''}」（session_id=${r.sessionId}）の結果：${RESULT_LABEL[r.kind]}】${note}\n${r.body}${queueNote ? `\n\n${queueNote}` : ''}`;
}

/** タスク画面から、結果への返事をそのセッションに送る */
export function answerResult(app: App, sessionId: string, body: { text?: string; files?: string[] }): SessionResult {
  const { store, runner, config } = app;
  const r = store.result(sessionId);
  if (!r) throw new Error('結果が見つかりません');
  const t = body.text?.trim() ?? '';
  const files = checkFiles(config, body.files);
  if (!t && !files.length) throw new Error('返信を入力してください');
  runner.send(sessionId, {
    text: withAttachments(`【タスク画面からの返信】（${RESULT_LABEL[r.kind]}「${firstLine(r.body, 60)}」に）\n${t}`, files),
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
  if (!todo) throw new Error('ToDo が見つかりません');
  if (todo.status === 'done') throw new Error('この ToDo はすでに完了しています');
  const t = body.text?.trim() ?? '';
  const files = checkFiles(config, body.files);
  // 先に届けてから済みにする（届けられなかったときに、済んだのにコメントだけ失われないように）
  if ((t || files.length) && store.session(todo.sessionId)) {
    runner.send(todo.sessionId, {
      text: withAttachments(`【ToDoについて】\nToDo: ${todo.title}\n完了した。${t ? `コメント: ${t}` : ''}\n（todo_id=${todo.id}）`, files),
      source: 'answer',
      at: nowIso(),
    });
  }
  return store.updateTodo(id, { status: 'done', answer: t || '完了', closedAt: nowIso() });
}

