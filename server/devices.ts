// 登録したデバイス（SSH）の道具。セッション（CLI）はいつも iris の側で動き、デバイスには SSH で入って作業する。
// ここでは iris の SSH 鍵と、つながるかの確かめと、セッションに伝える ssh のコマンドを受け持つ。

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Device, DeviceCheck } from '../shared/types.ts';
import { nowIso } from './util.ts';

/** デバイスの名前に使える形 */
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

/** ssh の接続のオプション（iris の鍵だけを使い、つながらなければ早めにあきらめる）。scp にもそのまま渡せる */
function sshOptions(dataDir: string): string[] {
  return [
    '-i', keyFile(dataDir),
    '-o', 'IdentitiesOnly=yes',
    '-o', `UserKnownHostsFile=${path.join(sshDir(dataDir), 'known_hosts')}`,
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=10',
  ];
}

function sshArgs(dataDir: string, d: Device): string[] {
  return [
    '-F', 'none',
    ...sshOptions(dataDir),
    '-p', String(d.port || 22),
    // ここから先はオプションとして読ませない（- で始まる名前が ssh のオプションに化けないように）
    '--',
    `${d.user}@${d.host}`,
  ];
}

/** sh の一重引用（空白などを含むときだけ） */
const sq = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** セッションに伝える、そのデバイスに入る ssh のコマンド（鍵の場所は書くが、中身は書かない） */
export function sshCommand(dataDir: string, d: Device): string {
  return ['ssh', ...sshOptions(dataDir), ...(d.port && d.port !== 22 ? ['-p', String(d.port)] : []), `${d.user}@${d.host}`].map(sq).join(' ');
}

/** Windows では PowerShell に渡す処理を、引用符や % に悩まないよう符号化して送る（既定のシェルが cmd でも PowerShell でも同じに動く） */
const ps = (script: string) => `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;

/** SSH でつながるかを確かめる（簡単なコマンドを1つ動かし、OS の版を返してもらう） */
export async function checkConnection(dataDir: string, d: Device): Promise<DeviceCheck> {
  await ensureKey(dataDir);
  const at = nowIso();
  const command = d.os === 'windows' ? ps(`"os=" + [Environment]::OSVersion.VersionString`) : 'echo "os=$(uname -sr)"';
  const r = await exec('ssh', [...sshArgs(dataDir, d), command], undefined, 30_000);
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
