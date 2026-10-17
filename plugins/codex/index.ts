// iris のプラグイン：Codex（Codex SDK。中で `codex exec` を動かす）。
//   - iris の道具は MCP の設定（HTTP の URL）で渡す
//   - この仕組みの約束は developer_instructions で渡す
//   - hook（Stop・PreToolUse）は「外のコマンド」なので、hook.mjs を挟んで iris に問い合わせる。
//     iris が書いた hook を信頼させるため、codex に --dangerously-bypass-hook-trust を付けて起こす（入口のスクリプト）
//   - ログイン（ChatGPT のアカウント）は、このプラグインの置き場所（CODEX_HOME）に持つ
//   - 出来事は Claude Code の stream-json の形に直して返す（iris の画面と記録はその形を読む）
// メイン：シェルとファイルの書き換え（apply_patch）は hook で断り、ファイルは iris の道具（専用フォルダの中だけ）で扱う。
//         Web 検索は使える（Codex の外で動く道具なので hook は効かない）。送信は中継を通す
// 作ったセッション：制限なし（サンドボックスなし・確認なし）。Stop hook で結果を必ず1件出させる。
//                   機器の上ではまだ動かせない

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Codex, type ThreadEvent, type ThreadItem, type ThreadOptions } from '@openai/codex-sdk';
import type { IrisHost, IrisPlugin } from '../../shared/plugin.ts';
import { CodexLogin } from './login.ts';

/** ターンの終わりに結果が無いときに頼む文（hook が使えない環境での頼み直しにも使う） */
const RESULT_NUDGE =
  'まだ submit_result で結果を出していない。このターンの結果を submit_result で1回だけ出してから終えて' +
  '（済んだなら done、返事が無いと進めないなら question、途中なら progress）。';

/** Codex（ChatGPT のログイン）の本来の送り先 */
const UPSTREAM = 'https://chatgpt.com/backend-api/codex';

/** このプラグインの Codex の置き場所（ログイン・スレッドの記録） */
const codexHome = (host: IrisHost) => path.join(host.home, 'codex-home');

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
function* toEvents(item: ThreadItem, phase: 'started' | 'completed'): Generator<any> {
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
        const text = item.error?.message ?? (item.result?.content ?? []).map((c: any) => (c?.type === 'text' ? c.text : '')).join('\n');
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


let login: CodexLogin | undefined;
const loginOf = (host: IrisHost) => (login ??= new CodexLogin(codexJs(host), codexHome(host), () => host.changed()));

const plugin: IrisPlugin = {
  id: 'codex',
  label: 'Codex',
  kinds: [{ key: 'codex', label: 'Codex', placeholder: 'モデル（空なら既定。例: gpt-5.6）', nameOptional: true, effort: true }],
  // シェルを使わせないので、メインには iris の専用フォルダの道具（読む・書く・探す）が要る
  mainFileTools: true,
  relay: { upstream: () => UPSTREAM, record: /\/responses$/ },

  login: {
    loggedIn: (host) => loginOf(host).loggedIn(),
    state: () => login?.state ?? { status: 'idle' },
    start: (host) => loginOf(host).start(),
    cancel: () => {
      login?.stop();
      if (login) login.state = { status: 'idle' };
    },
  },

  async *run(t, host) {
    const isMain = t.session.role === 'main';
    const hooksOn = !!launcher(host);
    const started = Date.now();
    let lastText = '';
    let usage: any;
    try {
      const hooks = hooksOn
        ? {
            Stop: [{ hooks: [{ type: 'command', command: hookCommand('Stop', t.hooks.url('stop')), timeout: 30 }] }],
            ...(isMain ? { PreToolUse: [{ hooks: [{ type: 'command', command: hookCommand('PreToolUse', t.hooks.url('toolUse')), timeout: 30 }] }] } : {}),
          }
        : undefined;
      const codex = new Codex({
        codexPathOverride: launcher(host),
        env: { ...cleanEnv(process.env), CODEX_HOME: codexHome(host) },
        config: {
          developer_instructions: t.instructions,
          // iris の道具は確認なしで使わせる（確認なし（approval never）のままだと、MCP の道具は呼ぶたびに断られる）
          mcp_servers: { iris: { url: t.tools.url, default_tools_approval_mode: process.env.IRIS_CODEX_MCP_APPROVAL ?? 'approve' } },
          ...(hooks ? { hooks } : {}),
          // メインには作業フォルダの AGENTS.md などを読ませない（利用者の設定を読ませないのと同じ）。
          // メインの送信は中継を通し、送った中身を記憶画面で見られるようにする（WebSocket を使わせず、普通の HTTP で送らせる）
          ...(isMain
            ? {
                project_doc_max_bytes: 0,
                ...(t.relayUrl ? { openai_base_url: t.relayUrl } : {}),
                features: { responses_websockets: false, responses_websockets_v2: false },
              }
            : {}),
        },
      });
      fs.mkdirSync(codexHome(host), { recursive: true });
      const opts: ThreadOptions = {
        model: t.model.name || undefined,
        workingDirectory: t.session.cwd || os.homedir(),
        skipGitRepoCheck: true,
        approvalPolicy: 'never',
        // メインは書ける場所を専用フォルダだけにし、Web 検索だけ外に出す。作ったセッションは制限なし
        sandboxMode: isMain ? 'workspace-write' : 'danger-full-access',
        networkAccessEnabled: !isMain,
        webSearchMode: 'live',
        ...(t.session.effort ? { modelReasoningEffort: t.session.effort } : {}),
      };
      const thread = t.resumeId ? codex.resumeThread(t.resumeId, opts) : codex.startThread(opts);

      const runOnce = async function* (prompt: string): AsyncGenerator<any> {
        const { events } = await thread.runStreamed(prompt, { signal: t.abort.signal });
        for await (const ev of events as AsyncGenerator<ThreadEvent>) {
          if (ev.type === 'thread.started') {
            t.onSessionId(ev.thread_id);
            yield { type: 'system', subtype: 'init', session_id: ev.thread_id, model: t.model.name || 'codex', tools: [] };
          } else if (ev.type === 'item.started') {
            yield* toEvents(ev.item, 'started');
          } else if (ev.type === 'item.completed') {
            if (ev.item.type === 'agent_message') lastText = ev.item.text;
            yield* toEvents(ev.item, 'completed');
          } else if (ev.type === 'turn.completed') {
            usage = ev.usage;
          } else if (ev.type === 'turn.failed') {
            // 理由が空のこともあるので、そのときは出来事を丸ごと出す
            throw new Error(ev.error?.message || `ターンが失敗した: ${JSON.stringify(ev)}`);
          } else if (ev.type === 'error') {
            // 「つなぎ直している」などの途中の知らせ。これだけでは失敗ではない（失敗なら turn.failed か、codex が終わる）
            t.log(`${ev.message}\n`);
            yield { type: 'system', subtype: 'notice', text: ev.message };
          }
        }
      };

      yield* runOnce(t.prompt);
      // hook が使えないとき（Windows など）は、結果が出ていなければ一度だけ頼み直す
      if (!hooksOn && !isMain && t.hooks.stop(false)) yield* runOnce(RESULT_NUDGE);
      yield { type: 'result', subtype: 'success', is_error: false, result: lastText, num_turns: 1, duration_ms: Date.now() - started, usage };
    } catch (e) {
      if (t.abort.signal.aborted) throw e;
      const msg = (e as Error).message || String(e) || '（理由が分からない）';
      t.log(`${(e as Error).stack ?? msg}\n`);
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
      return { ok: true, message: `答えが返ってきた（${turn.finalResponse.trim().slice(0, 40)}）` };
    } catch (e) {
      const msg = (e as Error).message;
      return {
        ok: false,
        message: abort.signal.aborted ? '時間内に答えなかった' : /auth|login|401/i.test(msg) ? `Codex にログインしていない（プラグインの画面でログインする）: ${msg.slice(0, 160)}` : `使えない: ${msg.slice(0, 200)}`,
      };
    } finally {
      clearTimeout(timer);
    }
  },
};

export default plugin;
