// iris のプラグイン：ACP（Agent Client Protocol）で話せるエージェント。
//   ACP は、呼ぶ側（エディタなど）とエージェントのやり取りの規格（標準入出力の JSON-RPC）。
//   Gemini CLI・Claude Code や Codex の ACP 版などを、モデルの欄に書いたコマンドで起こして頭にする。
//   - iris の道具は session/new の MCP サーバーで渡す（HTTP の MCP を使えないエージェントには、標準入出力の橋渡しを挟む）
//   - この仕組みの約束は systemPrompt で渡す（受け取れないエージェントには、新しく始めるときの最初の頼みの前に付ける）
//   - 道具を使う許しの求め（session/request_permission）に iris が答える。メインはこれで道具を絞る
//   - Stop hook に当たるものは ACP に無いので、結果を出さずに終えたら、iris がもう一度頼む
//   - 続きは session/resume か session/load（できるエージェントだけ。できなければ新しく始める）
//   - ログインはエージェント自身のもの（先にエージェントの側で済ませておく）
//   - 送信の中継は通らない（送り先の決め方がエージェントごとに違う）ので、記憶画面には出ない
//   - 機器の上ではまだ動かせない
// メインの道具の制限は「許しを求めてきた道具」にしか効かない。許しを求めずに動かす道具（読むだけの道具など）は止められない。

import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import * as acp from '@agentclientprotocol/sdk';
import type { IrisPlugin, PluginTurn } from '../../shared/plugin.ts';

type Update = acp.SessionNotification['update'];
type ToolCallInfo = { toolCallId: string; name?: string | null; title?: string | null; kind?: string | null; rawInput?: unknown; locations?: { path: string }[] | null; _meta?: any };

const BRIDGE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-bridge.mjs');

/** iris が預かる環境変数だけを渡す（iris 自体が Claude Code の中から起こされたときに漏れてくるものは外す） */
function cleanEnv(base: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && k !== 'CLAUDECODE' && !k.startsWith('CLAUDE_CODE_')) env[k] = v;
  return env;
}

/** エージェントを、モデルの欄に書いたコマンドで起こす（シェルを通すので、PATH の探索や npx もそのまま使える） */
function startAgent(command: string, cwd: string, onStderr: (s: string) => void): ChildProcess {
  const child = spawn(process.platform === 'win32' ? command : `exec ${command}`, {
    shell: true,
    cwd,
    env: cleanEnv(process.env),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stderr!.on('data', (b: Buffer) => onStderr(b.toString()));
  return child;
}

/** エージェントを止める（Windows ではシェルの下の子ごと） */
function stopAgent(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else child.kill('SIGTERM');
}

/** つないで initialize まで済ませる */
async function connect(child: ChildProcess, handlers: { permission(p: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse>; update(n: acp.SessionNotification): void }) {
  const stream = acp.ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>);
  const conn = acp
    .client({ name: 'iris' })
    .onRequest(acp.methods.client.session.requestPermission, (ctx) => handlers.permission(ctx.params))
    .onNotification(acp.methods.client.session.update, (ctx) => handlers.update(ctx.params))
    .connect(stream);
  // エージェントが先に落ちたら、待っている頼みを全部失敗させる
  const exited = new Promise<never>((_, reject) => {
    child.once('error', (e) => reject(new Error(`エージェントを起こせなかった: ${e.message}`)));
    child.once('exit', (code, sig) => reject(new Error(`エージェントが終わった（${sig ?? `終了コード ${code}`}）`)));
  });
  exited.catch(() => {});
  const race = <T>(p: Promise<T>) => Promise.race([p, exited]);
  const init = await race(
    conn.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: 'iris', version: '1' },
    }),
  );
  return { agent: conn.agent, init, race, close: () => conn.close() };
}

/** iris の道具なら、その名前（エージェントによって形が違う：mcp__iris__x・iris__x・iris.x・「x (iris MCP Server)」） */
function irisTool(tc: ToolCallInfo): string | undefined {
  for (const n of [tc.name, tc._meta?.claudeCode?.toolName, tc.title]) {
    if (typeof n !== 'string') continue;
    const m = n.match(/^(?:mcp__)?iris(?:__|\.|\/|:)(\w+)/) ?? n.match(/^(\w+)\s*\(iris\b[^)]*\)\s*$/i);
    if (m) return m[1];
  }
  return undefined;
}

/** 画面と記録に出す道具の名前 */
function toolName(tc: ToolCallInfo): string {
  const iris = irisTool(tc);
  return iris ? `mcp__iris__${iris}` : (tc._meta?.claudeCode?.toolName ?? tc.name ?? tc.title ?? 'tool');
}

/**
 * メインで、その道具を使ってよいか（断るなら理由）。
 * iris の道具は通す。それ以外は ACP の道具の種類を iris の決まり（hook と同じもの）の言葉に直して聞く
 */
function mainReason(t: PluginTurn, tc: ToolCallInfo): string | undefined {
  if (irisTool(tc)) return undefined;
  const where = tc.locations?.[0]?.path;
  switch (tc.kind) {
    case 'fetch':
      return t.hooks.toolUse('WebFetch', tc.rawInput);
    case 'read':
    case 'edit':
      // 場所が分からないものは、専用フォルダの中かを確かめられないので断る
      if (!where) return 'どのファイルかが分からない道具は、メインでは使えない（iris のファイルの道具を使う）';
      return t.hooks.toolUse(tc.kind === 'read' ? 'Read' : 'Edit', { file_path: where });
    case 'search':
      return t.hooks.toolUse('Grep', { path: where });
    default:
      return t.hooks.toolUse(toolName(tc), tc.rawInput);
  }
}

/** 呼び出しの中身が届いているか（空のものは、まだ届いていないとみなす） */
const hasInput = (v: unknown) => v !== undefined && v !== null && !(typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0);

/** 道具の結果を文にする */
function toolText(u: any): string {
  const parts: string[] = [];
  for (const c of u.content ?? []) {
    if (c?.type === 'content' && c.content?.type === 'text') parts.push(c.content.text);
    else if (c?.type === 'diff') parts.push(`${c.path} を書き換えた`);
    else if (c?.type === 'terminal') parts.push(`（端末 ${c.terminalId}）`);
  }
  if (!parts.length && u.rawOutput !== undefined) parts.push(typeof u.rawOutput === 'string' ? u.rawOutput : JSON.stringify(u.rawOutput));
  return parts.join('\n');
}

/** 出来事を、届いた順に渡すための列 */
class Queue<T> {
  private items: T[] = [];
  private wake?: () => void;
  push(v: T) {
    this.items.push(v);
    this.wake?.();
  }
  take(): T[] {
    return this.items.splice(0);
  }
  /** 何か届くか、合図があるまで待つ */
  wait(): Promise<void> {
    return this.items.length ? Promise.resolve() : new Promise((r) => (this.wake = () => ((this.wake = undefined), r())));
  }
  poke() {
    this.wake?.();
  }
}

const plugin: IrisPlugin = {
  id: 'acp',
  label: 'ACP のエージェント',
  kinds: [
    {
      key: 'acp',
      label: 'ACP のエージェント',
      placeholder: 'エージェントを起こすコマンド（例: gemini --experimental-acp）',
      nameOptional: false,
      effort: false,
    },
  ],
  // エージェント自前のファイルの道具は、場所を確かめられないことがあるので、iris の専用フォルダの道具も渡す
  mainFileTools: true,

  async *run(t) {
    const isMain = t.session.role === 'main';
    const started = Date.now();
    const cwd = t.session.cwd || os.homedir();
    const events = new Queue<any>();
    let stderrTail = '';
    let lastText = '';
    let sessionId = '';
    let loading = false;

    // 文の断片をまとめて、1つの発言にしてから出す
    let text = '';
    let thought = '';
    const flush = () => {
      if (thought.trim()) events.push({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: thought }] } });
      if (text.trim()) {
        events.push({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
        lastText = text;
      }
      text = '';
      thought = '';
    };

    const calls = new Map<string, ToolCallInfo & { shown?: boolean; done?: boolean }>();
    const onUpdate = (n: acp.SessionNotification) => {
      if (loading || (sessionId && n.sessionId !== sessionId)) return;
      const u: Update = n.update;
      switch (u.sessionUpdate) {
        case 'agent_message_chunk':
          if (u.content.type === 'text') text += u.content.text;
          return;
        case 'agent_thought_chunk':
          if (u.content.type === 'text') thought += u.content.text;
          return;
        case 'tool_call':
        case 'tool_call_update': {
          flush();
          // 呼び出しの中身（rawInput）は、あとの tool_call_update で届くことがあるので、届くか終わるまで出すのを待つ
          const tc = calls.get(u.toolCallId) ?? { toolCallId: u.toolCallId };
          Object.assign(tc, Object.fromEntries(Object.entries(u).filter(([, v]) => v !== undefined && v !== null)));
          calls.set(u.toolCallId, tc);
          const finished = u.status === 'completed' || u.status === 'failed';
          if (!tc.shown && (finished || hasInput(tc.rawInput))) {
            tc.shown = true;
            events.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: u.toolCallId, name: toolName(tc), input: tc.rawInput ?? {} }] } });
          }
          if (finished && !tc.done) {
            tc.done = true;
            events.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: u.toolCallId, content: toolText(tc), is_error: u.status === 'failed' }] } });
          }
          return;
        }
        case 'notice':
          flush();
          events.push({ type: 'system', subtype: 'notice', text: [u.title, u.description].filter(Boolean).join(': ') });
          return;
        case 'plan':
          events.push({
            type: 'assistant',
            message: { content: [{ type: 'tool_use', id: `plan-${Date.now()}`, name: 'TodoWrite', input: { todos: u.entries.map((e) => ({ content: e.content, status: e.status })) } }] },
          });
          return;
      }
    };

    const onPermission = async (p: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> => {
      const tc = { ...calls.get(p.toolCall.toolCallId), ...Object.fromEntries(Object.entries(p.toolCall).filter(([, v]) => v !== undefined && v !== null)) } as ToolCallInfo;
      const reason = isMain ? mainReason(t, tc) : undefined;
      const pick = (kinds: string[]) => kinds.map((k) => p.options.find((o) => o.kind === k)).find(Boolean);
      if (reason) {
        events.push({ type: 'system', subtype: 'notice', text: `道具「${toolName(tc)}」を断った: ${reason}` });
        const no = pick(['reject_once', 'reject_always']);
        return { outcome: no ? { outcome: 'selected', optionId: no.optionId } : { outcome: 'cancelled' } };
      }
      // 作ったセッションは制限なし。メインで通すものも、その都度にする
      const yes = pick(isMain ? ['allow_once', 'allow_always'] : ['allow_always', 'allow_once']);
      return { outcome: yes ? { outcome: 'selected', optionId: yes.optionId } : { outcome: 'cancelled' } };
    };

    let conn: Awaited<ReturnType<typeof connect>> | undefined;
    const child = startAgent(t.model.name, cwd, (s) => {
      t.log(s);
      stderrTail = (stderrTail + s).slice(-1500);
    });
    const onAbort = () => {
      if (sessionId) void conn?.agent.notify(acp.methods.agent.session.cancel, { sessionId }).catch(() => {});
      setTimeout(() => stopAgent(child), 3000).unref();
    };
    t.abort.signal.addEventListener('abort', onAbort, { once: true });

    try {
      conn = await connect(child, { permission: onPermission, update: onUpdate });
      const { agent, init, race } = conn;
      const caps = init.agentCapabilities ?? {};
      const sc = caps.sessionCapabilities ?? {};
      const mcpServers: acp.McpServer[] = [
        caps.mcpCapabilities?.http
          ? { type: 'http', name: 'iris', url: t.tools.url, headers: [] }
          : { name: 'iris', command: process.execPath, args: [BRIDGE, t.tools.url], env: [] },
      ];
      const systemPrompt = sc.systemPrompt ? { mode: 'append', content: [{ type: 'text' as const, text: t.instructions }] } : undefined;
      const base: acp.NewSessionRequest = { cwd, mcpServers, ...(systemPrompt ? { systemPrompt } : {}) };

      // 続きから。できなければ新しく始める
      let fresh = false;
      if (t.resumeId && (sc.resume || caps.loadSession)) {
        try {
          if (sc.resume) await race(agent.request(acp.methods.agent.session.resume, { ...base, sessionId: t.resumeId }));
          else {
            // load は、これまでの会話を session/update で流し直してくるので、その間は拾わない
            loading = true;
            await race(agent.request(acp.methods.agent.session.load, { ...base, sessionId: t.resumeId }));
          }
          sessionId = t.resumeId;
        } catch (e) {
          events.push({ type: 'system', subtype: 'notice', text: `続きから再開できなかったので、新しく始める: ${(e as Error).message}` });
        } finally {
          loading = false;
        }
      } else if (t.resumeId) {
        events.push({ type: 'system', subtype: 'notice', text: 'このエージェントは続きから再開できないので、新しく始める（これまでの会話は引き継がれない）' });
      }
      if (!sessionId) {
        sessionId = (await race(agent.request(acp.methods.agent.session.new, base))).sessionId;
        fresh = true;
      }
      t.onSessionId(sessionId);
      yield { type: 'system', subtype: 'init', session_id: sessionId, model: init.agentInfo?.title ?? init.agentInfo?.name ?? 'acp', tools: [] };
      for (const ev of events.take()) yield ev;

      let usage: acp.Usage | null | undefined;
      const runOnce = async function* (prompt: string): AsyncGenerator<any> {
        let end: acp.PromptResponse | undefined;
        let fail: unknown;
        race(agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: prompt }] })).then(
          (r) => ((end = r), events.poke()),
          (e) => ((fail = e), events.poke()),
        );
        for (;;) {
          await events.wait();
          for (const ev of events.take()) yield ev;
          if (fail) throw fail;
          if (end) break;
        }
        flush();
        for (const ev of events.take()) yield ev;
        usage = end.usage ?? usage;
        if (end.stopReason === 'cancelled' && t.abort.signal.aborted) throw new Error('止めた');
        if (end.stopReason !== 'end_turn' && end.stopReason !== 'cancelled') yield { type: 'system', subtype: 'notice', text: `エージェントがターンを終えた理由: ${end.stopReason}` };
      };

      // 約束を systemPrompt で渡せないエージェントには、新しく始めるときの最初の頼みの前に付ける
      yield* runOnce(fresh && !systemPrompt ? `<この仕組みの約束>\n${t.instructions}\n</この仕組みの約束>\n\n${t.prompt}` : t.prompt);
      // ACP には Stop hook が無いので、結果を出さずに終えたら一度だけ頼み直す
      const again = t.hooks.stop(false);
      if (again && !t.abort.signal.aborted) yield* runOnce(again);

      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: lastText,
        num_turns: 1,
        duration_ms: Date.now() - started,
        usage: usage ? { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, cache_read_input_tokens: usage.cachedReadTokens ?? 0 } : undefined,
      };
    } catch (e) {
      if (t.abort.signal.aborted) throw e;
      // -32000 は ACP の「ログインが要る」
      const hint = (e as any)?.code === -32000 ? '（エージェントにログインしていない。エージェントの側で先にログインしておく）' : '';
      const msg = `${(e as Error).message || String(e)}${hint}${stderrTail.trim() ? `\n${stderrTail.trim().slice(-600)}` : ''}`;
      t.log(`${(e as Error).stack ?? msg}\n`);
      yield { type: 'result', subtype: 'error', is_error: true, result: msg, duration_ms: Date.now() - started };
    } finally {
      t.abort.signal.removeEventListener('abort', onAbort);
      conn?.close();
      stopAgent(child);
    }
  },

  /** エージェントを起こしてつなぎ、何ができるかを見る（モデルには何も頼まない） */
  async checkModel(model) {
    let stderr = '';
    const child = startAgent(model.name, os.homedir(), (s) => (stderr = (stderr + s).slice(-600)));
    const timer = setTimeout(() => stopAgent(child), 60_000);
    try {
      const { init, close } = await connect(child, { permission: async () => ({ outcome: { outcome: 'cancelled' } }), update: () => {} });
      close();
      const caps = init.agentCapabilities ?? {};
      const sc = caps.sessionCapabilities ?? {};
      const who = init.agentInfo ? `${init.agentInfo.title ?? init.agentInfo.name} ${init.agentInfo.version}` : 'エージェント';
      const can = [
        `iris の道具: ${caps.mcpCapabilities?.http ? 'HTTP' : '橋渡し（標準入出力）'}`,
        `続きから: ${sc.resume ? 'resume' : caps.loadSession ? 'load' : 'できない'}`,
        `約束: ${sc.systemPrompt ? 'systemPrompt' : '最初の頼みに付ける'}`,
      ].join('・');
      const auth = init.authMethods?.length ? '。ログインが要るなら、エージェントの側で先に済ませておく' : '';
      return { ok: true, message: `${who} につながった（ACP ${init.protocolVersion}。${can}）${auth}` };
    } catch (e) {
      return { ok: false, message: `つながらない: ${(e as Error).message}${stderr.trim() ? `（${stderr.trim().slice(-300)}）` : ''}` };
    } finally {
      clearTimeout(timer);
      stopAgent(child);
    }
  },
};

export default plugin;
