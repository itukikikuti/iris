// 登録した機器の上で、作ったセッション（Claude Code）を動かす。
//
// Agent SDK の spawnClaudeCodeProcess で、Claude Code の起こし方を「ssh で機器の上に起こす」に差し替える。
// システムプロンプト・iris の道具（MCP）・hook は、Claude Code との標準入出力のやり取りで渡るので、
// SSH の上でもそのまま届く（submit_result も Stop hook も iris の中で動いたまま）。
//
// 起こし方（毎ターン）:
//   1. 起こすための小さなスクリプト（Linux は sh、Windows は cmd）を ssh で機器に置く
//   2. ssh でそれを実行する。スクリプトは作業フォルダへ移り、環境変数を置いて claude を起こす
//   Windows で PowerShell を通さないのは、標準出力を書き換えて（文字コード・行）流れを壊すため。
// トークンは「準備」で一度だけ機器に置く（本人だけが読める所）。毎回のスクリプトやコマンドラインには載せない。
// Ollama のモデルのときは、ssh の逆向きの転送で、機器から iris 側の Ollama に届くようにする。

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createRequire } from 'node:module';
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { IRIS_DEVICE_ID, type Device, type DeviceCheck } from '../shared/types.ts';
import { nowIso } from './util.ts';

/** SDK が同梱している Claude Code の版。機器の上もこれに揃える（やり取りの形が版で変わることがあるため） */
export const BUNDLED_CLAUDE_VERSION: string = (() => {
  try {
    // package.json は exports に無いので、本体の場所から上へたどって読む
    let dir = path.dirname(createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk'));
    while (!fs.existsSync(path.join(dir, 'package.json')) && path.dirname(dir) !== dir) dir = path.dirname(dir);
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).claudeCodeVersion ?? '';
  } catch {
    return '';
  }
})();

/** 最初からある機器：iris 自身（docker ならその入れ物）。ここで動くセッションは SSH を通さない */
export function irisDevice(cfg: { defaultCwd: string }): Device {
  return {
    id: IRIS_DEVICE_ID,
    label: process.env.IRIS_HOST ? 'iris の入れ物' : 'iris 自身',
    os: process.platform === 'win32' ? 'windows' : 'linux',
    host: 'localhost',
    user: '',
    defaultCwd: cfg.defaultCwd,
    note: 'iris が動いている所（既定）。iris の記録や画面から預かったファイルも見える',
    createdAt: '',
    builtin: true,
  };
}

/** 機器の名前に使える形 */
export const DEVICE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

// ---- SSH ----

const sshDir = (dataDir: string) => path.join(dataDir, 'ssh');
const keyFile = (dataDir: string) => path.join(sshDir(dataDir), 'id_ed25519');

function run(cmd: string, args: string[], input?: string | Buffer, timeoutMs = 60_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && !stderr ? err.message : '')) });
    });
    child.stdin?.end(input ?? '');
  });
}

/** iris の SSH 鍵。無ければ作る。戻り値は公開鍵（機器の authorized_keys に貼るもの） */
export async function ensureKey(dataDir: string): Promise<string> {
  const key = keyFile(dataDir);
  if (!fs.existsSync(key)) {
    fs.mkdirSync(sshDir(dataDir), { recursive: true, mode: 0o700 });
    const r = await run('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'iris', '-q', '-f', key]);
    if (r.code !== 0) throw new Error(`SSH の鍵を作れなかった: ${r.stderr.trim()}`);
  }
  return fs.readFileSync(`${key}.pub`, 'utf8').trim();
}

function sshArgs(dataDir: string, d: Device, extra: string[] = []): string[] {
  return [
    '-F', 'none',
    '-i', keyFile(dataDir),
    '-o', 'IdentitiesOnly=yes',
    '-o', `UserKnownHostsFile=${path.join(sshDir(dataDir), 'known_hosts')}`,
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=4',
    '-p', String(d.port || 22),
    ...extra,
    `${d.user}@${d.host}`,
  ];
}

function ssh(dataDir: string, d: Device, command: string, input?: string | Buffer, timeoutMs?: number) {
  return run('ssh', [...sshArgs(dataDir, d), command], input, timeoutMs);
}

/** Windows では PowerShell に渡す処理を、引用符や % に悩まないよう符号化して送る（既定のシェルが cmd でも PowerShell でも同じに動く） */
const ps = (script: string) => `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;

// ---- 引用 ----

/** sh の一重引用 */
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Windows の引数1つ（CommandLineToArgvW の決まり） */
function winArg(a: string): string {
  if (a && !/[\s"]/.test(a)) return a;
  let out = '"';
  let bs = 0;
  for (const ch of a) {
    if (ch === '\\') {
      bs++;
      continue;
    }
    if (ch === '"') {
      out += '\\'.repeat(bs * 2 + 1) + '"';
    } else {
      out += '\\'.repeat(bs) + ch;
    }
    bs = 0;
  }
  return `${out + '\\'.repeat(bs * 2)}"`;
}

/** cmd の特別な文字を、そのまま claude に届くように逃がす（バッチファイルの中なので % は %% にする） */
const cmdEscape = (s: string) => s.replace(/%/g, '%%').replace(/[()!^"<>&|]/g, '^$&');

/** バッチファイルの set に入れる値（" は入れられないので落とす） */
const cmdValue = (s: string) => s.replace(/%/g, '%%').replace(/"/g, '');

// ---- 起こすためのスクリプト ----

interface Launch {
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  claudePath?: string;
}

function linuxScript(l: Launch): string {
  const lines = [
    '#!/bin/sh',
    // 読み込んだら消す（開いているので最後まで動く）
    'rm -f -- "$0"',
    'if [ -s "$HOME/.config/iris/token" ]; then CLAUDE_CODE_OAUTH_TOKEN=$(cat "$HOME/.config/iris/token"); export CLAUDE_CODE_OAUTH_TOKEN; fi',
    ...Object.entries(l.env).map(([k, v]) => `export ${k}=${sq(v)}`),
  ];
  if (l.claudePath) lines.push(`c=${sq(l.claudePath)}`);
  else lines.push('c=claude', 'if ! command -v claude >/dev/null 2>&1 && [ -x "$HOME/.local/bin/claude" ]; then c="$HOME/.local/bin/claude"; fi');
  if (l.cwd) {
    const target = l.cwd === '~' ? '"$HOME"' : l.cwd.startsWith('~/') ? `"$HOME"/${sq(l.cwd.slice(2))}` : sq(l.cwd);
    lines.push(`cd -- ${target} || { echo "iris: no such directory: ${l.cwd.replace(/["$`\\]/g, '')}" >&2; exit 1; }`);
  }
  lines.push(`exec "$c" ${l.args.map(sq).join(' ')}`);
  return `${lines.join('\n')}\n`;
}

function windowsScript(l: Launch): string {
  const lines = [
    '@echo off',
    // 以降の行を UTF-8 として読む（作業フォルダの名前に日本語が入ることがある）
    'chcp 65001 >nul',
    'setlocal',
    'if exist "%USERPROFILE%\\.config\\iris\\token" for /f "usebackq delims=" %%t in ("%USERPROFILE%\\.config\\iris\\token") do set "CLAUDE_CODE_OAUTH_TOKEN=%%t"',
    ...Object.entries(l.env).map(([k, v]) => `set "${k}=${cmdValue(v)}"`),
  ];
  if (l.claudePath) lines.push(`set "C=${cmdValue(l.claudePath)}"`);
  else lines.push('set "C=claude"', 'where claude >nul 2>nul || set "C=%USERPROFILE%\\.local\\bin\\claude.exe"');
  if (l.cwd) {
    const dir = l.cwd === '~' ? '%USERPROFILE%' : l.cwd.startsWith('~\\') || l.cwd.startsWith('~/') ? `%USERPROFILE%\\${cmdValue(l.cwd.slice(2))}` : cmdValue(l.cwd);
    lines.push(`cd /d "${dir}" || (echo iris: no such directory 1>&2 & exit /b 1)`);
  }
  lines.push(`"%C%" ${l.args.map((a) => cmdEscape(winArg(a))).join(' ')}`, 'exit /b %ERRORLEVEL%');
  // バッチファイルは CRLF で
  return `${lines.join('\r\n')}\r\n`;
}

/** 機器に、起こすためのスクリプトを置く */
async function upload(dataDir: string, d: Device, name: string, body: string): Promise<void> {
  const r =
    d.os === 'windows'
      ? await ssh(
          dataDir,
          d,
          ps(
            `$d=Join-Path $env:USERPROFILE '.iris-run'; New-Item -ItemType Directory -Force $d | Out-Null; ` +
              // 前に置いて残ったもの（途中で切れたとき）を片づける
              `Get-ChildItem $d -Filter *.cmd | Where-Object { $_.LastWriteTime -lt (Get-Date).AddHours(-6) } | Remove-Item -ErrorAction SilentlyContinue; ` +
              `[IO.File]::WriteAllBytes((Join-Path $d '${name}'), [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))`,
          ),
          Buffer.from(body, 'utf8').toString('base64'),
        )
      : await ssh(dataDir, d, `umask 077 && mkdir -p "$HOME/.iris-run" && find "$HOME/.iris-run" -type f -mmin +360 -delete 2>/dev/null; cat > "$HOME/.iris-run/${name}"`, body);
  if (r.code !== 0) throw new Error(`機器「${d.label}」に起動の準備を置けなかった: ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
}

// ---- 機器の上の Claude Code ----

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

/** 起こすのに時間がかかる（スクリプトを置いてから起こす）ので、その間の入出力を受け止めておく入れ物 */
class RemoteProcess extends EventEmitter implements SpawnedProcess {
  stdin = new PassThrough();
  stdout = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  private child: ChildProcess | undefined;

  constructor(start: () => Promise<ChildProcess>, signal?: AbortSignal) {
    super();
    signal?.addEventListener('abort', () => this.kill('SIGTERM'), { once: true });
    start().then(
      (child) => {
        this.child = child;
        if (this.killed) child.kill('SIGTERM');
        this.stdin.pipe(child.stdin!);
        child.stdout!.pipe(this.stdout);
        child.on('error', (e) => this.emit('error', e));
        child.on('exit', (code, sig) => {
          this.exitCode = code;
          this.signalCode = sig;
          this.emit('exit', code, sig);
        });
      },
      (e: Error) => {
        this.exitCode = 1;
        this.stdout.end();
        this.emit('error', e);
        this.emit('exit', 1, null);
      },
    );
  }

  kill(signal: NodeJS.Signals): boolean {
    this.killed = true;
    this.child?.kill(signal);
    return true;
  }
}

export interface RemoteSpawn {
  dataDir: string;
  device: Device;
  /** 機器の上の作業フォルダ（空なら、機器の既定かホーム） */
  cwd?: string;
  /** Ollama のモデルのとき：iris 側から見た Ollama の場所。機器からは逆向きの転送で届くようにする */
  ollamaHost?: string;
  onStderr?: (text: string) => void;
}

/** SDK の spawnClaudeCodeProcess に渡す関数を作る */
export function remoteSpawner(r: RemoteSpawn): (o: SpawnOptions) => SpawnedProcess {
  return (o) => {
    const d = r.device;
    const env = forwardEnv(o.env);
    const extra: string[] = [];
    if (r.ollamaHost) {
      const u = new URL(/^https?:\/\//.test(r.ollamaHost) ? r.ollamaHost : `http://${r.ollamaHost}`);
      const port = 20000 + crypto.randomInt(20000);
      extra.push('-o', 'ExitOnForwardFailure=yes', '-R', `127.0.0.1:${port}:${u.hostname}:${u.port || (u.protocol === 'https:' ? 443 : 80)}`);
      env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
    }
    const launch: Launch = { args: o.args, env, cwd: r.cwd || d.defaultCwd || undefined, claudePath: d.claudePath || undefined };
    const name = `${crypto.randomBytes(8).toString('hex')}.${d.os === 'windows' ? 'cmd' : 'sh'}`;
    const body = d.os === 'windows' ? windowsScript(launch) : linuxScript(launch);
    const command = d.os === 'windows' ? `cmd /d /c "%USERPROFILE%\\.iris-run\\${name}"` : `sh "$HOME/.iris-run/${name}"`;
    return new RemoteProcess(async () => {
      await upload(r.dataDir, d, name, body);
      const child = spawn('ssh', [...sshArgs(r.dataDir, d, extra), command], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      child.stderr!.on('data', (b: Buffer) => r.onStderr?.(b.toString()));
      return child;
    }, o.signal);
  };
}

// ---- 確かめる・準備する ----

/** つながるか、Claude Code が入っているか、トークンが置いてあるか */
export async function checkDevice(dataDir: string, d: Device): Promise<DeviceCheck> {
  await ensureKey(dataDir);
  const at = nowIso();
  const command =
    d.os === 'windows'
      ? ps(
          `$c = ${d.claudePath ? `'${d.claudePath.replace(/'/g, "''")}'` : `if (Get-Command claude -ErrorAction SilentlyContinue) { 'claude' } else { Join-Path $env:USERPROFILE '.local\\bin\\claude.exe' }`}; ` +
            `$v = try { (& $c --version 2>$null) -join ' ' } catch { '' }; ` +
            `"claude=$v"; "token=" + (Test-Path (Join-Path $env:USERPROFILE '.config\\iris\\token')); "os=" + [Environment]::OSVersion.VersionString`,
        )
      : [
          d.claudePath ? `c=${sq(d.claudePath)}` : 'c=claude; if ! command -v claude >/dev/null 2>&1 && [ -x "$HOME/.local/bin/claude" ]; then c="$HOME/.local/bin/claude"; fi',
          'echo "claude=$("$c" --version 2>/dev/null)"',
          'if [ -s "$HOME/.config/iris/token" ]; then echo token=True; else echo token=False; fi',
          'echo "os=$(uname -sr)"',
        ].join('; ');
  const r = await ssh(dataDir, d, command, undefined, 30_000);
  if (r.code !== 0 && !r.stdout.includes('claude=')) {
    // 初めてつないだときの「known hosts に足した」は、失敗の理由ではないので落とす
    const err = (r.stderr || r.stdout)
      .split(/\r?\n/)
      .filter((l) => l.trim() && !/^Warning: Permanently added/.test(l))
      .join('\n')
      .trim();
    const hint = /Permission denied/i.test(err)
      ? '（iris の公開鍵が機器に登録されていない）'
      : /timed out|No route|refused|resolve/i.test(err)
        ? '（機器に届かない。ホスト名・ポート・SSH サーバーを確かめて）'
        : '';
    return { at, ok: false, message: `つながらない${hint}: ${err.slice(0, 300)}` };
  }
  const get = (k: string) => r.stdout.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.trim() ?? '';
  const version = get('claude').match(/\d+\.\d+\.\d+/)?.[0];
  const tokenReady = /true/i.test(get('token'));
  const os = get('os');
  const notes: string[] = [`つながった（${os}）`];
  if (!version) notes.push('Claude Code が入っていない（「Claude Code を入れる」で入る）');
  else if (BUNDLED_CLAUDE_VERSION && version !== BUNDLED_CLAUDE_VERSION) notes.push(`Claude Code ${version}（iris は ${BUNDLED_CLAUDE_VERSION}。「Claude Code を入れる」で揃えられる）`);
  else notes.push(`Claude Code ${version}`);
  notes.push(tokenReady ? 'トークンは置いてある' : 'トークンがまだ無い（「トークンを配る」で置く）');
  return { at, ok: !!version && tokenReady, claudeVersion: version, tokenReady, message: notes.join('・') };
}

/** iris が預かっているトークンを機器に置く（本人だけが読める所に） */
export async function pushToken(dataDir: string, d: Device, token: string): Promise<void> {
  const r =
    d.os === 'windows'
      ? await ssh(
          dataDir,
          d,
          ps(
            `$d=Join-Path $env:USERPROFILE '.config\\iris'; New-Item -ItemType Directory -Force $d | Out-Null; ` +
              `[IO.File]::WriteAllText((Join-Path $d 'token'), [Console]::In.ReadToEnd().Trim())`,
          ),
          token,
        )
      : await ssh(dataDir, d, 'umask 077 && mkdir -p "$HOME/.config/iris" && cat > "$HOME/.config/iris/token"', token);
  if (r.code !== 0) throw new Error(`トークンを置けなかった: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
}

/** 機器に Claude Code を入れる（iris と同じ版）。公式の入れ方を使う */
export async function installClaude(dataDir: string, d: Device): Promise<string> {
  const v = BUNDLED_CLAUDE_VERSION;
  const r =
    d.os === 'windows'
      ? await ssh(dataDir, d, ps(`& ([scriptblock]::Create((Invoke-RestMethod https://claude.ai/install.ps1))) ${v}`), undefined, 15 * 60_000)
      : await ssh(dataDir, d, `curl -fsSL https://claude.ai/install.sh | bash -s ${v}`, undefined, 15 * 60_000);
  const out = `${r.stdout}\n${r.stderr}`.trim();
  if (r.code !== 0) throw new Error(`入れられなかった: ${out.slice(-800)}`);
  return out.slice(-800);
}

/** テスト用に、スクリプトの中身を外から見られるようにしておく */
export const __test = { linuxScript, windowsScript, winArg, cmdEscape, forwardEnv };
