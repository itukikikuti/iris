// iris のプラグイン：Codex（Codex SDK。中で `codex exec` を動かす）。
//   - iris の道具は MCP の設定（HTTP の URL）で渡す
//   - この仕組みの約束は developer_instructions で渡す
//   - hook（Stop）は「外のコマンド」なので、hook.mjs を挟んで iris に問い合わせる。
//     iris が書いた hook を信頼させるため、codex に --dangerously-bypass-hook-trust を付けて起こす（入口のスクリプト）
//   - アカウントは複数持てる（Orca と同じ形。accounts.ts）。使うアカウントの CODEX_HOME に向けて起こす
//   - 出来事は Claude Code の stream-json の形に直して返す（iris の画面と記録はその形を読む）
// 作ったセッションだけを受け持つ（メインは Claude）。制限なし（サンドボックスなし・確認なし）。Stop hook で結果を必ず1件出させる。
// 機器の上ではまだ動かせない

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkUsage as checkUsageProbe } from './usage.ts';
import { Codex, type ThreadEvent, type ThreadItem, type ThreadOptions } from '@openai/codex-sdk';
import type { HeadEvent, IrisHost, IrisPlugin } from '../../shared/plugin.ts';
import { activeHome, describeLogin, homeOf, migrateLegacyHome, prepareHome, repairLegacyLink, store } from './accounts.ts';
import { CodexLogin } from './login.ts';

/** ターンの終わりに結果が無いときに頼む文（hook が使えない環境での頼み直しにも使う） */
const RESULT_NUDGE =
  'まだ submit_result で結果を出していない。このターンの結果を submit_result で1回だけ出してから終えて' +
  '（済んだなら done、返事が無いと進めないなら question、途中なら progress）。';

/** 使うアカウントの Codex の置き場所（ログイン。会話の記録はアカウントの間で共有） */
const codexHome = (host: IrisHost) => activeHome(host);

/** 同梱の Codex の入口 */
const codexJs = (host: IrisHost) => path.join(host.appDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');

/** iris が預かる環境変数だけを渡す（iris 自体が Claude Code の中から起こされたときに漏れてくるものは外す） */
function cleanEnv(base: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && k !== 'CLAUDECODE' && !k.startsWith('CLAUDE_CODE_')) env[k] = v;
  return env;
}

/** codex を起こす入口。hook を信頼させる指定を足す（Windows では入口が作れないので hook なしで動かす） */
function launcher(host: IrisHost): string | undefined {
  if (process.platform === 'win32') return undefined;
  const file = path.join(host.home, 'bin', 'codex-iris');
  const body = `#!/bin/sh\n# iris が codex を起こす入口（iris が書いた hook を信頼させる）\nsub="$1"; shift\nexec '${process.execPath}' '${codexJs(host)}' "$sub" --dangerously-bypass-hook-trust "$@"\n`;
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== body) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, { mode: 0o755 });
  }
  return file;
}

/** hook として Codex に渡すコマンド（hook.mjs が iris に問い合わせ、Codex の形で答える） */
const hookCommand = (event: 'Stop' | 'PreToolUse', url: string) =>
  `'${process.execPath}' '${path.join(path.dirname(fileURLToPath(import.meta.url)), 'hook.mjs')}' ${event} '${url}'`;

/** Codex の項目を、Claude Code の stream-json の形（assistant の tool_use と user の tool_result）に直す */
function* toEvents(item: ThreadItem, phase: 'started' | 'completed'): Generator<HeadEvent> {
  const use = (name: string, input: unknown) => ({
    type: 'assistant',
    uuid: `${item.id}-use`,
    message: { content: [{ type: 'tool_use', id: item.id, name, input }] },
  });
  const result = (content: string, isError = false) => ({
    type: 'user',
    uuid: `${item.id}-result`,
    message: { content: [{ type: 'tool_result', tool_use_id: item.id, content, is_error: isError }] },
  });
  switch (item.type) {
    case 'agent_message':
      if (phase === 'completed') yield { type: 'assistant', uuid: item.id, message: { content: [{ type: 'text', text: item.text }] } };
      return;
    case 'reasoning':
      if (phase === 'completed') yield { type: 'assistant', uuid: item.id, message: { content: [{ type: 'thinking', thinking: item.text }] } };
      return;
    case 'command_execution':
      if (phase === 'started') yield use('Bash', { command: item.command });
      else yield result(item.aggregated_output || `（終了コード ${item.exit_code ?? '?'}）`, item.status === 'failed' || (item.exit_code ?? 0) !== 0);
      return;
    case 'file_change':
      if (phase === 'started') yield use('apply_patch', { changes: item.changes });
      else yield result(item.changes.map((c) => `${c.kind}: ${c.path}`).join('\n'), item.status === 'failed');
      return;
    case 'mcp_tool_call':
      if (phase === 'started') yield use(`mcp__${item.server}__${item.tool}`, item.arguments ?? {});
      else {
        const text = item.error?.message ?? (item.result?.content ?? []).map((c) => (c?.type === 'text' ? c.text : '')).join('\n');
        yield result(text, item.status === 'failed');
      }
      return;
    case 'web_search':
      if (phase === 'started') yield use('WebSearch', { query: item.query });
      else yield result('');
      return;
    case 'todo_list':
      if (phase === 'completed')
        yield use('TodoWrite', { todos: item.items.map((i) => ({ content: i.text, status: i.completed ? 'completed' : 'pending' })) });
      return;
    case 'error':
      // hook の信頼を飛ばしたことの知らせは、iris が自分で付けた指定なので出さない
      if (phase === 'completed' && !item.message.includes('--dangerously-bypass-hook-trust')) yield { type: 'system', subtype: 'notice', uuid: item.id, text: item.message };
      return;
  }
}

// ---- image_gen で作った画像 ----
// Codex は作った画像を CODEX_HOME/generated_images/<スレッドID>/ に置くが、SDK の出来事には載らない。
// そこでターンの途中と終わりにそのフォルダを見て、新しい画像を iris の media に写し、
// 「画像生成」の道具の呼び出しとして出す（画面はその画像をそのまま見せる）

const IMAGE_FILE = /\.(png|jpe?g|webp|gif)$/i;

const generatedDir = (home: string, thread: string) => path.join(home, 'generated_images', thread);

function listImages(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((n) => IMAGE_FILE.test(n)).sort();
  } catch {
    return [];
  }
}

/** 画像を media に写し、道具の呼び出しの形で出す */
function* imageEvents(src: string, mediaDir: string, prompt?: string): Generator<HeadEvent> {
  const name = path.basename(src);
  const dest = path.join(mediaDir, name);
  try {
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.copyFileSync(src, dest);
  } catch {
    return;
  }
  const id = `image-${name.replace(/\.[^.]+$/, '')}`;
  yield { type: 'assistant', uuid: `${id}-use`, message: { content: [{ type: 'tool_use', id, name: 'image_gen', input: { path: dest, ...(prompt ? { prompt } : {}) } }] } };
  yield { type: 'user', uuid: `${id}-result`, message: { content: [{ type: 'tool_result', tool_use_id: id, content: dest, is_error: false }] } };
}

/** そのターンで新しくできた画像を見張る */
class GeneratedImages {
  private seen = new Set<string>();
  private home: string;
  private mediaDir: string;
  constructor(home: string, mediaDir: string) {
    this.home = home;
    this.mediaDir = mediaDir;
  }
  /** 始める前からあるものは出さない */
  skipExisting(thread: string | undefined): void {
    if (thread) for (const n of listImages(generatedDir(this.home, thread))) this.seen.add(n);
  }
  /** 出来事に保存先が載っていたとき */
  *saved(item: unknown): Generator<HeadEvent> {
    const it = item as { savedPath?: unknown; revisedPrompt?: unknown } | null;
    if (typeof it?.savedPath !== 'string' || !IMAGE_FILE.test(it.savedPath)) return;
    const name = path.basename(it.savedPath);
    if (this.seen.has(name) || !fs.existsSync(it.savedPath)) return;
    this.seen.add(name);
    yield* imageEvents(it.savedPath, this.mediaDir, typeof it.revisedPrompt === 'string' ? it.revisedPrompt : undefined);
  }
  /** フォルダを見る。途中では、書いている最中かもしれない新しすぎるものは次に回す */
  *scan(thread: string | undefined, final: boolean): Generator<HeadEvent> {
    if (!thread) return;
    const dir = generatedDir(this.home, thread);
    for (const n of listImages(dir)) {
      if (this.seen.has(n)) continue;
      const file = path.join(dir, n);
      if (!final) {
        try {
          if (Date.now() - fs.statSync(file).mtimeMs < 2000) continue;
        } catch {
          continue;
        }
      }
      this.seen.add(n);
      yield* imageEvents(file, this.mediaDir);
    }
  }
}

let login: CodexLogin | undefined;
/** ログインの途中のアカウント（新しく足すものなら、止めたときにフォルダを片づける） */
let pending: { id: string; isNew: boolean; host: IrisHost } | undefined;

/** そのアカウントの使用量を覗き、アカウントに残す */
async function refreshAccountUsage(host: IrisHost, id: string) {
  const s = store(host);
  try {
    const { snap, plan } = await checkUsageProbe(codexJs(host), { ...cleanEnv(process.env), CODEX_HOME: prepareHome(host, homeOf(host, id)) });
    // ログインしたときの契約（describeLogin）が古いままにならないよう、取れたらここでも更新する
    if (snap) s.update(id, { usage: snap, usageError: undefined, ...(plan ? { detail: plan } : {}) });
    else if (plan) s.update(id, { detail: plan });
    return snap;
  } catch (e) {
    s.update(id, { usageError: (e as Error).message });
    return undefined;
  }
}

const plugin: IrisPlugin = {
  id: 'codex',
  label: 'Codex',
  kinds: [{ key: 'codex', label: 'Codex', placeholder: 'モデル（空欄でデフォルト。例: gpt-5.6）', nameOptional: true, effort: true }],
  // iris の外（別の端末の codex など）で使った分も画面に反映されるよう、Ollama と同じく定期的に取り直す
  usagePollMs: 5 * 60_000,

  setup(host) {
    // 移せなくても、プラグインは読み込む（ログインし直せば使える）
    try {
      migrateLegacyHome(host);
      repairLegacyLink(host);
    } catch (e) {
      console.error(`[iris] Codex の前の形のログインを移せなかった: ${(e as Error).message}`);
    }
  },

  /** 使うアカウントの利用枠（codex app-server のレート制限情報。ログインしていなければ取れない） */
  async checkUsage(host) {
    const acc = store(host).active();
    return acc ? refreshAccountUsage(host, acc.id) : null;
  },

  /** Codex が持っているモデルの一覧（codex debug models。ログインしていれば、そのアカウントで使えるものに更新される） */
  async listModels(_kind, host) {
    const out = await new Promise<string>((resolve, reject) => {
      execFile(
        process.execPath,
        [codexJs(host), 'debug', 'models'],
        { env: { ...cleanEnv(process.env), CODEX_HOME: codexHome(host) }, timeout: 60_000, maxBuffer: 32 * 1024 * 1024 },
        (e, stdout, stderr) => (e ? reject(new Error(`モデル一覧を取得できませんでした: ${(stderr || e.message).trim().slice(0, 300)}`)) : resolve(stdout)),
      );
    });
    // codex debug models の出力（形は確かめていない。使う欄だけ）
    const models: { slug?: unknown; display_name?: unknown; description?: unknown; visibility?: string; priority?: number }[] = JSON.parse(out.slice(out.indexOf('{'))).models ?? [];
    return models
      .filter((m) => m.visibility === 'list')
      .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
      .map((m) => ({ name: String(m.slug), label: String(m.display_name ?? m.slug), description: m.description ? String(m.description) : undefined }));
  },

  login: {
    // 使うアカウントがあり、そのログインが生きているか
    loggedIn: async (host) => {
      const acc = store(host).active();
      return acc ? new CodexLogin(codexJs(host), prepareHome(host, homeOf(host, acc.id)), () => {}).loggedIn() : false;
    },
    state: () => login?.state ?? { status: 'idle' },
    // account を指せばそのアカウントのログインし直し、無ければアカウントを足す
    start: async (host, account) => {
      login?.stop();
      const s = store(host);
      if (pending?.isNew) s.discard(pending.id);
      if (account && !s.get(account)) throw new Error(`アカウントが見つかりません: ${account}`);
      const target = account ? { id: account, isNew: false, host } : { id: s.reserve().id, isNew: true, host };
      pending = target;
      const home = prepareHome(host, homeOf(host, target.id));
      login = new CodexLogin(
        codexJs(host),
        home,
        () => {
          const meta = { kind: 'chatgpt', ...describeLogin(home) };
          if (target.isNew) s.add({ id: target.id, ...meta });
          else s.update(target.id, meta);
          s.activate(target.id);
          pending = undefined;
          host.changed();
          void refreshAccountUsage(host, target.id).then(() => host.changed());
        },
        () => {
          if (target.isNew) s.discard(target.id);
          pending = undefined;
        },
      );
      return login.start();
    },
    cancel: () => {
      login?.stop();
      if (login) login.state = { status: 'idle' };
      // 足している途中のアカウントは、フォルダごと片づける
      if (pending?.isNew) store(pending.host).discard(pending.id);
      pending = undefined;
    },
  },

  accounts: {
    async list(host) {
      const s = store(host);
      const active = s.active()?.id;
      return s.list().map((a) => ({
        id: a.id,
        label: a.label,
        active: a.id === active,
        kindLabel: 'ChatGPT',
        detail: a.detail,
        usage: a.usage,
        usageError: a.usageError,
      }));
    },
    async activate(host, id) {
      store(host).activate(id);
      host.changed();
    },
    async remove(host, id) {
      store(host).remove(id);
      repairLegacyLink(host);
      host.changed();
    },
    async rename(host, id, label) {
      store(host).update(id, { label: label.trim() || 'ChatGPT' });
      host.changed();
    },
    async refreshUsage(host, id) {
      await refreshAccountUsage(host, id);
      host.changed();
    },
  },

  async *run(t, host) {
    const launch = launcher(host);
    const hooksOn = !!launch;
    const started = Date.now();
    let lastText = '';
    let usage: Extract<ThreadEvent, { type: 'turn.completed' }>['usage'] | undefined;
    const home = codexHome(host);
    const images = new GeneratedImages(home, t.mediaDir);
    images.skipExisting(t.resumeId);
    let thread = t.resumeId;
    try {
      const hooks = hooksOn ? { Stop: [{ hooks: [{ type: 'command', command: hookCommand('Stop', t.hooks.url('stop')), timeout: 30 }] }] } : undefined;
      const codex = new Codex({
        codexPathOverride: launch,
        env: { ...cleanEnv(process.env), CODEX_HOME: home },
        config: {
          developer_instructions: `${t.instructions}- image_gen で作った画像は、iris が ${t.mediaDir}/ に写して会話に自動で表示する（base64 を書き出したり、自分で写したりしなくてよい）。あとで見せ直すときは、写した先のパス（${t.mediaDir}/<ファイル名>）を書く。\n`,
          // iris の道具は確認なしで使わせる（確認なし（approval never）のままだと、MCP の道具は呼ぶたびに断られる）
          mcp_servers: { iris: { url: t.tools.url, default_tools_approval_mode: process.env.IRIS_CODEX_MCP_APPROVAL ?? 'approve' } },
          ...(hooks ? { hooks } : {}),
        },
      });
      const opts: ThreadOptions = {
        model: t.model.name || undefined,
        workingDirectory: t.session.cwd || os.homedir(),
        skipGitRepoCheck: true,
        approvalPolicy: 'never',
        sandboxMode: 'danger-full-access',
        networkAccessEnabled: true,
        webSearchMode: 'live',
        ...(t.session.effort ? { modelReasoningEffort: t.session.effort } : {}),
      };
      const conv = t.resumeId ? codex.resumeThread(t.resumeId, opts) : codex.startThread(opts);

      const runOnce = async function* (prompt: string): AsyncGenerator<HeadEvent> {
        const { events } = await conv.runStreamed(prompt, { signal: t.abort.signal });
        for await (const ev of events as AsyncGenerator<ThreadEvent>) {
          yield* images.scan(thread, false);
          if (ev.type === 'thread.started') {
            thread = ev.thread_id;
            t.onSessionId(ev.thread_id);
            yield { type: 'system', subtype: 'init', session_id: ev.thread_id, model: t.model.name || 'codex', tools: [] };
          } else if (ev.type === 'item.started') {
            yield* toEvents(ev.item, 'started');
          } else if (ev.type === 'item.completed') {
            if (ev.item.type === 'agent_message') lastText = ev.item.text;
            yield* images.saved(ev.item);
            yield* toEvents(ev.item, 'completed');
          } else if (ev.type === 'turn.completed') {
            usage = ev.usage;
          } else if (ev.type === 'turn.failed') {
            // 理由が空のこともあるので、そのときは出来事を丸ごと出す
            throw new Error(ev.error?.message || `ターンが失敗しました: ${JSON.stringify(ev)}`);
          } else if (ev.type === 'error') {
            // 「つなぎ直している」などの途中の知らせ。これだけでは失敗ではない（失敗なら turn.failed か、codex が終わる）
            t.log(`${ev.message}\n`);
            yield { type: 'system', subtype: 'notice', text: ev.message };
          }
        }
      };

      yield* runOnce(t.prompt);
      // hook が使えないとき（Windows など）は、結果が出ていなければ一度だけ頼み直す
      if (!hooksOn && t.hooks.stop(false)) yield* runOnce(RESULT_NUDGE);
      yield* images.scan(thread, true);
      yield { type: 'result', subtype: 'success', is_error: false, result: lastText, num_turns: 1, duration_ms: Date.now() - started, usage };
    } catch (e) {
      if (t.abort.signal.aborted) throw e;
      const msg = (e as Error).message || String(e) || '（理由不明）';
      t.log(`${(e as Error).stack ?? msg}\n`);
      yield* images.scan(thread, true);
      yield { type: 'result', subtype: 'error', is_error: true, result: msg, duration_ms: Date.now() - started };
    }
  },

  /** Codex のモデルに短い質問をして、答えが返るか見る */
  async checkModel(model, host) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 120_000);
    try {
      const codex = new Codex({ env: { ...cleanEnv(process.env), CODEX_HOME: codexHome(host) } });
      const thread = codex.startThread({ model: model.name || undefined, skipGitRepoCheck: true, sandboxMode: 'read-only', approvalPolicy: 'never', workingDirectory: os.tmpdir() });
      const turn = await thread.run('Reply with exactly: ok', { signal: abort.signal });
      return { ok: true, message: `応答がありました（${turn.finalResponse.trim().slice(0, 40)}）` };
    } catch (e) {
      const msg = (e as Error).message;
      return {
        ok: false,
        message: abort.signal.aborted ? '時間内に応答がありませんでした' : /auth|login|401/i.test(msg) ? `Codex にログインしていません（プラグイン画面でログインしてください）: ${msg.slice(0, 160)}` : `利用できません: ${msg.slice(0, 200)}`,
      };
    } finally {
      clearTimeout(timer);
    }
  },
};

export default plugin;
