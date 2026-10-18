// iris のプラグイン：Claude（Claude Code・Claude Agent SDK）。
// Claude のモデルを動かす。メインはいつもこのプラグインが受け持つ。
//   メイン … 標準の道具は Web とファイル（専用フォルダの中だけ。iris の hook が見る）。利用者の設定は読ませない。送信は中継を通す
//   作ったセッション … 制限なし。Stop hook で結果を必ず1件出させる。機器の上でも動かせる（SSH 越しに Claude Code を起こす）
// Ollama のモデルは、名前を「ollama/モデル名」にする。そのターンだけ、Claude Code を Ollama の Anthropic 互換の口へ向けて起こす
//   （ANTHROPIC_BASE_URL と ANTHROPIC_AUTH_TOKEN=ollama。メインでも中継は通さない）
// ログインは `claude setup-token` で作る長期のトークン。このプラグインの置き場所に持ち、機器には「配る」で置く。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { query, type Options } from '@anthropic-ai/claude-agent-sdk';
import type { IrisHost, IrisPlugin, PluginTurn } from '../../shared/plugin.ts';
import type { Device } from '../../shared/types.ts';
import { ClaudeLogin } from './login.ts';
import { checkUsage as checkUsageProbe } from './usage.ts';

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

const DEFAULT_OLLAMA = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';
const OLLAMA_PREFIX = 'ollama/';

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

const tokenFile = (host: IrisHost) => path.join(host.home, 'token');
export const readToken = (host: IrisHost) => {
  try {
    return fs.readFileSync(tokenFile(host), 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
};
const writeToken = (host: IrisHost, token: string) => {
  if (!token) return fs.rmSync(tokenFile(host), { force: true });
  fs.writeFileSync(tokenFile(host), token, { mode: 0o600 });
};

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
  const ollama = model.kind === 'ollama' || model.name.startsWith(OLLAMA_PREFIX);
  const modelName = model.name.startsWith(OLLAMA_PREFIX) ? model.name.slice(OLLAMA_PREFIX.length) : model.name;
  const common: Options = {
    cwd: session.cwd,
    model: modelName || undefined,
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
  // 預かっているトークン（あれば）。iris の中で動く Claude Code に渡す
  const token = readToken(host);
  const tokenEnv = token && !ollama ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {};
  // Ollama のモデルは、Ollama の口へ直接向ける（Anthropic のトークンは渡さない）
  const ollamaEnv = ollama ? { ANTHROPIC_BASE_URL: ollamaBase(host), ANTHROPIC_AUTH_TOKEN: 'ollama', ANTHROPIC_API_KEY: '' } : {};

  if (session.role === 'main') {
    fs.mkdirSync(session.cwd, { recursive: true });
    return {
      ...common,
      tools: MAIN_TOOLS,
      allowedTools: MAIN_TOOLS,
      hooks: {
        // 専用フォルダの外を指すファイルの道具などは、iris が断る
        PreToolUse: [
          {
            hooks: [
              async (input: any) => {
                const reason = t.hooks.toolUse(String(input.tool_name), input.tool_input);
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
      // 送信は中継を通す。本来の送り先（Anthropic）へは中継が届ける
      env: { ...handEnv(process.env), ...tokenEnv, ...(ollama ? ollamaEnv : t.relayUrl ? { ANTHROPIC_BASE_URL: t.relayUrl } : {}) },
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
            async (input: any) => {
              const reason = t.hooks.stop(!!input.stop_hook_active);
              return reason ? { decision: 'block' as const, reason } : { continue: true };
            },
          ],
        },
      ],
    },
    settingSources: ['user', 'project', 'local'],
    env: { ...handEnv(process.env), ...tokenEnv, ...ollamaEnv },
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

const plugin: IrisPlugin = {
  id: 'claude',
  label: 'Claude',
  kinds: [
    { key: 'claude', label: 'Claude', placeholder: 'モデル（空なら既定。例: opus）', nameOptional: true, effort: true },
    // Claude Code を Ollama の口へ向けて動かす（Ollama プラグインで場所とログインを決める）
    { key: 'ollama', label: 'Ollama', placeholder: 'モデル名（例: kimi-k3:cloud・クラウドのモデルは pull しなくても使える）', nameOptional: false, effort: false },
  ],

  /** Claude Code に、このアカウントで使えるモデルを聞く（モデルには何も頼まない）。あわせて Ollama に入っているモデルも */
  async listModels(kind, host) {
    // 設定画面の「Ollama」の候補は、Ollama に入っているモデルそのまま
    if (kind === 'ollama') return (await ollamaModels(host)).map((n) => ({ name: n, label: n }));
    const ollama = (await ollamaModels(host)).map((n) => ({ name: OLLAMA_PREFIX + n, label: `Ollama: ${n}` }));
    const token = readToken(host);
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
        env: { ...handEnv(process.env), ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}) },
        stderr: () => {},
      },
    });
    try {
      const models = await q.supportedModels();
      // 「default」は、モデルの欄を空にしたとき（Claude Code の既定）
      return [...models.map((m) => ({ name: m.value === 'default' ? '' : m.value, label: m.displayName, description: m.description })), ...ollama];
    } catch (e) {
      // Claude にログインしていなくても、Ollama のモデルは出す
      if (ollama.length) return ollama;
      throw e;
    } finally {
      clearTimeout(timer);
      release();
      q.close();
    }
  },

  login: {
    loggedIn: async (host) => !!readToken(host),
    state: () => login?.state ?? { status: 'idle' },
    start: async (host) => {
      login ??= new ClaudeLogin(host.appDir, (token) => writeToken(host, token), () => host.changed());
      return { ...(await login.start()), needsCode: true };
    },
    submit: (code) => {
      if (!login) throw new Error('ログインを始めていない（もう一度始めて）');
      return login.submit(code);
    },
    cancel: () => {
      login?.stop();
      if (login) login.state = { status: 'idle' };
    },
    setSecret: async (host, value) => writeToken(host, value.trim()),
  },

  async *run(t, host) {
    const q = query({ prompt: t.prompt, options: options(t, host) });
    t.onLive?.({ setEffort: (e) => void q.applyFlagSettings({ effortLevel: e }).catch(() => {}) });
    // 新しく始めたときは、渡した ID がそのまま会話の ID になる
    if (!t.resumeId) t.onSessionId(t.newSessionId);
    for await (const msg of q) yield msg;
  },

  async checkModel(model, host) {
    if (model.kind === 'ollama') return checkClaude(model.name, undefined, { ANTHROPIC_BASE_URL: ollamaBase(host), ANTHROPIC_AUTH_TOKEN: 'ollama', ANTHROPIC_API_KEY: '' });
    return checkClaude(model.name, readToken(host));
  },

  async checkUsage(host) {
    return checkUsageProbe(host, readToken(host));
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
      if (!version) notes.push('Claude Code が入っていない（「入れる」で入る）');
      else if (BUNDLED_VERSION && version !== BUNDLED_VERSION) notes.push(`Claude Code ${version}（iris は ${BUNDLED_VERSION}。「入れる」で揃えられる）`);
      else notes.push(`Claude Code ${version}`);
      notes.push(tokenReady ? 'トークンは置いてある' : 'トークンがまだ無い（「配る」で置く）');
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
      if (r.code !== 0) throw new Error(`入れられなかった: ${out.slice(-800)}`);
      return out.slice(-800);
    },
    // 預かっているトークンを機器に置く（本人だけが読める所に）
    async prepare(d, host) {
      const token = readToken(host);
      if (!token) throw new Error('Claude にまだログインしていない（プラグインの画面でログインする）');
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
      if (r.code !== 0) throw new Error(`トークンを置けなかった: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
    },
  },
};

export default plugin;

/** Claude のモデルに短い質問をして、答えが返るか見る（セッションと同じ道を通す） */
async function checkClaude(model: string, token: string | undefined, extraEnv: Record<string, string> = {}): Promise<{ ok: boolean; message: string }> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 90_000);
  let result: any;
  try {
    const q = query({
      prompt: 'Reply with exactly: ok',
      options: {
        ...(model ? { model } : {}),
        maxTurns: 1,
        tools: [],
        settingSources: ['user', 'project', 'local'],
        abortController: abort,
        env: { ...handEnv(process.env), ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}), ...extraEnv },
        stderr: () => {},
      },
    });
    for await (const msg of q) if ((msg as any).type === 'result') result = msg;
  } catch (e) {
    return { ok: false, message: abort.signal.aborted ? '時間内に答えなかった（ログインしていないかも）' : `使えない: ${(e as Error).message}` };
  } finally {
    clearTimeout(timer);
  }
  if (!result) return { ok: false, message: '答えが返らなかった（ログインしていないかも）' };
  if (result.is_error) return { ok: false, message: `使えない: ${String(result.result ?? result.subtype ?? 'エラー').slice(0, 200)}` };
  // どのモデルが答えたかも出す（環境変数で別の所に流れていると、ここで気づける）
  const answered = Object.keys(result.modelUsage ?? {}).map((name) => name.replace(/\[[^\]]*\]$/, ''));
  return { ok: true, message: `答えが返ってきた（${(answered.length ? answered.join(', ') : String(result.result ?? '').trim()).slice(0, 60)}）` };
}
