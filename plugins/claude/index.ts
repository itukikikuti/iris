// iris のプラグイン：Claude（Claude Code・Claude Agent SDK）。
// Claude のモデルを動かす。メインはいつもこのプラグインが受け持つ。
//   メイン … 標準の道具は Web とファイル（専用フォルダの中だけ。iris の hook が見る）。利用者の設定は読ませない
//   作ったセッション … 制限なし。Stop hook で結果を必ず1件出させる。機器の上でも動かせる（SSH 越しに Claude Code を起こす）
// Ollama のモデル（種類 ollama）は、そのターンだけ、Claude Code を Ollama の Anthropic 互換の口へ向けて起こす
//   （ANTHROPIC_BASE_URL と ANTHROPIC_AUTH_TOKEN=ollama）
// アカウントは複数持てる（Orca と同じ形。accounts.ts）。使うアカウントのフォルダに CLAUDE_CONFIG_DIR を向けて起こす。
//   ログインは画面から `claude auth login`（login.ts）か、`claude setup-token` で作ったトークンを貼る（機器に配れるのはトークンだけ）

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { query, type Options, type PreToolUseHookInput, type SDKMessage, type SDKResultMessage, type SDKUserMessage, type StopHookInput } from '@anthropic-ai/claude-agent-sdk';
import type { IrisHost, IrisPlugin, PluginTurn } from '../../shared/plugin.ts';
import type { Device } from '../../shared/types.ts';
import { accountEnv, addTokenAccount, configDir, migrateLegacyToken, prepareProfile, readToken, refreshAccountUsage, store } from './accounts.ts';
import { ClaudeLogin, bundledClaude } from './login.ts';

/** SDK が同梱している Claude Code の版。機器の上もこれに揃える（やり取りの形が版で変わることがあるため） */
const BUNDLED_VERSION: string = (() => {
  try {
    // package.json は exports に無いので、本体の場所から上へたどって読む
    let dir = path.dirname(createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk'));
    while (!fs.existsSync(path.join(dir, 'package.json')) && path.dirname(dir) !== dir) dir = path.dirname(dir);
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).claudeCodeVersion ?? '';
  } catch {
    return '';
  }
})();

/** メインに渡す標準の道具（ファイルの道具は、iris の hook で専用フォルダの中だけに絞られる） */
const MAIN_TOOLS = ['WebSearch', 'WebFetch', 'Read', 'Write', 'Edit', 'Grep', 'Glob'];

/** 画面の無い実行では使えない（またはこの仕組みの道具と役割が重なる）標準の道具 */
const DISALLOWED_TOOLS = ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'PushNotification', 'RemoteTrigger'];

/**
 * 区切りのあと、バックグラウンドの作業が残ったまま何も起きないときに、入力を開けて待つ長さ（安全弁）。
 * 入力を閉じたあとは iris の道具と hook が届かなくなるので、Bash のバックグラウンドの上限（2時間）より長くする
 */
const BG_IDLE_MS = 150 * 60_000;
/** バックグラウンドの作業が終わってから、その知らせで次の区切りが始まるのを待つ長さ */
const NEXT_ROUND_MS = 60_000;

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

/** 機器の上に置くトークンの場所（ホームから） */
const DEVICE_TOKEN = '.config/iris/token';

/** 使うアカウントで Claude Code を起こすときの環境変数 */
const activeEnv = (host: IrisHost) => accountEnv(host, handEnv(process.env), store(host).active());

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
    const inherited = k === 'CLAUDECODE' || k === 'AI_AGENT' || (k.startsWith('CLAUDE_') && !KEEP_ENV.has(k));
    if (!inherited && v !== undefined) env[k] = v;
  }
  return env;
}

/** 機器へ送る環境変数。SDK や iris が足したもの（CLAUDE_・ANTHROPIC_ など）だけを送り、この機械に固有のものは送らない */
function forwardEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  const skip = new Set(['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_GIT_BASH_PATH', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_OAUTH_TOKEN']);
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || skip.has(k) || /[\r\n]/.test(v)) continue;
    if (/^(CLAUDE_|ANTHROPIC_|MCP_|DISABLE_)/.test(k) || k === 'MAX_THINKING_TOKENS') out[k] = v;
  }
  return out;
}

const fallbacks = (d: Device) => [d.os === 'windows' ? '.local/bin/claude.exe' : '.local/bin/claude'];

function options(t: PluginTurn, host: IrisHost): Options {
  const { session, model } = t;
  const ollama = model.kind === 'ollama';
  const common: Options = {
    cwd: session.cwd,
    model: model.name || undefined,
    ...(session.effort && !ollama ? { effort: session.effort } : {}),
    ...(t.resumeId ? { resume: t.resumeId } : { sessionId: t.newSessionId }),
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    // Claude Code 自身の自動メモリ（Markdown のメモ）とその整理は使わない
    settings: { autoMemoryEnabled: false, autoDreamEnabled: false },
    forwardSubagentText: true,
    abortController: t.abort,
    stderr: (d) => t.log(d),
    mcpServers: { iris: { type: 'sdk', name: 'iris', instance: t.tools.server() } },
    systemPrompt: { type: 'preset', preset: 'claude_code', append: t.instructions },
  };
  // Claude のモデルは使うアカウントで。Ollama のモデルは、Ollama の口へ直接向ける（Anthropic のログインは渡さない）
  const env = ollama
    ? { ...accountEnv(host, handEnv(process.env), undefined), ANTHROPIC_BASE_URL: ollamaBase(host), ANTHROPIC_AUTH_TOKEN: 'ollama', ANTHROPIC_API_KEY: '' }
    : activeEnv(host);

  if (session.role === 'main') {
    fs.mkdirSync(session.cwd, { recursive: true });
    return {
      ...common,
      tools: MAIN_TOOLS,
      allowedTools: MAIN_TOOLS,
      hooks: {
        // 圧縮（自動・手動）のとき、要約に残すこと・忘れることを伝える（systemMessage が圧縮の指示になる）
        ...(t.compactInstructions ? { PreCompact: [{ hooks: [async () => ({ continue: true, systemMessage: t.compactInstructions })] }] } : {}),
        // 専用フォルダの外を指すファイルの道具などは、iris が断る
        PreToolUse: [
          {
            hooks: [
              async (input) => {
                // PreToolUse にだけ付けているので、届くのは PreToolUse の入力
                const { tool_name, tool_input } = input as PreToolUseHookInput;
                const reason = t.hooks.toolUse(String(tool_name), tool_input);
                return reason
                  ? { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason } }
                  : { continue: true };
              },
            ],
          },
        ],
      },
      strictMcpConfig: true,
      // 利用者の設定（CLAUDE.md・プラグイン・hook）は何も読ませない
      settingSources: [],
      env,
    };
  }
  const work: Options = {
    ...common,
    disallowedTools: DISALLOWED_TOOLS,
    // 1ターンに必ず1件、結果を出させる（出したかは iris が知っている）
    hooks: {
      Stop: [
        {
          hooks: [
            async (input) => {
              const reason = t.hooks.stop(!!(input as StopHookInput).stop_hook_active);
              return reason ? { decision: 'block' as const, reason } : { continue: true };
            },
          ],
        },
      ],
    },
    settingSources: ['user', 'project', 'local'],
    env,
  };
  const device = session.device;
  if (!device) return work;
  // 機器の上で動かす。ここ（iris）の作業フォルダは使わないので、確かに在る場所を渡しておく
  return {
    ...work,
    cwd: os.tmpdir(),
    spawnClaudeCodeProcess: (o) =>
      host.ssh.spawn({
        device,
        program: device.claudePath || 'claude',
        fallbacks: fallbacks(device),
        args: o.args,
        env: forwardEnv(o.env),
        envFiles: { CLAUDE_CODE_OAUTH_TOKEN: DEVICE_TOKEN },
        cwd: session.cwd || device.defaultCwd || undefined,
        signal: o.signal,
        onStderr: (d) => t.log(d),
      }),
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
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 60_000);
    // 頼みを送らずに待たせておき、その間に一覧だけ聞く
    let release = () => {};
    const idle = new Promise<void>((r) => (release = r));
    const q = query({
      prompt: (async function* (): AsyncGenerator<never> {
        await idle;
      })(),
      options: {
        tools: [],
        settingSources: [],
        abortController: abort,
        env: activeEnv(host),
        stderr: () => {},
      },
    });
    try {
      const models = await q.supportedModels();
      // 「default」は、モデルの欄を空にしたとき（Claude Code の既定）
      return [...models.map((m) => ({ name: m.value === 'default' ? '' : m.value, label: m.displayName, description: m.description }))];
    } finally {
      clearTimeout(timer);
      release();
      q.close();
    }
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
      label: 'トークンでアカウントを追加（デバイスで使う場合）',
      placeholder: 'sk-ant-oat…',
      help: 'ほかの端末で claude setup-token を実行して作成したトークンです。デバイスに同期できるのはトークンのアカウントのみです（画面からのログインは自動更新されるため、複数の環境では使えません）。',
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
    // 頼みは文字列ではなく流し込みで渡し、ターンが本当に終わるまで入力を開けておく。
    // 文字列で渡すと、SDK は最初の区切り（result）のあとで入力を閉じてしまう。バックグラウンドの作業が終わって
    // Claude Code が起き直した後の区切りでは、SDK の中の道具（iris の道具）と hook が届かなくなる（"interrupted"）
    let finish = () => {};
    const over = new Promise<void>((r) => (finish = r));
    const input = async function* (): AsyncGenerator<SDKUserMessage> {
      // 文字列で渡したときに SDK が送るのと同じ形
      yield { type: 'user', session_id: '', message: { role: 'user', content: [{ type: 'text', text: t.prompt }] }, parent_tool_use_id: null };
      await over;
    };
    const q = query({ prompt: input(), options: options(t, host) });
    t.onLive?.({ setEffort: (e) => void q.applyFlagSettings({ effortLevel: e }).catch(() => {}) });
    // 新しく始めたときは、渡した ID がそのまま会話の ID になる
    if (!t.resumeId) t.onSessionId(t.newSessionId);
    // 入力を閉じるのは、区切り（result）が来て、バックグラウンドの作業が残っていないとき。
    // 閉じたあとは SDK が Claude Code の「終わった」を待ってから標準入力を閉じ、Claude Code が終わる
    let tasks = 0;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (msg: SDKMessage) => {
      clearTimeout(timer);
      if (!settled) return;
      if (!tasks && msg.type === 'result') return finish();
      // 作業が残っている間は待つ。ただし、ずっと何も起きなければ閉じる（残った作業は Claude Code が片づける）。
      // 作業が終わったのに次の区切りが始まらないときも、少し待って閉じる
      timer = setTimeout(finish, tasks ? BG_IDLE_MS : NEXT_ROUND_MS);
    };
    const onAbort = () => finish();
    t.abort.signal.addEventListener('abort', onAbort, { once: true });
    try {
      for await (const msg of q) {
        if (msg.type === 'system' && msg.subtype === 'background_tasks_changed') tasks = msg.tasks.filter((x) => !x.ambient).length;
        if (msg.type === 'result') settled = true;
        else if ((msg.type === 'system' && msg.subtype === 'init') || (msg.type === 'assistant' && msg.parent_tool_use_id === null)) settled = false;
        settle(msg);
        yield msg;
      }
    } finally {
      clearTimeout(timer);
      t.abort.signal.removeEventListener('abort', onAbort);
      finish();
    }
  },

  async checkModel(model, host) {
    if (model.kind === 'ollama')
      return checkClaude(model.name, { ...accountEnv(host, handEnv(process.env), undefined), ANTHROPIC_BASE_URL: ollamaBase(host), ANTHROPIC_AUTH_TOKEN: 'ollama', ANTHROPIC_API_KEY: '' });
    return checkClaude(model.name, activeEnv(host));
  },

  /** 使うアカウントの使用量 */
  async checkUsage(host) {
    const acc = store(host).active();
    return acc ? refreshAccountUsage(host, acc.id) : null;
  },

  device: {
    async status(d, host) {
      const command =
        d.os === 'windows'
          ? host.ssh.ps(
              `$c = ${d.claudePath ? `'${d.claudePath.replace(/'/g, "''")}'` : `if (Get-Command claude -ErrorAction SilentlyContinue) { 'claude' } else { Join-Path $env:USERPROFILE '.local\\bin\\claude.exe' }`}; ` +
                `$v = try { (& $c --version 2>$null) -join ' ' } catch { '' }; ` +
                `"claude=$v"; "token=" + (Test-Path (Join-Path $env:USERPROFILE '.config\\iris\\token'))`,
            )
          : [
              d.claudePath ? `c='${d.claudePath.replace(/'/g, `'\\''`)}'` : 'c=claude; if ! command -v claude >/dev/null 2>&1 && [ -x "$HOME/.local/bin/claude" ]; then c="$HOME/.local/bin/claude"; fi',
              'echo "claude=$("$c" --version 2>/dev/null)"',
              `if [ -s "$HOME/${DEVICE_TOKEN}" ]; then echo token=True; else echo token=False; fi`,
            ].join('; ');
      const r = await host.ssh.run(d, command, undefined, 30_000);
      const get = (k: string) => r.stdout.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.trim() ?? '';
      const version = get('claude').match(/\d+\.\d+\.\d+/)?.[0];
      const tokenReady = /true/i.test(get('token'));
      const notes: string[] = [];
      if (!version) notes.push('Claude Code がインストールされていません（「インストール」で追加できます）');
      else if (BUNDLED_VERSION && version !== BUNDLED_VERSION) notes.push(`Claude Code ${version}（iris は ${BUNDLED_VERSION}。「インストール」で揃えられます）`);
      else notes.push(`Claude Code ${version}`);
      notes.push(tokenReady ? 'トークンは設定済み' : 'トークンが未設定（「ログイン情報を同期」で設定できます）');
      return { ready: !!version && tokenReady, message: notes.join('・') };
    },
    // 機器に Claude Code を入れる（iris と同じ版）。公式の入れ方を使う
    async install(d, host) {
      const v = BUNDLED_VERSION;
      const r =
        d.os === 'windows'
          ? await host.ssh.run(d, host.ssh.ps(`& ([scriptblock]::Create((Invoke-RestMethod https://claude.ai/install.ps1))) ${v}`), undefined, 15 * 60_000)
          : await host.ssh.run(d, `curl -fsSL https://claude.ai/install.sh | bash -s ${v}`, undefined, 15 * 60_000);
      const out = `${r.stdout}\n${r.stderr}`.trim();
      if (r.code !== 0) throw new Error(`インストールできませんでした: ${out.slice(-800)}`);
      return out.slice(-800);
    },
    // 使うアカウントのトークンを機器に置く（本人だけが読める所に）。配れるのはトークンのアカウントだけ
    async prepare(d, host) {
      const acc = store(host).active();
      const token = acc?.kind === 'token' ? readToken(host, acc.id) : undefined;
      if (!token) throw new Error('デバイスに同期できるのはトークンのアカウントのみです（プラグイン画面でトークンのアカウントを追加し、使用するアカウントに設定してください）');
      const r =
        d.os === 'windows'
          ? await host.ssh.run(
              d,
              host.ssh.ps(
                `$d=Join-Path $env:USERPROFILE '.config\\iris'; New-Item -ItemType Directory -Force $d | Out-Null; ` +
                  `[IO.File]::WriteAllText((Join-Path $d 'token'), [Console]::In.ReadToEnd().Trim())`,
              ),
              token,
            )
          : await host.ssh.run(d, `umask 077 && mkdir -p "$HOME/.config/iris" && cat > "$HOME/${DEVICE_TOKEN}"`, token);
      if (r.code !== 0) throw new Error(`トークンを配置できませんでした: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
    },
  },
};

export default plugin;

/** Claude のモデルに短い質問をして、答えが返るか見る（セッションと同じ道を通す） */
async function checkClaude(model: string, env: Record<string, string>): Promise<{ ok: boolean; message: string }> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 90_000);
  // 失敗の結果には result の欄が無いが、あれば出す
  let result: (SDKResultMessage & { result?: string }) | undefined;
  try {
    const q = query({
      prompt: 'Reply with exactly: ok',
      options: {
        ...(model ? { model } : {}),
        maxTurns: 1,
        tools: [],
        settingSources: ['user', 'project', 'local'],
        abortController: abort,
        env,
        stderr: () => {},
      },
    });
    for await (const msg of q) if (msg.type === 'result') result = msg;
  } catch (e) {
    return { ok: false, message: abort.signal.aborted ? '時間内に応答がありませんでした（ログインしていない可能性があります）' : `利用できません: ${(e as Error).message}` };
  } finally {
    clearTimeout(timer);
  }
  if (!result) return { ok: false, message: '応答がありませんでした（ログインしていない可能性があります）' };
  if (result.is_error) return { ok: false, message: `利用できません: ${String(result.result ?? result.subtype ?? 'エラー').slice(0, 200)}` };
  // どのモデルが答えたかも出す（環境変数で別の所に流れていると、ここで気づける）
  const answered = Object.keys(result.modelUsage ?? {}).map((name) => name.replace(/\[[^\]]*\]$/, ''));
  return { ok: true, message: `応答がありました（${(answered.length ? answered.join(', ') : String(result.result ?? '').trim()).slice(0, 60)}）` };
}
