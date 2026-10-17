// iris のプラグイン：OpenCode（OpenCode SDK。中で `opencode serve` を動かし、HTTP で話す）。
//   - モデルは「プロバイダー/モデル」（例: anthropic/claude-sonnet-5・openrouter/…・ollama/qwen3-coder:480b-cloud）。
//     OpenCode が知っているプロバイダーなら何でも使える。キーが要るものは、プラグインの画面で「プロバイダー=キー」を貼る。
//     Ollama は、このプラグインの設定で場所を決めると「ollama/モデル名」で使える
//   - iris の道具は、OpenCode の設定の MCP（HTTP の URL）で渡す
//   - この仕組みの約束は、頼むたびに system で渡す
//   - 道具はすべて確認なしで使わせる（作ったセッションは制限なし）
//   - Stop hook に当たるものは無いので、結果を出さずに終えたら、iris がもう一度頼む
//   - OpenCode の設定・記録・入れたプロバイダーは、このプラグインの置き場所に持つ（利用者の OpenCode の設定は読ませない）
//   - 出来事は Claude Code の stream-json の形に直して返す（iris の画面と記録はその形を読む）
// 作ったセッションだけを受け持つ（メインは Claude）。機器の上ではまだ動かせない。

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createOpencodeClient, type Config, type Part } from '@opencode-ai/sdk/v2';
import type { IrisHost, IrisPlugin, ModelChoice } from '../../shared/plugin.ts';

const DEFAULT_OLLAMA = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';

/** 同梱の opencode の場所（入れたときに、その機械に合うものが bin に置かれる） */
function opencodeBin(): string {
  const require = createRequire(import.meta.url);
  const dir = path.dirname(require.resolve('opencode-ai/package.json'));
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const bin = path.join(dir, typeof pkg.bin === 'string' ? pkg.bin : pkg.bin.opencode);
  if (fs.existsSync(bin) && fs.statSync(bin).size > 1024 * 1024) return bin;
  // 入れたときの後始末（postinstall）が走っていなければ、その機械向けのパッケージから直接使う
  const exe = process.platform === 'win32' ? 'opencode.exe' : 'opencode';
  for (const name of [`opencode-${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`, `opencode-${process.platform}-${process.arch}-baseline`]) {
    try {
      const p = path.join(path.dirname(require.resolve(`${name}/package.json`)), 'bin', exe);
      if (fs.existsSync(p)) return p;
    } catch {
      // 無ければ次
    }
  }
  throw new Error('opencode が入っていない（npm install をやり直す）');
}

const ollamaBase = (host: IrisHost) => {
  const h = host.settings().ollamaHost || DEFAULT_OLLAMA;
  return (/^https?:\/\//.test(h) ? h : `http://${h}`).replace(/\/+$/, '');
};

/** Ollama に入っているモデルの名前（つながらなければ空） */
async function ollamaModels(host: IrisHost): Promise<string[]> {
  try {
    const res = await fetch(`${ollamaBase(host)}/api/tags`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return [];
    const j = (await res.json()) as { models?: { name: string }[] };
    return (j.models ?? []).map((m) => m.name);
  } catch {
    return [];
  }
}

/** OpenCode に渡す設定。Ollama は OpenAI 互換の口で使う（OpenCode の決まった書き方） */
async function configFor(host: IrisHost, extra: { mcpUrl?: string; model?: string }): Promise<Config> {
  const names = new Set(await ollamaModels(host));
  if (extra.model?.startsWith('ollama/')) names.add(extra.model.slice('ollama/'.length));
  return {
    autoupdate: false,
    share: 'disabled',
    // 作ったセッションは制限なし（確認なしで何でも使う）
    permission: 'allow',
    provider: {
      ollama: {
        npm: '@ai-sdk/openai-compatible',
        name: 'Ollama',
        options: { baseURL: `${ollamaBase(host)}/v1` },
        models: Object.fromEntries([...names].map((n) => [n, { name: n }])),
      },
    },
    ...(extra.mcpUrl ? { mcp: { iris: { type: 'remote', url: extra.mcpUrl, enabled: true } } } : {}),
  };
}

/** 空いている場所（ポート） */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

/** iris が預かる環境変数だけを渡す（iris 自体が Claude Code の中から起こされたときに漏れてくるものは外す） */
function cleanEnv(base: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && k !== 'CLAUDECODE' && !k.startsWith('CLAUDE_CODE_') && !k.startsWith('OPENCODE_')) env[k] = v;
  return env;
}

/** `opencode serve` を起こして、待ち受けたら URL を返す。設定・記録は、このプラグインの置き場所に持たせる */
async function startServer(host: IrisHost, config: Config, cwd: string, log: (s: string) => void): Promise<{ url: string; child: ChildProcess }> {
  const port = await freePort();
  const xdg = (k: string) => path.join(host.home, 'xdg', k);
  for (const k of ['config', 'data', 'cache', 'state']) fs.mkdirSync(xdg(k), { recursive: true });
  const child = spawn(opencodeBin(), ['serve', '--hostname=127.0.0.1', `--port=${port}`], {
    cwd,
    env: {
      ...cleanEnv(process.env),
      XDG_CONFIG_HOME: xdg('config'),
      XDG_DATA_HOME: xdg('data'),
      XDG_CACHE_HOME: xdg('cache'),
      XDG_STATE_HOME: xdg('state'),
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`opencode が待ち受けなかった: ${out.slice(-500)}`)), 60_000);
    child.stdout!.on('data', (b: Buffer) => {
      out += b.toString();
      const m = out.match(/listening on (https?:\/\/\S+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    child.stderr!.on('data', (b: Buffer) => {
      out += b.toString();
      log(b.toString());
    });
    child.once('error', (e) => reject(new Error(`opencode を起こせなかった: ${e.message}`)));
    child.once('exit', (code) => reject(new Error(`opencode が終わった（終了コード ${code}）: ${out.slice(-500)}`)));
  });
  return { url, child };
}

/** 「プロバイダー/モデル」を分ける */
function splitModel(name: string): { providerID: string; modelID: string } {
  const i = name.indexOf('/');
  if (i <= 0 || i === name.length - 1) throw new Error(`モデルは「プロバイダー/モデル」の形で書く（例: ollama/qwen3-coder:480b-cloud）: ${name || '（空）'}`);
  return { providerID: name.slice(0, i), modelID: name.slice(i + 1) };
}

/** OpenCode の道具の名前を、画面と記録に出す名前にする（iris の道具は他の頭と同じ形） */
const toolName = (tool: string) => (tool.startsWith('iris_') ? `mcp__iris__${tool.slice('iris_'.length)}` : tool);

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
  poke() {
    this.wake?.();
  }
}

const plugin: IrisPlugin = {
  id: 'opencode',
  label: 'OpenCode',
  kinds: [
    {
      key: 'opencode',
      label: 'OpenCode',
      placeholder: 'プロバイダー/モデル（例: opencode/big-pickle・anthropic/claude-sonnet-5・ollama/qwen3-coder:480b-cloud）',
      nameOptional: false,
      effort: false,
    },
  ],
  login: {
    // OpenCode の無料のモデルと Ollama はキー無しで動く
    optional: true,
    loggedIn: async () => true,
    secret: {
      label: 'プロバイダーのキーを登録する',
      placeholder: 'プロバイダー=キー（例: openrouter=sk-or-…）',
      help: 'OpenCode が知っているプロバイダーの API キー。登録したプロバイダーのモデルが、モデルの一覧に出るようになる。中身は OpenCode の置き場所に入り、画面には戻らない。',
    },
    async setSecret(host, value) {
      const m = value.match(/^\s*([\w.-]+)\s*=\s*(\S.*?)\s*$/);
      if (!m) throw new Error('「プロバイダー=キー」の形で貼る（例: openrouter=sk-or-…）');
      const cwd = os.tmpdir();
      const { url, child } = await startServer(host, await configFor(host, {}), cwd, () => {});
      try {
        const r = await createOpencodeClient({ baseUrl: url, directory: cwd }).auth.set({ providerID: m[1], auth: { type: 'api', key: m[2] } });
        if (r.error) throw new Error(`登録できなかった: ${JSON.stringify(r.error).slice(0, 300)}`);
      } finally {
        child.kill();
      }
    },
  },
  settings: [
    {
      key: 'ollamaHost',
      label: 'Ollama の場所',
      placeholder: DEFAULT_OLLAMA,
      default: DEFAULT_OLLAMA,
      help: 'Ollama のモデルを「ollama/モデル名」で使う（Ollama は OpenCode が使えるプロバイダーの1つ）。クラウドのモデル（〜:cloud）は、Ollama が動いているマシンで一度 ollama signin が要る。',
    },
  ],

  /** OpenCode が今使えるモデルの一覧（キー無しで使えるもの・キーを登録したプロバイダーのもの・Ollama に入っているもの） */
  async listModels(_kind, host) {
    const cwd = os.tmpdir();
    const { url, child } = await startServer(host, await configFor(host, {}), cwd, () => {});
    try {
      const client = createOpencodeClient({ baseUrl: url, directory: cwd });
      const r = await client.config.providers();
      if (r.error) throw new Error(`一覧を取れなかった: ${JSON.stringify(r.error).slice(0, 300)}`);
      const out: ModelChoice[] = [];
      for (const p of r.data?.providers ?? []) {
        for (const [id, m] of Object.entries(p.models ?? {})) out.push({ name: `${p.id}/${id}`, label: `${p.name ?? p.id}: ${(m as any).name ?? id}` });
      }
      return out;
    } finally {
      child.kill();
    }
  },

  async *run(t, host) {
    const started = Date.now();
    const cwd = t.session.cwd || os.homedir();
    const events = new Queue<any>();
    let lastText = '';
    let child: ChildProcess | undefined;
    let stream: AsyncGenerator<any> | undefined;
    try {
      const { providerID, modelID } = splitModel(t.model.name);
      const server = await startServer(host, await configFor(host, { mcpUrl: t.tools.url, model: t.model.name }), cwd, t.log);
      child = server.child;
      const client = createOpencodeClient({ baseUrl: server.url, directory: cwd });

      // 続きから。無くなっていれば新しく始める
      let sessionID = '';
      if (t.resumeId) {
        const got = await client.session.get({ sessionID: t.resumeId });
        if (got.data?.id) sessionID = got.data.id;
        else yield { type: 'system', subtype: 'notice', text: '前の会話が見つからなかったので、新しく始める' };
      }
      if (!sessionID) {
        const made = await client.session.create({});
        if (!made.data) throw new Error(`会話を始められなかった: ${JSON.stringify(made.error).slice(0, 300)}`);
        sessionID = made.data.id;
      }
      t.onSessionId(sessionID);
      yield { type: 'system', subtype: 'init', session_id: sessionID, model: t.model.name, tools: [] };
      const onAbort = () => void client.session.abort({ sessionID }).catch(() => {});
      t.abort.signal.addEventListener('abort', onAbort, { once: true });

      // 出来事を受け取り、Claude Code の形に直して列に入れる
      const roles = new Map<string, string>();
      const shown = new Set<string>();
      const toolsShown = new Set<string>();
      const toolsDone = new Set<string>();
      const onPart = (part: Part) => {
        if (part.sessionID !== sessionID || roles.get(part.messageID) === 'user') return;
        if ((part.type === 'text' || part.type === 'reasoning') && part.time?.end && !shown.has(part.id)) {
          shown.add(part.id);
          if (!part.text.trim() || (part.type === 'text' && part.synthetic)) return;
          if (part.type === 'text') lastText = part.text;
          events.push({ type: 'assistant', message: { content: [part.type === 'text' ? { type: 'text', text: part.text } : { type: 'thinking', thinking: part.text }] } });
        } else if (part.type === 'tool') {
          const st = part.state;
          const finished = st.status === 'completed' || st.status === 'error';
          if (!toolsShown.has(part.callID) && (finished || st.status === 'running')) {
            toolsShown.add(part.callID);
            events.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: part.callID, name: toolName(part.tool), input: (st as any).input ?? {} }] } });
          }
          if (finished && !toolsDone.has(part.callID)) {
            toolsDone.add(part.callID);
            const content = st.status === 'completed' ? st.output : st.error;
            events.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: part.callID, content, is_error: st.status === 'error' }] } });
          }
        }
      };
      const sub = await client.event.subscribe();
      stream = sub.stream as AsyncGenerator<any>;
      void (async () => {
        try {
          for await (const e of stream!) {
            if (e.type === 'message.updated') roles.set(e.properties.info.id, e.properties.info.role);
            else if (e.type === 'message.part.updated') onPart(e.properties.part);
            else if (e.type === 'session.error' && e.properties.sessionID === sessionID && e.properties.error) {
              events.push({ type: 'system', subtype: 'notice', text: `OpenCode のエラー: ${JSON.stringify(e.properties.error).slice(0, 500)}` });
            }
          }
        } catch {
          // 終わるときに切れる
        }
      })();

      let usage: any;
      const runOnce = async function* (text: string): AsyncGenerator<any> {
        let end: any;
        let fail: unknown;
        client.session
          .prompt({ sessionID, model: { providerID, modelID }, system: t.instructions, parts: [{ type: 'text', text }] })
          .then(
            (r) => ((end = r), events.poke()),
            (e) => ((fail = e), events.poke()),
          );
        for (;;) {
          await events.wait();
          for (const ev of events.take()) yield ev;
          if (fail) throw fail;
          if (end) break;
        }
        if (end.error) throw new Error(`頼めなかった: ${JSON.stringify(end.error).slice(0, 500)}`);
        const info = end.data?.info;
        // 出来事で届かなかった最後の文があれば足す
        for (const p of (end.data?.parts ?? []) as Part[]) onPart({ ...p, time: (p as any).time ?? { start: 0, end: 1 } } as Part);
        for (const ev of events.take()) yield ev;
        if (info?.error && !(t.abort.signal.aborted && info.error.name === 'MessageAbortedError')) {
          throw new Error(`${info.error.name}: ${JSON.stringify(info.error.data ?? {}).slice(0, 500)}`);
        }
        if (info?.tokens) usage = { input_tokens: info.tokens.input, output_tokens: info.tokens.output, cache_read_input_tokens: info.tokens.cache?.read ?? 0 };
      };

      yield* runOnce(t.prompt);
      // Stop hook に当たるものは無いので、結果を出さずに終えたら一度だけ頼み直す
      const again = t.hooks.stop(false);
      if (again && !t.abort.signal.aborted) yield* runOnce(again);
      t.abort.signal.removeEventListener('abort', onAbort);
      if (t.abort.signal.aborted) throw new Error('止めた');
      yield { type: 'result', subtype: 'success', is_error: false, result: lastText, num_turns: 1, duration_ms: Date.now() - started, usage };
    } catch (e) {
      if (t.abort.signal.aborted) throw e;
      const msg = (e as Error).message || String(e);
      t.log(`${(e as Error).stack ?? msg}\n`);
      yield { type: 'result', subtype: 'error', is_error: true, result: msg, duration_ms: Date.now() - started };
    } finally {
      void stream?.return?.(undefined);
      child?.kill();
    }
  },

  /** そのモデルに短い質問をして、答えが返るか見る */
  async checkModel(model, host) {
    const cwd = os.tmpdir();
    let child: ChildProcess | undefined;
    try {
      const { providerID, modelID } = splitModel(model.name);
      const server = await startServer(host, await configFor(host, { model: model.name }), cwd, () => {});
      child = server.child;
      const client = createOpencodeClient({ baseUrl: server.url, directory: cwd });
      const s = await client.session.create({});
      if (!s.data) throw new Error(JSON.stringify(s.error).slice(0, 300));
      const r = await Promise.race([
        client.session.prompt({ sessionID: s.data.id, model: { providerID, modelID }, tools: {}, parts: [{ type: 'text', text: 'Reply with exactly: ok' }] }),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('時間内に答えなかった')), 120_000)),
      ]);
      const info: any = r.data?.info;
      if (r.error || info?.error) return { ok: false, message: `使えない: ${JSON.stringify(r.error ?? info.error).slice(0, 300)}` };
      const said = (r.data?.parts ?? []).map((p: any) => (p.type === 'text' ? p.text : '')).join('').trim();
      return { ok: true, message: `答えが返ってきた（${said.slice(0, 40) || '空'}）` };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    } finally {
      child?.kill();
    }
  },
};

export default plugin;
