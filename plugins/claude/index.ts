// iris のプラグイン：Claude（Claude Code）。
// Claude のモデルを動かす。メインはいつもこのプラグインが受け持つ。
//   メイン … 標準の道具は Web とファイル（専用フォルダの中だけ。iris の hook が見る）。利用者の設定は読ませない
//   作ったセッション … 制限なし。Stop hook で結果を必ず1件出させる
// 1ターンごとに `claude -p` を1つ起こし、頼みを標準入力に stream-json で書く。出来事（stream-json）を1行ずつ読んでそのまま返す。
// ターンの途中に届いたメッセージも標準入力に書き足す（Claude Code は作業を止めずに、道具の結果のあとで読む）。
// 区切り（result）が来て、書いたものが全部読まれていれば標準入力を閉じ、Claude Code が終わったらターンを終える。iris が止めるのは、人が止めたときだけ
// （Claude Code に SIGTERM を送り、しばらくしても終わらなければ SIGKILL）。
//   - iris の道具は MCP の設定（HTTP の URL）で渡す
//   - hook（メインの PreToolUse・作ったセッションの Stop）は HTTP の hook で、iris の hook の入り口に聞かせる。
//     圧縮の指示（PreCompact）は、指示を書いたファイルをそのまま出すコマンドの hook
// Ollama のモデル（種類 ollama）は、そのターンだけ、Claude Code を Ollama の Anthropic 互換の口へ向けて起こす
//   （ANTHROPIC_BASE_URL と ANTHROPIC_AUTH_TOKEN=ollama）
// アカウントは複数持てる（Orca と同じ形。accounts.ts）。使うアカウントのフォルダに CLAUDE_CONFIG_DIR を向けて起こす。
//   ログインは画面から `claude auth login`（login.ts）か、`claude setup-token` で作ったトークンを貼る

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { HeadEvent, IrisHost, IrisPlugin, PluginTurn } from '../../shared/plugin.ts';
import { accountEnv, addTokenAccount, configDir, migrateLegacyToken, prepareProfile, readToken, refreshAccountUsage, store } from './accounts.ts';
import { ClaudeLogin, bundledClaude } from './login.ts';

/** メインに渡す標準の道具（ファイルの道具は、iris の hook で専用フォルダの中だけに絞られる） */
const MAIN_TOOLS = ['WebSearch', 'WebFetch', 'Read', 'Write', 'Edit', 'Grep', 'Glob'];

/** 画面の無い実行では使えない（またはこの仕組みの道具と役割が重なる）標準の道具 */
const DISALLOWED_TOOLS = ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'PushNotification', 'RemoteTrigger'];

/** 人が止めて（SIGTERM）から、まだ終わらなければ強く止める（SIGKILL）までの長さ */
const KILL_AFTER_MS = 5_000;
/** エラーの結果に添える stderr の長さ */
const STDERR_TAIL = 4096;

const DEFAULT_OLLAMA = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';

/** Ollama の場所（Ollama プラグインの設定。入れていなければ既定） */
const ollamaBase = (host: IrisHost) => {
  const h = host.peer('ollama')?.settings.ollamaHost || DEFAULT_OLLAMA;
  return (/^https?:\/\//.test(h) ? h : `http://${h}`).replace(/\/+$/, '');
};

/** Ollama に入っているモデルの名前（Ollama プラグインを入れてログインしてあるときだけ。つながらなければ空） */
async function ollamaModels(host: IrisHost): Promise<string[]> {
  try {
    if (!(await host.peer('ollama')?.loggedIn())) return [];
    const res = await fetch(`${ollamaBase(host)}/api/tags`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return [];
    return (((await res.json()) as { models?: { name: string }[] }).models ?? []).map((m) => m.name);
  } catch {
    return [];
  }
}

/** 使うアカウントで Claude Code を起こすときの環境変数 */
const activeEnv = (host: IrisHost) => accountEnv(host, handEnv(process.env), store(host).active());

/** Ollama のモデルで起こすときの環境変数（Ollama の口へ直接向ける。Anthropic のログインは渡さない） */
const ollamaEnv = (host: IrisHost) => ({
  ...accountEnv(host, handEnv(process.env), undefined),
  ANTHROPIC_BASE_URL: ollamaBase(host),
  ANTHROPIC_AUTH_TOKEN: 'ollama',
  ANTHROPIC_API_KEY: '',
});

/** 利用者が自分で設定しうる CLAUDE_* は残す */
const KEEP_ENV = new Set([
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
  'CLAUDE_CODE_GIT_BASH_PATH',
]);

/** iris 自体が Claude Code の中から起動されたときに漏れてくる環境変数を取り除く */
function handEnv(base: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    // NODE_OPTIONS と DEBUG は Claude Code の動きを変えてしまうので渡さない
    const inherited = k === 'CLAUDECODE' || k === 'AI_AGENT' || k === 'NODE_OPTIONS' || k === 'DEBUG' || (k.startsWith('CLAUDE_') && !KEEP_ENV.has(k));
    if (!inherited && v !== undefined) env[k] = v;
  }
  return env;
}

/** 同梱の Claude Code（無ければ投げる） */
function claudeBin(host: IrisHost): string {
  const claude = bundledClaude(host.appDir);
  if (!claude) throw new Error('同梱の Claude Code が見つかりません（npm ci で依存を入れ直してください）');
  return claude;
}

/** この機械の上で Claude Code を起こす */
const spawnLocal = (claude: string, args: string[], env: Record<string, string>, cwd?: string) =>
  spawn(claude, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

/**
 * 圧縮の指示を書いたファイル（中身ごとに1つ。同じ中身なら使い回す）。
 * 圧縮の前の hook（コマンド）が、これをそのまま出す（Claude Code は、その出力を圧縮の指示に足す）
 */
function compactFile(host: IrisHost, text: string): string {
  const file = path.join(host.home, 'compact', `${crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)}.md`);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  }
  return file;
}

/** ファイルの中身をそのまま出すコマンド（hook 用。node は iris を動かしているもの） */
const catCommand = (file: string) => `'${process.execPath}' -e "process.stdout.write(require('fs').readFileSync(process.argv[1], 'utf8'))" '${file}'`;

/**
 * 1ターン分の Claude Code の引数（-p で動き、標準入力を閉じたら終わる。頼みは標準入力に stream-json で書く）
 */
function turnArgs(t: PluginTurn, host: IrisHost): string[] {
  const { session, model } = t;
  const ollama = model.kind === 'ollama';
  const main = session.role === 'main';
  const hooks = main
    ? {
        // 専用フォルダの外を指すファイルの道具などは、iris が断る
        PreToolUse: [{ hooks: [{ type: 'http', url: t.hooks.url('toolUse'), timeout: 30 }] }],
        // 圧縮（自動・手動）のとき、要約に残すこと・忘れることを伝える
        ...(t.compactInstructions ? { PreCompact: [{ hooks: [{ type: 'command', command: catCommand(compactFile(host, t.compactInstructions)), timeout: 30 }] }] } : {}),
      }
    : {
        // 1ターンに必ず1件、結果を出させる（出したかは iris が知っている）
        Stop: [{ hooks: [{ type: 'http', url: t.hooks.url('stop'), timeout: 30 }] }],
      };
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    // 書いている途中の文字も出させる（画面に流すだけで、記録には残さない）
    '--include-partial-messages',
    // 書いたメッセージを読んだ時点で出させる（まだ読まれていないものがあるうちは、標準入力を閉じない）
    '--replay-user-messages',
    // サブエージェントの中の返答も出来事として出させる（画面に出す）
    '--forward-subagent-text',
    ...(model.name ? ['--model', model.name] : []),
    ...(session.effort && !ollama ? ['--effort', session.effort] : []),
    // 新しく始めるときは、渡した ID がそのまま会話の ID になる
    ...(t.resumeId ? ['--resume', t.resumeId] : ['--session-id', t.newSessionId]),
    '--permission-mode', 'bypassPermissions',
    '--allow-dangerously-skip-permissions',
    // Claude Code 自身の自動メモリ（Markdown のメモ）とその整理は使わない。hook は利用者の設定のものに足される
    '--settings', JSON.stringify({ autoMemoryEnabled: false, autoDreamEnabled: false, hooks }),
    '--mcp-config', JSON.stringify({ mcpServers: { iris: { type: 'http', url: t.tools.url } } }),
    '--append-system-prompt', t.instructions,
  ];
  // 利用者の設定（CLAUDE.md・プラグイン・hook・MCP）は、メインには何も読ませない
  if (main) args.push('--tools', MAIN_TOOLS.join(','), '--allowedTools', MAIN_TOOLS.join(','), '--strict-mcp-config', '--setting-sources', '');
  else args.push('--disallowedTools', DISALLOWED_TOOLS.join(','), '--setting-sources', 'user,project,local');
  return args;
}

/** 動いているターンごとの、メッセージを差し込む口 */
const inboxes = new WeakMap<PluginTurn, (text: string) => boolean>();

/**
 * 起こした Claude Code に頼みを渡し、出来事を1つずつ返す。最後はいつも区切り（result）で終わる。
 * Claude Code が終わり、出力が閉じるまで読む。止めた（abort）ときは、Claude Code に止めるよう伝え、投げる
 */
async function* stream(proc: ChildProcessWithoutNullStreams, t: PluginTurn, stderrTail: () => string): AsyncGenerator<HeadEvent> {
  const abort = t.abort.signal;
  const lines: string[] = [];
  /** JSON でなかった行（Claude Code が出したエラーなど。エラーの結果に添える） */
  let noise = '';
  let closed = false;
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let failure: Error | undefined;
  let wake = () => {};

  const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  rl.on('line', (l) => {
    lines.push(l);
    wake();
  });
  rl.on('close', () => {
    closed = true;
    wake();
  });
  proc.on('exit', (code, signal) => {
    exit = { code, signal };
    wake();
  });
  proc.on('error', (e) => {
    failure = e;
    wake();
  });

  let stopping = false;
  const terminate = () => {
    if (stopping) return;
    stopping = true;
    proc.kill('SIGTERM');
    setTimeout(() => {
      if (!exit) proc.kill('SIGKILL');
    }, KILL_AFTER_MS).unref();
  };
  const onAbort = () => terminate();
  abort.addEventListener('abort', onAbort, { once: true });
  if (abort.aborted) terminate();

  // 書き終える前に Claude Code が終わっても落ちないように（終わりは exit で分かる）
  proc.stdin.on('error', () => {});
  /** 書いたがまだ読まれていない（replay が返っていない）メッセージ */
  const unread: string[] = [];
  const write = (text: string, first = false) => {
    // 「/」で始まる文は Claude Code がコマンドとして受けて replay を返さないので、最初の頼みなら読まれた数に入れず、途中には差し込まない
    const command = text.trimStart().startsWith('/');
    if ((command && !first) || stopping || exit || !proc.stdin.writable) return false;
    if (!command) unread.push(text);
    proc.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`);
    return true;
  };
  write(t.prompt, true);
  inboxes.set(t, write);

  /** 区切り（result）が来たか・いまの区切りが開いているか（init から result まで。差し込んだものを読むと、同じプロセスで次の区切りが始まる） */
  let settled = false;
  let open = false;
  let sessionId: unknown;
  try {
    while (true) {
      const line = lines.shift();
      if (line === undefined) {
        // 出力が閉じて、Claude Code も終わった（終わり方をエラーに書けるよう、両方を待つ）
        if (closed && (exit || failure)) break;
        await new Promise<void>((r) => (wake = r));
        continue;
      }
      // 止めたあとに出るもの（止まった作業の知らせなど）は、このターンには入れない
      if (stopping) continue;
      let ev: HeadEvent | undefined;
      try {
        ev = JSON.parse(line);
      } catch {
        // JSON でない行
      }
      if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') {
        if (line.trim()) noise = `${noise}${line}\n`.slice(-STDERR_TAIL);
        continue;
      }
      if (ev.session_id) sessionId = ev.session_id;
      if (ev.type === 'system' && ev.subtype === 'init') {
        // 区切りの始まり
        open = true;
      } else if (ev.type === 'user' && ev.isReplay) {
        const i = unread.indexOf((ev.message as { content?: string } | undefined)?.content as string);
        if (i >= 0) unread.splice(i, 1);
      } else if (ev.type === 'result') {
        // エラーの区切りに文が無い（起きる前の失敗など）ときは、理由（errors）と stderr を文にする（画面と記録に理由が残るように）
        if (ev.is_error && ev.result === undefined) {
          const errors = Array.isArray(ev.errors) ? ev.errors.map(String).join('\n') : '';
          ev = { ...ev, result: errors || stderrTail().trim() || String(ev.subtype ?? 'エラー') };
        }
        open = false;
        settled = true;
        // 書いたものが全部読まれていれば、標準入力を閉じる（残りの作業を終えたら Claude Code は自分で終わる）。
        // エラーの区切りでは、読まれていなくても閉じる（読まれないまま待ち続けないように。残りは本体が待ち行列に戻す）
        if (!unread.length || ev.is_error) proc.stdin.end();
      }
      yield ev;
    }
  } finally {
    inboxes.delete(t);
    abort.removeEventListener('abort', onAbort);
    rl.close();
    proc.stdout.destroy();
    // 途中で抜けた（iris が読むのをやめた）ときも、残さず止める
    if (!exit) terminate();
  }
  if (settled && !open) return;
  if (abort.aborted) throw new Error('停止しました');
  // 区切りを出さずに終わった。分かることを全部添えて、エラーの区切りにする
  const how = failure
    ? `起動できませんでした: ${failure.message}`
    : exit?.signal
      ? `シグナル ${exit.signal} で終了しました`
      : `終了コード ${exit?.code ?? '?'} で終了しました`;
  const detail = [`Claude Code が結果を返さずに${how}`, stderrTail().trim() && `stderr:\n${stderrTail().trim()}`, noise.trim() && `出力:\n${noise.trim()}`]
    .filter(Boolean)
    .join('\n\n');
  yield { type: 'result', subtype: 'error_during_execution', is_error: true, result: detail, ...(sessionId ? { session_id: sessionId } : {}) };
}

/** stderr を記録に書き足しつつ、最後の部分を覚えておく */
function stderrSink(log: (text: string) => void): { write: (text: string) => void; tail: () => string } {
  let tail = '';
  return {
    write: (text) => {
      log(text);
      tail = (tail + text).slice(-STDERR_TAIL);
    },
    tail: () => tail,
  };
}

let login: ClaudeLogin | undefined;
/** ログインの途中のアカウント（新しく足すものなら、止めたときにフォルダを片づける） */
let pending: { id: string; isNew: boolean; host: IrisHost } | undefined;

const plugin: IrisPlugin = {
  id: 'claude',
  label: 'Claude',
  kinds: [
    { key: 'claude', label: 'Claude', placeholder: 'モデル（空欄でデフォルト。例: opus）', nameOptional: true, effort: true },
    // Claude Code を Ollama の口へ向けて動かす（Ollama プラグインで場所とログインを決める）
    { key: 'ollama', label: 'Ollama', placeholder: 'モデル名（例: kimi-k3:cloud。クラウドのモデルは pull 不要）', nameOptional: false, effort: false },
  ],
  // iris の外（別の端末の Claude Code など）で使った分も画面に反映されるよう、Ollama と同じく定期的に取り直す
  usagePollMs: 5 * 60_000,

  /** Claude Code に、このアカウントで使えるモデルを聞く（モデルには何も頼まない） */
  async listModels(kind, host) {
    // 設定画面の「Ollama」の候補は、Ollama に入っているモデルそのまま
    if (kind === 'ollama') return (await ollamaModels(host)).map((n) => ({ name: n, label: n }));
    const models = await supportedModels(claudeBin(host), activeEnv(host));
    // 「default」は、モデルの欄を空にしたとき（Claude Code の既定）
    return models.map((m) => ({ name: m.value === 'default' ? '' : m.value, label: m.displayName, description: m.description }));
  },

  setup(host) {
    migrateLegacyToken(host);
  },

  login: {
    // 使うアカウントがあり、そのログインがあるか
    loggedIn: async (host) => {
      const acc = store(host).active();
      if (!acc) return false;
      return acc.kind === 'token' ? !!readToken(host, acc.id) : fs.existsSync(path.join(configDir(host, acc.id), '.credentials.json'));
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
      const dir = configDir(host, target.id);
      prepareProfile(dir);
      const claude = bundledClaude(host.appDir);
      if (!claude) throw new Error('同梱の Claude Code が見つかりません');
      login = new ClaudeLogin(
        claude,
        { ...accountEnv(host, handEnv(process.env), undefined), CLAUDE_CONFIG_DIR: dir },
        (st) => {
          const meta = { label: st.email ?? 'Claude', kind: 'oauth', detail: st.subscriptionType ?? undefined };
          if (target.isNew) s.add({ id: target.id, ...meta });
          else s.update(target.id, meta);
          s.activate(target.id);
          pending = undefined;
          void refreshAccountUsage(host, target.id).then(() => host.changed());
        },
        () => {
          if (target.isNew) s.discard(target.id);
          pending = undefined;
        },
        () => host.changed(),
      );
      return login.start();
    },
    submit: (code) => {
      if (!login) throw new Error('ログインが開始されていません（もう一度開始してください）');
      return login.submit(code);
    },
    cancel: () => {
      login?.stop();
      if (login) login.state = { status: 'idle' };
      // 足している途中のアカウントは、フォルダごと片づける
      if (pending?.isNew) store(pending.host).discard(pending.id);
      pending = undefined;
    },
    // `claude setup-token` で作ったトークンを貼ると、トークンのアカウントが1つ増える
    secret: {
      label: 'トークンでアカウントを追加',
      placeholder: 'sk-ant-oat…',
      help: 'ほかの端末で claude setup-token を実行して作成したトークンです。',
    },
    setSecret: async (host, value) => {
      const token = value.trim();
      if (!token) throw new Error('トークンを入力してください');
      addTokenAccount(host, token);
      host.changed();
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
        kindLabel: a.kind === 'token' ? 'トークン' : 'ログイン',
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
      host.changed();
    },
    async rename(host, id, label) {
      store(host).update(id, { label: label.trim() || 'Claude' });
      host.changed();
    },
    async refreshUsage(host, id) {
      await refreshAccountUsage(host, id);
      host.changed();
    },
  },

  async *run(t, host) {
    const { session } = t;
    const env = t.model.kind === 'ollama' ? ollamaEnv(host) : activeEnv(host);
    const err = stderrSink((d) => t.log(d));
    // 新しく始めたときは、渡した ID がそのまま会話の ID になる
    if (!t.resumeId) t.onSessionId(t.newSessionId);
    if (session.role === 'main') fs.mkdirSync(session.cwd, { recursive: true });
    const child = spawnLocal(claudeBin(host), turnArgs(t, host), env, session.cwd);
    child.stderr.on('data', (b: Buffer) => err.write(b.toString()));
    yield* stream(child, t, err.tail);
  },

  inject: (t, text) => inboxes.get(t)?.(text) ?? false,

  async checkModel(model, host) {
    const claude = bundledClaude(host.appDir);
    if (!claude) return { ok: false, message: '同梱の Claude Code が見つかりません' };
    return checkClaude(claude, model.name, model.kind === 'ollama' ? ollamaEnv(host) : activeEnv(host));
  },

  /** 使うアカウントの使用量 */
  async checkUsage(host) {
    const acc = store(host).active();
    return acc ? refreshAccountUsage(host, acc.id) : null;
  },

};

export default plugin;

/**
 * Claude Code に、このアカウントで使えるモデルを聞く（モデルには何も頼まない）。
 * 頼みを送らずに、始めの挨拶（initialize）だけを送ると、答えに使えるモデルの一覧が入っている
 */
function supportedModels(claude: string, env: Record<string, string>): Promise<{ value: string; displayName: string; description?: string }[]> {
  return new Promise((resolve, reject) => {
    const child = spawnLocal(claude, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--tools', '', '--setting-sources', ''], env);
    let stderr = '';
    let settled = false;
    const finish = (e: Error | undefined, models?: { value: string; displayName: string; description?: string }[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGTERM');
      if (e) reject(e);
      else resolve(models ?? []);
    };
    const timer = setTimeout(() => finish(new Error('時間内に応答がありませんでした')), 60_000);
    child.stderr.on('data', (b: Buffer) => (stderr = (stderr + b.toString()).slice(-1000)));
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (l) => {
      try {
        const ev = JSON.parse(l);
        if (ev.type !== 'control_response' || ev.response?.request_id !== 'models') return;
        if (ev.response.subtype === 'error') finish(new Error(String(ev.response.error ?? 'エラー')));
        else finish(undefined, ev.response.response?.models);
      } catch {
        // JSON でない行は読み飛ばす
      }
    });
    child.on('error', (e) => finish(e));
    child.on('exit', (code) => finish(new Error(`Claude Code が一覧を返さずに終了しました（終了コード ${code ?? '?'}）${stderr.trim() ? `: ${stderr.trim()}` : ''}`)));
    child.stdin.on('error', () => {});
    // 入力は開けたままにする（閉じると、Claude Code は答える前に終わることがある）
    child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } })}\n`);
  });
}

/** Claude のモデルに短い質問をして、答えが返るか見る（セッションと同じ道を通す） */
function checkClaude(claude: string, model: string, env: Record<string, string>): Promise<{ ok: boolean; message: string }> {
  return new Promise((resolve) => {
    const args = ['-p', '--output-format', 'json', '--max-turns', '1', '--tools', '', '--setting-sources', 'user,project,local', ...(model ? ['--model', model] : [])];
    const child = spawnLocal(claude, args, env);
    let out = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, 90_000);
    child.stdout.on('data', (b: Buffer) => (out += b.toString()));
    child.stderr.on('data', (b: Buffer) => (stderr = (stderr + b.toString()).slice(-1000)));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, message: `利用できません: ${e.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return resolve({ ok: false, message: '時間内に応答がありませんでした（ログインしていない可能性があります）' });
      // 失敗の結果には result の欄が無いこともあるが、あれば出す
      let result: { is_error?: boolean; result?: string; subtype?: string; modelUsage?: Record<string, unknown> } | undefined;
      try {
        result = JSON.parse(out.slice(out.indexOf('{')));
      } catch {
        // 読めなければ下で扱う
      }
      if (!result) {
        const why = (stderr || out).trim().slice(0, 200);
        return resolve({ ok: false, message: `応答がありませんでした（終了コード ${code ?? '?'}${why ? `: ${why}` : '。ログインしていない可能性があります'}）` });
      }
      if (result.is_error) return resolve({ ok: false, message: `利用できません: ${String(result.result ?? result.subtype ?? 'エラー').slice(0, 200)}` });
      // どのモデルが答えたかも出す（環境変数で別の所に流れていると、ここで気づける）
      const answered = Object.keys(result.modelUsage ?? {}).map((name) => name.replace(/\[[^\]]*\]$/, ''));
      resolve({ ok: true, message: `応答がありました（${(answered.length ? answered.join(', ') : String(result.result ?? '').trim()).slice(0, 60)}）` });
    });
    child.stdin.on('error', () => {});
    child.stdin.end('Reply with exactly: ok');
  });
}
