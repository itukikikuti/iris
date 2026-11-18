// セッションに渡す、この仕組みの道具（MCP サーバー。mcp-http.ts が HTTP で出す）と、タスク画面からの返事の処理。
//   メイン・エージェント … 専用フォルダのファイルを消す・セッションを作る（人の許可を待つ）/送る/一覧・タスク画面（ToDo と結果）を見る/片づける
//            （読む・書く・探すは標準の道具。専用フォルダの外は hook で断る）
//   作ったセッション … 結果を出す・あなたのToDo（標準の道具はすべて使える）

import fs from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { APPROVAL_REQUEST_MAX, RESULT_LABEL, type Approval, type SessionMeta, type SessionResult, type Todo } from '../shared/types.ts';
import type { App } from './app.ts';
import { leadDir, relInside, resolveInside } from './folder.ts';
import { leadLines, leadName } from './prompts.ts';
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

/** iris の道具の MCP サーバー。どの頭にも同じものを渡す */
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

/** そのセッションを作ったメインかエージェントの呼び名（画面や外から作られたもの・消したエージェントの分は無し） */
const creatorName = (app: App, s: SessionMeta): string | undefined => {
  const p = app.store.creator(s);
  return p && leadName(p);
};

/**
 * メインセッションとエージェントの道具（どれも同じ。違うのは専用フォルダ）。
 * 読む・書く・探すは Claude の標準の道具（専用フォルダの中だけに絞る）を使うので、ここには消すだけを置く
 */
export function createMainTools(app: App, sessionId: string) {
  const { store, runner, config } = app;
  const self = store.session(sessionId);
  if (!self) throw new Error(`セッションが見つかりません: ${sessionId}`);
  const root = leadDir(config, self);
  const at = (p: string) => resolveInside(root, p);
  const models = config.models.map((m) => `${m.id}（${m.label}）`).join('、');
  // 登録されたデバイス（セッションが SSH で入って作業する先）
  const devices =
    store.devices
      .map((d) => `- ${d.id}: ${d.label}（${d.os === 'windows' ? 'Windows' : 'Linux'}、作業フォルダの既定 ${d.defaultCwd || 'ホーム'}）${d.note ? ` … ${d.note}` : ''}`)
      .join('\n') || '（登録されたデバイスは無い）';

  /** 許可待ちを作って、道具の答えを返す。許可を求める文が長すぎる・空なら自動で拒否する（どちらもカードに出すために残す） */
  const askApproval = (a: Pick<Approval, 'kind' | 'prompt' | 'title'> & Partial<Approval> & { request: string }, okText: string): ToolResult => {
    const len = [...a.request.trim()].length;
    const bad = !len || len > APPROVAL_REQUEST_MAX;
    const now = nowIso();
    const ap = store.addApproval({ ...a, id: shortId(), sessionId, status: bad ? 'auto-rejected' : 'pending', createdAt: now, ...(bad ? { closedAt: now } : {}) });
    if (bad) {
      const why = len ? `許可を求める文が長すぎます（${len}字。上限${APPROVAL_REQUEST_MAX}字）。${APPROVAL_REQUEST_MAX}字以内にして出し直してください` : '許可を求める文が空です。何を、なぜ頼むかを書いて出し直してください';
      return fail(`${why}（approval_id=${ap.id}）`);
    }
    return text(`許可待ちにした（approval_id=${ap.id}、${okText}`);
  };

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
          `すぐには作られず、人の許可を待つ。「許可待ち」が返ったら、結果が届くまで待ってターンを終える（同じ依頼で呼び直さない）。\n\n` +
          `セッションはいつも iris と同じ環境で動く。device を指すと、セッションはそのデバイスに SSH で入って作業する（入り方はセッションに伝わる）。登録されたデバイス:\n${devices}`,
        {
          prompt: z.string().describe('そのセッションに渡す指示'),
          request: z.string().describe(`人へ許可を求める文（何を、なぜ頼むか。${APPROVAL_REQUEST_MAX}字以内）`),
          title: z.string().optional().describe('題名'),
          device: z.string().optional().describe('作業するデバイスの名前（省略するとデバイスには入らず、iris の側だけで作業する）'),
          cwd: z.string().optional().describe(`作業フォルダ（絶対パス）。device を指したときはそのデバイスの上のフォルダ（省略時はデバイスの既定）、指さないときは iris の側のフォルダ（省略時は ${config.defaultCwd}）`),
          model_id: z.string().optional().describe(`モデルID（省略時は ${config.workDefault?.modelId ?? config.defaultModelId}）`),
        },
        guard(async (a) => {
          // デバイスや作業フォルダの誤りは、許可待ちにする前に返す。許可待ちの作業フォルダは、デバイスを指したときはデバイスの上のもの
          const { head: _, deviceCwd, ...checked } = runner.checkSession({ message: a.prompt, title: a.title, cwd: a.cwd, modelId: a.model_id ?? config.workDefault?.modelId, effort: config.workDefault?.effort, deviceId: a.device });
          return askApproval(
            { kind: 'start', prompt: a.prompt, request: a.request, ...checked, cwd: checked.deviceId ? deviceCwd : checked.cwd },
            `題名「${checked.title}」）。許可されたら作られ、結果はこの会話に届く。拒否されたらその知らせが届く。このままターンを終える。`,
          );
        }),
      ),
      tool(
        'send_to_session',
        '別のセッションにメッセージを送る。自分が作ったセッションのほか、ほかのメインやエージェント、それらが作ったセッションにも送れる（最近のセッションは list_sessions で分かる）。相手が作業中なら、区切りがついたときに届く。\n\n' +
          `作業セッション宛ては、すぐには送られず、人の許可を待つ。「許可待ち」が返ったら、そのままターンを終える（同じ依頼で呼び直さない）。\n\n` +
          `メインとエージェント:\n${leadLines(app, sessionId)}`,
        { session_id: z.string().describe('セッションID'), message: z.string().describe('メッセージ'), request: z.string().optional().describe(`人へ許可を求める文（何を、なぜ頼むか。${APPROVAL_REQUEST_MAX}字以内）。作業セッション宛てでは必須`) },
        guard(async (a) => {
          const target = store.session(a.session_id);
          if (!target) return fail(`セッションが見つからない: ${a.session_id}`);
          if (target.id === sessionId) return fail('自分自身には送れない');
          // 作業セッション宛ては人の許可を待つ。メインとエージェントには、すぐ届ける
          if (target.role === 'work') {
            return askApproval(
              { kind: 'send', prompt: a.message, request: a.request ?? '', title: target.title, targetId: target.id },
              `送り先「${target.title}」）。許可されたら送られる。拒否されたらその知らせが届く。このままターンを終える。`,
            );
          }
          return text(sendMessage(app, sessionId, target.id, a.message));
        }),
      ),

      tool(
        'list_sessions',
        'メインとエージェント、最近のセッション（新しい順に30件）の一覧（1件1行: ID・題名・状態・作ったセッション）。',
        {},
        guard(async () => {
          const status = (s: SessionMeta) => (s.status === 'running' ? '実行中' : s.status === 'error' ? 'エラー' : s.status === 'stopped' ? '停止' : '待機中');
          const leads = store
            .leads()
            .map((s) => `${s.id} ${leadName(s)}${s.id === sessionId ? '（このセッション）' : ''} [${status(s)}]${s.description ? ` … ${s.description}` : ''}`);
          const works = store.sessions
            .filter((s) => s.role === 'work')
            .sort((x, y) => y.updatedAt.localeCompare(x.updatedAt))
            .slice(0, 30)
            .map((s) => `${s.id} 「${s.title}」 [${status(s)}] 作成: ${s.parentId === sessionId ? 'このセッション' : (creatorName(app, s) ?? '画面・外部')}`);
          return text(`# メインとエージェント\n${leads.join('\n')}\n\n# 最近のセッション\n${works.join('\n') || 'なし'}`);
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
              .map((r) => {
                const s = store.session(r.sessionId);
                const by = s && creatorName(app, s);
                return `${r.sessionId} 「${s?.title ?? ''}」${by ? `（${by}が作成）` : ''} ${RESULT_LABEL[r.kind]}${r.seen ? '（確認済）' : ''} ${r.at}: ${firstLine(r.body, 80)}`;
              })
              .join('\n'),
          );
        }),
      ),
  ]);
}

/** メインかエージェントが作ったセッションの道具 */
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
        'このターンの結果を出す。ターンを終える前に必ず1回呼ぶ。結果は呼んだときにすぐタスク画面に載り、このセッションを作ったセッション（メインかエージェント）にも届く（呼ぶたびに届く。タスク画面には最後の1件が残る）。呼んだら、そのままターンを終える。\n\n' +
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

/** 作ったセッション（メインかエージェント）に届ける、結果の文 */
export function resultMessage(app: App, r: SessionResult): string {
  const s = app.store.session(r.sessionId);
  const note = r.auto ? '（セッションが結果を出さなかったので、仕組みが代わりに作った）' : '';
  return `【セッション「${s?.title ?? ''}」（session_id=${r.sessionId}）の結果：${RESULT_LABEL[r.kind]}】${note}\n${r.body}`;
}

/** send_to_session の中身を届けて、道具の答えを返す（作業セッション宛ては、許可されたときに届ける） */
function sendMessage(app: App, fromId: string, targetId: string, message: string): string {
  const { store, runner } = app;
  const target = store.session(targetId);
  if (!target) throw new Error(`セッションが見つかりません: ${targetId}`);
  // 自分が作ったのではない相手には、誰からかを添える（作ったセッションには、これまでどおりそのまま）
  // 相手の返答は送り手には届かない（作ったセッションの結果だけが、作ったセッションに届く）。メインやエージェントには、返し方を添える
  const mine = target.parentId === fromId;
  const reply = target.role === 'main' ? `（返事が要るなら send_to_session で session_id=${fromId} に送る。普通の返答は相手に届かない）\n` : '';
  const from = mine ? '' : `【「${store.session(fromId)?.title ?? ''}」（session_id=${fromId}）からのメッセージ】\n${reply}`;
  const r = runner.send(target.id, { text: from + message, source: 'session', at: nowIso(), fromSessionId: fromId });
  const note = mine ? '' : target.role === 'main' ? '相手の返答は自動では届かない（相手が send_to_session で返したときだけ届く）。' : '相手の結果は、そのセッションを作ったセッションに届く（ここには届かない）。';
  return (r === 'queued' ? '相手は作業中なので、区切りがついたら届く。' : '届けた（相手が動き出した）。') + note;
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

/**
 * 画面から許可待ちを決める。許可なら、ここで初めてセッションを作る・メッセージを送る（そのあとはこれまでどおり）。
 * 拒否と、作れなかった・送れなかったときは、そのことを頼んだセッションに届ける
 */
export function settleApproval(app: App, id: string, approve: boolean): Approval {
  const { store, runner } = app;
  const a = store.approval(id);
  if (!a) throw new Error('依頼が見つかりません');
  if (a.status !== 'pending') throw new Error('この依頼はすでに処理済みです');
  const requester = store.session(a.sessionId);
  if (!requester) throw new Error('依頼したセッションが見つかりません');
  const send = a.kind === 'send';
  const tell = (t: string) => runner.send(requester.id, { text: `${t}\n（approval_id=${a.id}）`, source: 'approval', at: nowIso() });
  // 届けてから決着にする（届けられなかったときに、許可待ちのまま残るように）
  if (!approve) {
    tell(send ? `【セッションへの送信は拒否された】「${a.title}」には送らなかった。` : `【セッションの作成は拒否された】「${a.title}」は作らなかった。`);
    return store.updateApproval(id, { status: 'rejected', closedAt: nowIso() });
  }
  try {
    if (send) {
      sendMessage(app, requester.id, a.targetId ?? '', a.prompt);
      return store.updateApproval(id, { status: 'approved', closedAt: nowIso() });
    }
    const s = runner.createSession({ message: a.prompt, title: a.title, cwd: a.cwd, modelId: a.modelId, effort: a.effort, deviceId: a.deviceId, parentId: requester.id });
    return store.updateApproval(id, { status: 'approved', closedAt: nowIso(), createdSessionId: s.id });
  } catch (e) {
    const error = (e as Error).message;
    tell(send ? `【セッションへの送信は許可されたが、送れなかった】「${a.title}」: ${error}` : `【許可されたが、セッションを作れなかった】「${a.title}」: ${error}`);
    return store.updateApproval(id, { status: 'failed', closedAt: nowIso(), error });
  }
}
