// 登録した機器（SSH）の上でものを動かす、頭（プラグイン）によらない道具。
//
// 機器の上で頭を起こすときは、毎回:
//   1. 起こすための小さなスクリプト（Linux は sh、Windows は cmd）を ssh で機器に置く
//   2. ssh でそれを実行する。スクリプトは作業フォルダへ移り、環境変数を置いてプログラムを起こす
//   Windows で PowerShell を通さないのは、標準出力を書き換えて（文字コード・行）流れを壊すため。
// トークンなど、コマンドラインに載せたくないものは、機器の上のファイルからスクリプトの中で読む（envFiles）。
// iris 側の場所（Ollama など）は、ssh の逆向きの転送で、機器から届くようにする（forward）。
// 何を起こすか（Claude Code か何か）と、そのための準備は、プラグインが決める。

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { RemoteProgram, SshTools } from '../shared/plugin.ts';
import { IRIS_DEVICE_ID, type Device, type DeviceCheck } from '../shared/types.ts';
import { nowIso } from './util.ts';

/** 最初からある機器：iris 自身（docker ならその入れ物）。ここで動くセッションは SSH を通さない */
export function irisDevice(cfg: { defaultCwd: string }): Device {
  return {
    id: IRIS_DEVICE_ID,
    label: process.env.IRIS_HOST ? 'iris のコンテナ' : 'iris 自身',
    os: process.platform === 'win32' ? 'windows' : 'linux',
    host: 'localhost',
    user: '',
    defaultCwd: cfg.defaultCwd,
    note: 'iris が動作している環境（デフォルト）。iris の記録やアップロードしたファイルも参照できます',
    createdAt: '',
    builtin: true,
  };
}

/** 機器の名前に使える形 */
export const DEVICE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

// ---- SSH ----

const sshDir = (dataDir: string) => path.join(dataDir, 'ssh');
const keyFile = (dataDir: string) => path.join(sshDir(dataDir), 'id_ed25519');

function exec(cmd: string, args: string[], input?: string | Uint8Array, timeoutMs = 60_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && !stderr ? err.message : '')) });
    });
    child.stdin?.end(input ?? '');
  });
}

/** 作っている途中の鍵（同時に呼ばれても ssh-keygen を2回走らせない） */
const keyJobs = new Map<string, Promise<string>>();

/** iris の SSH 鍵。無ければ作る。戻り値は公開鍵（機器の authorized_keys に貼るもの） */
export function ensureKey(dataDir: string): Promise<string> {
  const key = keyFile(dataDir);
  let job = keyJobs.get(key);
  if (!job) {
    // 終わったら捨てる（あとで鍵が消されたときに、また確かめ直せるように）
    job = makeKey(dataDir, key).finally(() => keyJobs.delete(key));
    keyJobs.set(key, job);
  }
  return job;
}

async function makeKey(dataDir: string, key: string): Promise<string> {
  if (!fs.existsSync(key)) {
    fs.mkdirSync(sshDir(dataDir), { recursive: true, mode: 0o700 });
    const r = await exec('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'iris', '-q', '-f', key]);
    if (r.code !== 0) throw new Error(`SSH の鍵を作成できませんでした: ${r.stderr.trim()}`);
  }
  const pub = `${key}.pub`;
  if (!fs.existsSync(pub)) {
    // 秘密鍵だけ残っている（.pub が消えた・作る途中で切れた）ときは、秘密鍵から公開鍵を作り直す
    const r = await exec('ssh-keygen', ['-y', '-f', key]);
    const line = r.stdout.trim();
    if (r.code !== 0 || !line) throw new Error(`SSH の公開鍵を作成できませんでした: ${r.stderr.trim()}`);
    fs.writeFileSync(pub, `${line}\n`, { mode: 0o644 });
  }
  return fs.readFileSync(pub, 'utf8').trim();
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
    // ここから先はオプションとして読ませない（- で始まる名前が ssh のオプションに化けないように）
    '--',
    `${d.user}@${d.host}`,
  ];
}

/** Windows では PowerShell に渡す処理を、引用符や % に悩まないよう符号化して送る（既定のシェルが cmd でも PowerShell でも同じに動く） */
const ps = (script: string) => `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;

// ---- 引用 ----

/** sh の一重引用 */
export const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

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

/** cmd の特別な文字を、そのままプログラムに届くように逃がす（バッチファイルの中なので % は %% にする） */
const cmdEscape = (s: string) => s.replace(/%/g, '%%').replace(/[()!^"<>&|]/g, '^$&');

/** バッチファイルの set に入れる値（" は入れられないので落とす） */
const cmdValue = (s: string) => s.replace(/%/g, '%%').replace(/"/g, '');

// ---- 起こすためのスクリプト ----

type Launch = Pick<RemoteProgram, 'program' | 'fallbacks' | 'args' | 'env' | 'envFiles' | 'cwd'>;

/** プログラムが PATH に無い（名前だけ渡された）ときに、ホームからの場所を探すか */
const isBareName = (p: string) => !/[\\/]/.test(p);

function linuxScript(l: Launch): string {
  const lines = [
    '#!/bin/sh',
    // 読み込んだら消す（開いているので最後まで動く）
    'rm -f -- "$0"',
    ...Object.entries(l.envFiles ?? {}).map(([k, f]) => `if [ -s "$HOME/${f}" ]; then ${k}=$(cat "$HOME/${f}"); export ${k}; fi`),
    ...Object.entries(l.env).map(([k, v]) => `export ${k}=${sq(v)}`),
    `c=${sq(l.program)}`,
  ];
  if (isBareName(l.program))
    for (const f of l.fallbacks) lines.push(`if ! command -v "$c" >/dev/null 2>&1 && [ -x "$HOME/${f}" ]; then c="$HOME/${f}"; fi`);
  if (l.cwd) {
    const target = l.cwd === '~' ? '"$HOME"' : l.cwd.startsWith('~/') ? `"$HOME"/${sq(l.cwd.slice(2))}` : sq(l.cwd);
    lines.push(`cd -- ${target} || { echo "iris: no such directory: ${l.cwd.replace(/["$`\\]/g, '')}" >&2; exit 1; }`);
  }
  lines.push(`exec "$c" ${l.args.map(sq).join(' ')}`);
  return `${lines.join('\n')}\n`;
}

/** バッチファイルは行ごとに読まれるので、値に改行が入ると続きが別のコマンドとして動いてしまう。そういう値は断る */
function assertOneLine(l: Launch): void {
  const values = [l.program, l.cwd ?? '', ...l.args, ...Object.values(l.env), ...Object.values(l.envFiles ?? {})];
  if (values.some((v) => /[\r\n\0]/.test(v))) throw new Error('Windows のデバイスには、改行を含む値（作業ディレクトリ・引数・環境変数）を渡せません');
}

function windowsScript(l: Launch): string {
  assertOneLine(l);
  const winPath = (f: string) => f.replace(/\//g, '\\');
  const lines = [
    '@echo off',
    // 以降の行を UTF-8 として読む（作業フォルダの名前に日本語が入ることがある）
    'chcp 65001 >nul',
    'setlocal',
    ...Object.entries(l.envFiles ?? {}).map(
      ([k, f]) => `if exist "%USERPROFILE%\\${winPath(f)}" for /f "usebackq delims=" %%t in ("%USERPROFILE%\\${winPath(f)}") do set "${k}=%%t"`,
    ),
    ...Object.entries(l.env).map(([k, v]) => `set "${k}=${cmdValue(v)}"`),
    `set "C=${cmdValue(l.program)}"`,
  ];
  if (isBareName(l.program) && l.fallbacks.length) {
    // 最初に見つかったものを使う（Linux と同じ）。C を書き換えると次の行の where が場所付きの名前を探して失敗し、
    // 後ろの候補で上書きされてしまうので、見つかったものは IRIS_FOUND に置いて、最後に C へ移す
    lines.push('set "IRIS_FOUND="', 'where "%C%" >nul 2>nul && set "IRIS_FOUND=%C%"');
    for (const f of l.fallbacks) lines.push(`if not defined IRIS_FOUND if exist "%USERPROFILE%\\${winPath(f)}" set "IRIS_FOUND=%USERPROFILE%\\${winPath(f)}"`);
    lines.push('if defined IRIS_FOUND set "C=%IRIS_FOUND%"', 'set "IRIS_FOUND="');
  }
  if (l.cwd) {
    const dir = l.cwd === '~' ? '%USERPROFILE%' : l.cwd.startsWith('~\\') || l.cwd.startsWith('~/') ? `%USERPROFILE%\\${cmdValue(l.cwd.slice(2))}` : cmdValue(l.cwd);
    lines.push(`cd /d "${dir}" || (echo iris: no such directory 1>&2 & exit /b 1)`);
  }
  lines.push(`"%C%" ${l.args.map((a) => cmdEscape(winArg(a))).join(' ')}`, 'exit /b %ERRORLEVEL%');
  // バッチファイルは CRLF で
  return `${lines.join('\r\n')}\r\n`;
}

/** 起こすのに時間がかかる（スクリプトを置いてから起こす）ので、その間の入出力を受け止めておく入れ物 */
class RemoteProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  private child: ChildProcess | undefined;

  constructor(start: () => Promise<ChildProcess>, signal?: AbortSignal) {
    super();
    if (signal?.aborted) this.killed = true;
    else signal?.addEventListener('abort', () => this.kill('SIGTERM'), { once: true });
    start().then(
      (child) => {
        this.child = child;
        if (this.killed) child.kill('SIGTERM');
        // ssh が先に終わったあとに書くと EPIPE になる。受け皿が無いとプロセスごと落ちるので、ここで受ける（終わりは exit で伝わる）
        child.stdin!.on('error', () => {});
        this.stdin.pipe(child.stdin!);
        child.stdout!.pipe(this.stdout);
        child.on('error', (e) => this.emitError(e));
        child.on('exit', (code, sig) => {
          this.exitCode = code;
          this.signalCode = sig;
          this.emit('exit', code, sig);
        });
      },
      (e: Error) => {
        this.exitCode = 1;
        this.stdout.end();
        this.emitError(e);
        this.emit('exit', 1, null);
      },
    );
  }

  /** 'error' は聞き手がいないと投げられてプロセスごと落ちるので、いないときは記録だけにする */
  private emitError(e: Error): void {
    if (this.listenerCount('error')) this.emit('error', e);
    else console.error(`[iris] 機器の上の頭を起こせなかった: ${e.message}`);
  }

  kill(signal: NodeJS.Signals): boolean {
    this.killed = true;
    this.child?.kill(signal);
    return true;
  }
}

/** プラグインに渡す、機器の上でものを動かす道具 */
export function sshTools(dataDir: string): SshTools {
  const run: SshTools['run'] = (d, command, input, timeoutMs) => exec('ssh', [...sshArgs(dataDir, d), command], input, timeoutMs);

  /** 機器に、起こすためのスクリプトを置く */
  const upload = async (d: Device, name: string, body: string) => {
    const r =
      d.os === 'windows'
        ? await run(
            d,
            ps(
              `$d=Join-Path $env:USERPROFILE '.iris-run'; New-Item -ItemType Directory -Force $d | Out-Null; ` +
                // 前に置いて残ったもの（途中で切れたとき）を片づける
                `Get-ChildItem $d -Filter *.cmd | Where-Object { $_.LastWriteTime -lt (Get-Date).AddHours(-6) } | Remove-Item -ErrorAction SilentlyContinue; ` +
                `[IO.File]::WriteAllBytes((Join-Path $d '${name}'), [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))`,
            ),
            Buffer.from(body, 'utf8').toString('base64'),
          )
        : await run(d, `umask 077 && mkdir -p "$HOME/.iris-run" && find "$HOME/.iris-run" -type f -mmin +360 -delete 2>/dev/null; cat > "$HOME/.iris-run/${name}"`, body);
    if (r.code !== 0) throw new Error(`デバイス「${d.label}」に起動の準備を配置できませんでした: ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
  };

  return {
    run,
    ps,
    spawn(o) {
      const d = o.device;
      const env = { ...o.env };
      const extra: string[] = [];
      if (o.forward) {
        const u = new URL(o.forward.url);
        const port = o.forward.port ?? 20000 + crypto.randomInt(20000);
        extra.push('-o', 'ExitOnForwardFailure=yes', '-R', `127.0.0.1:${port}:${u.hostname}:${u.port || (u.protocol === 'https:' ? 443 : 80)}`);
        env[o.forward.env] = `http://127.0.0.1:${port}${u.pathname.replace(/\/$/, '')}`;
      }
      const launch: Launch = { program: o.program, fallbacks: o.fallbacks, args: o.args, env, envFiles: o.envFiles, cwd: o.cwd };
      const name = `${crypto.randomBytes(8).toString('hex')}.${d.os === 'windows' ? 'cmd' : 'sh'}`;
      const body = d.os === 'windows' ? windowsScript(launch) : linuxScript(launch);
      const command = d.os === 'windows' ? `cmd /d /c "%USERPROFILE%\\.iris-run\\${name}"` : `sh "$HOME/.iris-run/${name}"`;
      return new RemoteProcess(async () => {
        await upload(d, name, body);
        const child = spawn('ssh', [...sshArgs(dataDir, d, extra), command], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        child.stderr!.on('data', (b: Buffer) => o.onStderr?.(b.toString()));
        return child;
      }, o.signal);
    },
  };
}

/** つながるかを確かめる（頭ごとの様子は、プラグインがあとで足す） */
export async function checkConnection(dataDir: string, d: Device): Promise<DeviceCheck> {
  await ensureKey(dataDir);
  const at = nowIso();
  const command = d.os === 'windows' ? ps(`"os=" + [Environment]::OSVersion.VersionString`) : 'echo "os=$(uname -sr)"';
  const r = await sshTools(dataDir).run(d, command, undefined, 30_000);
  if (r.code !== 0 || !r.stdout.includes('os=')) {
    // 初めてつないだときの「known hosts に足した」は、失敗の理由ではないので落とす
    const err = (r.stderr || r.stdout)
      .split(/\r?\n/)
      .filter((l) => l.trim() && !/^Warning: Permanently added/.test(l))
      .join('\n')
      .trim();
    const hint = /Permission denied/i.test(err)
      ? '（iris の公開鍵がデバイスに登録されていません）'
      : /timed out|No route|refused|resolve/i.test(err)
        ? '（デバイスに届きません。ホスト名・ポート・SSH サーバーを確認してください）'
        : '';
    return { at, ok: false, message: `接続できませんでした${hint}: ${err.slice(0, 300)}` };
  }
  const os = r.stdout.match(/^os=(.*)$/m)?.[1]?.trim() ?? '';
  return { at, ok: true, message: `接続できました（${os}）` };
}

/** テスト用に、スクリプトの中身を外から見られるようにしておく */
export const __test = { linuxScript, windowsScript, winArg, cmdEscape };
