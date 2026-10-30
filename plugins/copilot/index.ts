// iris のプラグイン：GitHub Copilot CLI（GitHub Copilot SDK。中で Copilot CLI の本体を動かし、JSON-RPC で話す）。
//   - iris の道具は MCP（HTTP の URL）で渡す
//   - この仕組みの約束は systemMessage（標準に足す形）で渡す
//   - 結果を出さずに終えようとしたら、onAgentStop hook で止めて出させる
//   - 道具はすべて確認なしで使わせる（作ったセッションは制限なし）
//   - ログインは GitHub のトークン（Copilot Requests の権限を付けた fine-grained PAT など）を貼る。
//     トークンと Copilot の記録は、このプラグインの置き場所に持つ
//   - 出来事は Claude Code の stream-json の形に直して返す（iris の画面と記録はその形を読む）
// 作ったセッションだけを受け持つ（メインは Claude）。機器の上ではまだ動かせない。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CopilotClient, approveAll, type CopilotSession, type SessionConfig, type SessionEvent } from '@github/copilot-sdk';
import type { IrisHost, IrisPlugin, PluginTurn } from '../../shared/plugin.ts';

const tokenFile = (host: IrisHost) => path.join(host.home, 'token');
const readToken = (host: IrisHost) => {
  try {
    return fs.readFileSync(tokenFile(host), 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
};

/** iris が預かる環境変数だけを渡す（iris 自体が Claude Code の中から起こされたときに漏れてくるものは外す。GitHub のトークンも、預かったものだけを使う） */
function cleanEnv(base: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  const skip = /^(CLAUDECODE|CLAUDE_CODE_.*|COPILOT_.*|GH_TOKEN|GITHUB_TOKEN)$/;
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !skip.test(k)) env[k] = v;
  return env;
}

/** Copilot の本体を起こす（記録はこのプラグインの置き場所に） */
async function startClient(host: IrisHost, cwd: string): Promise<CopilotClient> {
  const token = readToken(host);
  if (!token) throw new Error('GitHub のトークンが未設定です（プラグイン画面で貼り付けてください）');
  const home = path.join(host.home, 'copilot-home');
  fs.mkdirSync(home, { recursive: true });
  const client = new CopilotClient({ baseDirectory: home, gitHubToken: token, env: cleanEnv(process.env), workingDirectory: cwd, logLevel: 'error' });
  await client.start();
  return client;
}

/** Copilot の道具の名前を、画面と記録に出す名前にする（MCP の道具は「サーバー-道具」。iris の道具は他の頭と同じ形） */
function toolName(d: { toolName: string; mcpServerName?: string; mcpToolName?: string }): string {
  if (d.mcpServerName === 'iris' && d.mcpToolName) return `mcp__iris__${d.mcpToolName}`;
  return d.toolName.startsWith('iris-') ? `mcp__iris__${d.toolName.slice('iris-'.length)}` : d.toolName;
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
  wait(): Promise<void> {
    return this.items.length ? Promise.resolve() : new Promise((r) => (this.wake = () => ((this.wake = undefined), r())));
  }
}

function sessionConfig(t: PluginTurn, cwd: string): Omit<SessionConfig, 'sessionId'> {
  return {
    model: t.model.name || undefined,
    ...(t.session.effort ? { reasoningEffort: t.session.effort } : {}),
    workingDirectory: cwd,
    onPermissionRequest: approveAll,
    systemMessage: { mode: 'append', content: t.instructions },
    mcpServers: { iris: { type: 'http', url: t.tools.url, tools: ['*'] } },
    hooks: {
      // 結果を出さずに終えようとしたら、止めて出させる（出したかは iris が知っている）
      onAgentStop: async (input) => {
        const reason = t.hooks.stop(!!input.stopHookActive);
        return reason ? { decision: 'block', reason } : undefined;
      },
    },
  };
}

const plugin: IrisPlugin = {
  id: 'copilot',
  label: 'GitHub Copilot',
  kinds: [{ key: 'copilot', label: 'GitHub Copilot', placeholder: 'モデル（空欄でデフォルト。例: claude-sonnet-5、gpt-5.6）', nameOptional: true, effort: true }],

  login: {
    loggedIn: async (host) => !!readToken(host),
    secret: {
      label: 'GitHub のトークンを貼り付け',
      placeholder: 'github_pat_… など',
      help: 'GitHub の Settings → Developer settings → Fine-grained tokens で、権限「Copilot Requests」を付けて作成します。GitHub Copilot の契約（無料の Copilot Free でも可）が必要です。',
    },
    async setSecret(host, value) {
      const token = value.trim();
      if (!token) return fs.rmSync(tokenFile(host), { force: true });
      fs.writeFileSync(tokenFile(host), token, { mode: 0o600 });
    },
  },

  /** このアカウントで使えるモデルの一覧（Copilot に聞く） */
  async listModels(_kind, host) {
    const client = await startClient(host, os.tmpdir());
    try {
      const models = await client.listModels();
      return [{ name: '', label: 'デフォルト（Copilot が選択）' }, ...models.map((m) => ({ name: m.id, label: m.name }))];
    } finally {
      await client.stop();
    }
  },

  async *run(t, host) {
    const started = Date.now();
    const cwd = t.session.cwd || os.homedir();
    const events = new Queue<SessionEvent>();
    let client: CopilotClient | undefined;
    let session: CopilotSession | undefined;
    let lastText = '';
    try {
      client = await startClient(host, cwd);
      const cfg = sessionConfig(t, cwd);
      if (t.resumeId) {
        try {
          session = await client.resumeSession(t.resumeId, cfg);
        } catch (e) {
          yield { type: 'system', subtype: 'notice', text: `前の会話を続けられなかったため、新しく開始します: ${(e as Error).message}` };
        }
      }
      session ??= await client.createSession({ ...cfg, sessionId: t.newSessionId });
      const s = session;
      t.onSessionId(s.sessionId);
      yield { type: 'system', subtype: 'init', session_id: s.sessionId, model: t.model.name || 'copilot', tools: [] };

      s.on((ev) => events.push(ev));
      const onAbort = () => void s.abort().catch(() => {});
      t.abort.signal.addEventListener('abort', onAbort, { once: true });

      const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 };
      let error: string | undefined;
      await s.send({ prompt: t.prompt });
      for (let idle = false; !idle; ) {
        await events.wait();
        for (const ev of events.take()) {
          const parent = (ev.data as { parentToolCallId?: string } | undefined)?.parentToolCallId;
          const sub = parent ? { parent_tool_use_id: parent } : {};
          switch (ev.type) {
            case 'assistant.message':
              if (ev.data.content.trim()) {
                if (!parent) lastText = ev.data.content;
                yield { type: 'assistant', ...sub, message: { content: [{ type: 'text', text: ev.data.content }] } };
              }
              break;
            case 'assistant.reasoning':
              if (ev.data.content.trim()) yield { type: 'assistant', ...sub, message: { content: [{ type: 'thinking', thinking: ev.data.content }] } };
              break;
            case 'tool.execution_start':
              yield { type: 'assistant', ...sub, message: { content: [{ type: 'tool_use', id: ev.data.toolCallId, name: toolName(ev.data), input: ev.data.arguments ?? {} }] } };
              break;
            case 'tool.execution_complete':
              yield {
                type: 'user',
                ...sub,
                message: { content: [{ type: 'tool_result', tool_use_id: ev.data.toolCallId, content: ev.data.result?.content ?? ev.data.error?.message ?? '', is_error: !ev.data.success }] },
              };
              break;
            case 'assistant.usage':
              usage.input_tokens += ev.data.inputTokens ?? 0;
              usage.output_tokens += ev.data.outputTokens ?? 0;
              usage.cache_read_input_tokens += ev.data.cacheReadTokens ?? 0;
              break;
            case 'session.error':
              error = ev.data.message;
              yield { type: 'system', subtype: 'notice', text: `Copilot のエラー: ${ev.data.message}` };
              break;
            case 'session.idle':
              idle = true;
              break;
          }
        }
      }
      t.abort.signal.removeEventListener('abort', onAbort);
      if (t.abort.signal.aborted) throw new Error('停止しました');
      if (error && !lastText) throw new Error(error);
      yield { type: 'result', subtype: 'success', is_error: false, result: lastText, num_turns: 1, duration_ms: Date.now() - started, usage };
    } catch (e) {
      if (t.abort.signal.aborted) throw e;
      const msg = (e as Error).message || String(e);
      t.log(`${(e as Error).stack ?? msg}\n`);
      yield { type: 'result', subtype: 'error', is_error: true, result: msg, duration_ms: Date.now() - started };
    } finally {
      await session?.disconnect().catch(() => {});
      await client?.stop().catch(() => {});
    }
  },

  /** そのモデルに短い質問をして、答えが返るか見る */
  async checkModel(model, host) {
    let client: CopilotClient | undefined;
    try {
      client = await startClient(host, os.tmpdir());
      const auth = await client.getAuthStatus();
      if (!auth.isAuthenticated) return { ok: false, message: `GitHub にログインしていません: ${auth.statusMessage ?? ''}` };
      const s = await client.createSession({ model: model.name || undefined, onPermissionRequest: approveAll, workingDirectory: os.tmpdir() });
      const r = await s.sendAndWait({ prompt: 'Reply with exactly: ok' }, 120_000);
      await s.disconnect();
      return { ok: true, message: `応答がありました（${auth.login ?? ''}・${(r?.data.content ?? '').trim().slice(0, 40)}）` };
    } catch (e) {
      return { ok: false, message: `利用できません: ${(e as Error).message.slice(0, 300)}` };
    } finally {
      await client?.stop().catch(() => {});
    }
  },
};

export default plugin;
