// iris のプラグイン：Gemini CLI（`gemini -p … --output-format stream-json` を1ターンごとに動かす）。
//   - iris の道具は、Gemini CLI の設定（settings.json）の MCP（HTTP の URL）で渡す
//   - この仕組みの約束は、Gemini CLI の全体の約束のファイル（GEMINI.md）に書いて渡す
//   - 道具はすべて確認なしで使わせる（--approval-mode yolo。作ったセッションは制限なし）
//   - Stop hook に当たるものは使わず、結果を出さずに終えたら、iris がもう一度頼む
//   - ログインは Gemini の API キーを貼る（Google AI Studio で作る）
//   - Gemini CLI の設定・記録は、セッションごとにこのプラグインの置き場所に持つ（道具の URL がターンごとに違うので、同時に動いても混ざらないように）
//   - 出来事は Claude Code の stream-json の形に直して返す（iris の画面と記録はその形を読む）
// 作ったセッションだけを受け持つ（メインは Claude）。機器の上ではまだ動かせない。

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { HeadEvent, IrisHost, IrisPlugin, ModelChoice, PluginTurn } from '../../shared/plugin.ts';

/** API キーが無いとき（Google のアカウントでのログイン）に出す、Gemini CLI が知っているモデル */
const KNOWN_MODELS: ModelChoice[] = [
  { name: '', label: 'デフォルト（Gemini CLI が選択）' },
  { name: 'auto-gemini-3', label: '自動（Gemini 3）' },
  { name: 'gemini-3-pro-preview', label: 'Gemini 3 Pro（プレビュー）' },
  { name: 'gemini-3-flash-preview', label: 'Gemini 3 Flash（プレビュー）' },
  { name: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
  { name: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
];

/** iris の道具の名前（Gemini CLI は、ほかと名前がぶつからなければ MCP の道具を素の名前で出す） */
const IRIS_TOOLS = new Set(['submit_result', 'add_user_todo']);

const keyFile = (host: IrisHost) => path.join(host.home, 'api-key');
const readKey = (host: IrisHost) => {
  try {
    return fs.readFileSync(keyFile(host), 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
};

/** 同梱の Gemini CLI の入口 */
function geminiJs(): string {
  const require = createRequire(import.meta.url);
  const dir = path.dirname(require.resolve('@google/gemini-cli/package.json'));
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  return path.join(dir, typeof pkg.bin === 'string' ? pkg.bin : pkg.bin.gemini);
}

/** iris が預かる環境変数だけを渡す（iris 自体が Claude Code の中から起こされたときに漏れてくるものや、利用者の Gemini の設定は外す） */
function cleanEnv(base: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  const skip = /^(CLAUDECODE|CLAUDE_CODE_.*|GEMINI_.*|GOOGLE_API_KEY|GOOGLE_GENAI_.*)$/;
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !skip.test(k)) env[k] = v;
  return env;
}

/** セッションごとの Gemini CLI の置き場所を用意する（設定・約束・記録） */
function prepareHome(host: IrisHost, sessionId: string, opts: { mcpUrl?: string; instructions?: string }): string {
  const home = path.join(host.home, 'sessions', sessionId.replace(/[^\w.-]/g, '_'));
  const dir = path.join(home, '.gemini');
  fs.mkdirSync(dir, { recursive: true });
  const settings = {
    security: { auth: { selectedType: 'gemini-api-key' } },
    general: { disableAutoUpdate: true, disableUpdateNag: true },
    privacy: { usageStatisticsEnabled: false },
    telemetry: { enabled: false },
    ...(opts.mcpUrl ? { mcpServers: { iris: { httpUrl: opts.mcpUrl, trust: true } } } : {}),
  };
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings, null, 2));
  fs.writeFileSync(path.join(dir, 'GEMINI.md'), opts.instructions ?? '');
  return home;
}

/** Gemini CLI を1回動かす。出来事（stream-json）を1行ずつ返す */
async function* runGemini(o: { home: string; key?: string; cwd: string; prompt: string; model?: string; resume?: string; sessionId?: string; signal: AbortSignal; log: (s: string) => void }): AsyncGenerator<any> {
  const args = [geminiJs(), '-p', o.prompt, '--output-format', 'stream-json', '--approval-mode', 'yolo', '--skip-trust'];
  if (o.model) args.push('--model', o.model);
  if (o.resume) args.push('--resume', o.resume);
  else if (o.sessionId) args.push('--session-id', o.sessionId);
  const child: ChildProcess = spawn(process.execPath, args, {
    cwd: o.cwd,
    env: { ...cleanEnv(process.env), GEMINI_CLI_HOME: o.home, GEMINI_CLI_NO_RELAUNCH: 'true', ...(o.key ? { GEMINI_API_KEY: o.key } : {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const onAbort = () => child.kill('SIGTERM');
  o.signal.addEventListener('abort', onAbort, { once: true });
  let stderr = '';
  // 起こせなかったとき。聞き手が無いとプロセスごと落ちる（終わりは close で伝わる）
  child.on('error', (e) => {
    stderr = `${stderr}\n${e.message}`.slice(-2000);
    o.log(`${e.message}\n`);
  });
  child.stderr!.on('data', (b: Buffer) => {
    stderr = (stderr + b.toString()).slice(-2000);
    o.log(b.toString());
  });
  const exited = new Promise<number | null>((r) => child.once('close', (code) => r(code)));
  let buf = '';
  try {
    for await (const chunk of child.stdout!) {
      buf += chunk.toString();
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith('{')) continue;
        try {
          yield JSON.parse(line);
        } catch {
          // 出来事でない行は飛ばす
        }
      }
    }
    const code = await exited;
    if (code !== 0 && !o.signal.aborted) yield { type: 'exit', code, stderr };
  } finally {
    o.signal.removeEventListener('abort', onAbort);
    if (child.exitCode === null) child.kill('SIGTERM');
  }
}

/** Gemini CLI の道具の名前を、画面と記録に出す名前にする（iris の道具は他の頭と同じ形） */
function toolName(name: string): string {
  const m = name.match(/^(?:mcp_)?iris(?:__|_)(.+)$/);
  if (m) return `mcp__iris__${m[1]}`;
  return IRIS_TOOLS.has(name) ? `mcp__iris__${name}` : name;
}

/** 1回分の出来事を、Claude Code の形に直す */
async function* toEvents(t: PluginTurn, run: AsyncGenerator<any>, state: { lastText: string; sessionId?: string; usage: unknown; error?: string }): AsyncGenerator<HeadEvent> {
  let text = '';
  const flush = function* () {
    if (text.trim()) {
      state.lastText = text;
      yield { type: 'assistant', message: { content: [{ type: 'text', text }] } };
    }
    text = '';
  };
  for await (const ev of run) {
    switch (ev.type) {
      case 'init':
        if (ev.session_id && !state.sessionId) {
          state.sessionId = ev.session_id;
          t.onSessionId(ev.session_id);
          yield { type: 'system', subtype: 'init', session_id: ev.session_id, model: ev.model ?? t.model.name, tools: [] };
        }
        break;
      case 'message':
        if (ev.role === 'assistant' && typeof ev.content === 'string') text = ev.delta ? text + ev.content : ev.content;
        break;
      case 'tool_use':
        yield* flush();
        yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: ev.tool_id, name: toolName(String(ev.tool_name ?? '')), input: ev.parameters ?? {} }] } };
        break;
      case 'tool_result':
        yield* flush();
        yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: ev.tool_id, content: String(ev.output ?? ev.error?.message ?? ''), is_error: ev.status === 'error' }] } };
        break;
      case 'error':
        yield* flush();
        yield { type: 'system', subtype: 'notice', text: `Gemini CLI: ${ev.message ?? ''}` };
        break;
      case 'result':
        yield* flush();
        if (ev.stats) state.usage = { input_tokens: ev.stats.input_tokens ?? 0, output_tokens: ev.stats.output_tokens ?? 0, cache_read_input_tokens: ev.stats.cached ?? 0 };
        if (ev.status === 'error') state.error = ev.error?.message ?? 'Gemini CLI がエラーで終了しました';
        break;
      case 'exit':
        yield* flush();
        state.error ??= `Gemini CLI が終了しました（終了コード ${ev.code}）: ${String(ev.stderr ?? '').trim().slice(-500)}`;
        break;
    }
  }
  yield* flush();
}

const plugin: IrisPlugin = {
  id: 'gemini',
  label: 'Gemini CLI',
  kinds: [{ key: 'gemini', label: 'Gemini', placeholder: 'モデル（空欄でデフォルト。例: gemini-3-pro-preview）', nameOptional: true, effort: false }],

  login: {
    loggedIn: async (host) => !!readKey(host),
    secret: {
      label: 'Gemini の API キーを貼り付け',
      placeholder: 'AIza…',
      help: 'Google AI Studio（aistudio.google.com）の「Get API key」で作成します。無料枠もあります。',
    },
    async setSecret(host, value) {
      const key = value.trim();
      if (!key) return fs.rmSync(keyFile(host), { force: true });
      fs.writeFileSync(keyFile(host), key, { mode: 0o600 });
    },
  },

  /** 使えるモデルの一覧（API キーがあれば Gemini の API に聞く） */
  async listModels(_kind, host) {
    const key = readKey(host);
    if (!key) return KNOWN_MODELS;
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`モデル一覧を取得できませんでした（HTTP ${res.status}）: ${(await res.text()).slice(0, 200)}`);
    const j = (await res.json()) as { models?: { name: string; displayName?: string; description?: string; supportedGenerationMethods?: string[] }[] };
    const models = (j.models ?? [])
      .filter((m) => m.name.includes('gemini') && (m.supportedGenerationMethods ?? []).includes('generateContent'))
      .map((m) => ({ name: m.name.replace(/^models\//, ''), label: m.displayName ?? m.name, description: m.description }));
    return [KNOWN_MODELS[0], ...models];
  },

  async *run(t, host) {
    const started = Date.now();
    const cwd = t.session.cwd || os.homedir();
    const state: { lastText: string; sessionId?: string; usage: unknown; error?: string } = { lastText: '', usage: undefined };
    try {
      const key = readKey(host);
      if (!key) throw new Error('Gemini の API キーが未設定です（プラグイン画面で貼り付けてください）');
      const home = prepareHome(host, t.session.id, { mcpUrl: t.tools.url, instructions: t.instructions });
      const once = (prompt: string, resume?: string) =>
        toEvents(
          t,
          runGemini({ home, key, cwd, prompt, model: t.model.name || undefined, resume, sessionId: resume ? undefined : t.newSessionId, signal: t.abort.signal, log: t.log }),
          state,
        );

      yield* once(t.prompt, t.resumeId);
      // 続きの会話が無くなっていたら、新しく始め直す
      if (t.resumeId && !state.sessionId && state.error && !t.abort.signal.aborted) {
        yield { type: 'system', subtype: 'notice', text: `前の会話を続けられなかったため、新しく開始します: ${state.error}` };
        state.error = undefined;
        yield* once(t.prompt);
      }
      // Stop hook に当たるものは使わないので、結果を出さずに終えたら一度だけ頼み直す
      const again = !state.error && state.sessionId ? t.hooks.stop(false) : undefined;
      if (again && !t.abort.signal.aborted) yield* once(again, state.sessionId);
      if (t.abort.signal.aborted) throw new Error('停止しました');
      if (state.error) throw new Error(state.error);
      yield { type: 'result', subtype: 'success', is_error: false, result: state.lastText, num_turns: 1, duration_ms: Date.now() - started, usage: state.usage };
    } catch (e) {
      if (t.abort.signal.aborted) throw e;
      const msg = (e as Error).message || String(e);
      t.log(`${(e as Error).stack ?? msg}\n`);
      yield { type: 'result', subtype: 'error', is_error: true, result: msg, duration_ms: Date.now() - started };
    }
  },

  /** そのモデルに短い質問をして、答えが返るか見る */
  async checkModel(model, host) {
    const key = readKey(host);
    if (!key) return { ok: false, message: 'Gemini の API キーが未設定です（プラグイン画面で貼り付けてください）' };
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 120_000);
    // 同時の確認がぶつからないよう、確認ごとに置き場所を分ける
    const home = prepareHome(host, `check-${randomUUID()}`, {});
    try {
      let said = '';
      let error = '';
      for await (const ev of runGemini({ home, key, cwd: os.tmpdir(), prompt: 'Reply with exactly: ok', model: model.name || undefined, signal: abort.signal, log: () => {} })) {
        if (ev.type === 'message' && ev.role === 'assistant') said += ev.content ?? '';
        if (ev.type === 'result' && ev.status === 'error') error = ev.error?.message ?? 'エラー';
        if (ev.type === 'exit') error ||= String(ev.stderr ?? '').trim().slice(-300) || `終了コード ${ev.code}`;
      }
      if (abort.signal.aborted) return { ok: false, message: '時間内に応答がありませんでした' };
      return error ? { ok: false, message: `利用できません: ${error.slice(0, 300)}` } : { ok: true, message: `応答がありました（${said.trim().slice(0, 40)}）` };
    } finally {
      clearTimeout(timer);
      fs.rmSync(home, { recursive: true, force: true });
    }
  },
};

export default plugin;
