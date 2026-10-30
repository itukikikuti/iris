// Claude のアカウント（Orca と同じ形）。
//   - アカウントごとに専用のフォルダを持ち、Claude Code を起こすときに CLAUDE_CONFIG_DIR をそこへ向ける
//   - ログインの種類は2つ
//       oauth … 画面から `claude auth login` でログインしたもの。ログインは Claude Code がフォルダに書き、期限が来ると自分で更新する
//       token … `claude setup-token` で作った長期のトークンを貼ったもの。機器に配れるのはこれだけ（更新しないので、複数の機械で使っても壊れない）
//   - 会話の記録など（projects・todos など）は、アカウントの間で共有する（元の置き場所へのリンク）。
//     アカウントを替えても、同じ会話を続けられる
//   - 使用量は、oauth はそのアカウントのログインで Anthropic の使用量の口に聞く。token は `/usage` を覗く（usage.ts）

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccountStore, linkInto, type AccountMeta } from '../../shared/accounts.ts';
import type { IrisHost } from '../../shared/plugin.ts';
import type { UsageSnapshot, UsageWindow } from '../../shared/types.ts';
import { checkUsage as checkUsageProbe } from './usage.ts';

export const store = (host: IrisHost) => new AccountStore(host.home);

/** アカウントのフォルダの中の、Claude Code の置き場所（CLAUDE_CONFIG_DIR） */
export const configDir = (host: IrisHost, id: string) => path.join(store(host).dir(id), 'config');
const tokenFile = (host: IrisHost, id: string) => path.join(store(host).dir(id), 'token');

export function readToken(host: IrisHost, id: string): string | undefined {
  try {
    return fs.readFileSync(tokenFile(host, id), 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

/** 共有する元の置き場所（iris が Claude Code に普段使わせている所。docker では ~/.iris/.claude） */
const baseConfigDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

/** アカウントの間で共有する、会話の記録などのフォルダ（Orca と同じもの。`sessions` は動いている Claude Code の目録なので分ける） */
const SHARED_DIRS = ['projects', 'session-env', 'file-history', 'shell-snapshots', 'todos', 'paste-cache', 'tasks', 'plans', 'transcripts'];
/** 利用者の設定のうち、元の置き場所にあれば共有するフォルダ */
const SHARED_SETTING_DIRS = ['skills', 'agents', 'commands', 'plugins'];
/** 利用者の設定のうち、元の置き場所にあれば写すファイル（リンクだと、書き換えの保存でリンクが切れるので写す） */
const COPIED_FILES = ['settings.json', 'CLAUDE.md'];

/** アカウントのフォルダを、共有するものにつないでおく（起こすたびに呼ぶ） */
export function prepareProfile(dir: string): void {
  const base = baseConfigDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (path.resolve(base) === path.resolve(dir)) return;
  for (const d of SHARED_DIRS) {
    fs.mkdirSync(path.join(base, d), { recursive: true });
    linkInto(path.join(base, d), path.join(dir, d));
  }
  for (const d of SHARED_SETTING_DIRS) if (fs.existsSync(path.join(base, d))) linkInto(path.join(base, d), path.join(dir, d));
  for (const f of COPIED_FILES) {
    const from = path.join(base, f);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dir, f));
  }
}

/** ログインに関わる環境変数（アカウントのフォルダだけで決まるように、外から来たものは外す） */
const AUTH_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];

/** そのアカウントで Claude Code を起こすときの環境変数（アカウントが無ければ、ログインに関わるものを外すだけ） */
export function accountEnv(host: IrisHost, base: Record<string, string>, acc: AccountMeta | undefined): Record<string, string> {
  const env = { ...base };
  for (const k of AUTH_ENV) delete env[k];
  if (!acc) return env;
  const dir = configDir(host, acc.id);
  prepareProfile(dir);
  env.CLAUDE_CONFIG_DIR = dir;
  if (acc.kind === 'token') {
    const token = readToken(host, acc.id);
    if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token;
  }
  return env;
}

/**
 * 前の形（プラグインの置き場所に token が1つ）を、トークンのアカウント1つに移す。
 * 元の token は消さずに残し、移したことを token.migrated に書いておく（二度移さないため）。
 * 前の形のコードで起こし直しても、ログインがそのまま使えるように
 */
export function migrateLegacyToken(host: IrisHost): void {
  const legacy = path.join(host.home, 'token');
  const marker = path.join(host.home, 'token.migrated');
  if (!fs.existsSync(legacy) || fs.existsSync(marker)) return;
  const s = store(host);
  const token = fs.readFileSync(legacy, 'utf8').trim();
  if (token) {
    const { id } = s.reserve();
    fs.writeFileSync(tokenFile(host, id), token, { mode: 0o600 });
    s.add({ id, label: 'トークン', kind: 'token' });
    fs.writeFileSync(marker, `${id}\n`, { mode: 0o600 });
    console.log('[iris] Claude のトークンを、アカウント1つに移した');
  }
}

/** トークンを貼って、トークンのアカウントを足す */
export function addTokenAccount(host: IrisHost, token: string): AccountMeta {
  const s = store(host);
  const { id } = s.reserve();
  fs.writeFileSync(tokenFile(host, id), token, { mode: 0o600 });
  return s.add({ id, label: `トークン（${token.slice(-4)}）`, kind: 'token' });
}

// ---- 使用量 ----

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

/** 時刻を、画面に出す短い文字にする（今日なら時刻だけ） */
function resetText(at: string | number | undefined): string {
  if (at === undefined || at === null || at === '') return '?';
  const d = new Date(typeof at === 'number' ? (at < 1e12 ? at * 1000 : at) : at);
  if (Number.isNaN(d.getTime())) return String(at);
  const hm = d.toLocaleTimeString('ja-JP', { hour: 'numeric', minute: '2-digit', hour12: false });
  return d.getTime() - Date.now() < 20 * 3600_000 ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

function toWindow(raw: any, label: string): UsageWindow | undefined {
  if (!raw || typeof raw.utilization !== 'number') return undefined;
  return { percent: Math.round(raw.utilization), resetsAt: resetText(raw.resets_at), label };
}

/** oauth のアカウントの使用量。そのアカウントのログイン（Claude Code が書いたもの）で使用量の口に聞く */
async function oauthUsage(host: IrisHost, id: string): Promise<UsageSnapshot> {
  let token: string | undefined;
  try {
    const cred = JSON.parse(fs.readFileSync(path.join(configDir(host, id), '.credentials.json'), 'utf8'));
    token = cred?.claudeAiOauth?.accessToken;
  } catch {
    // 無ければ下で断る
  }
  if (!token) throw new Error('ログイン情報が見つかりません（ログインし直してください）');
  const res = await fetch(USAGE_URL, {
    headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
    signal: AbortSignal.timeout(20_000),
  });
  // 期限が切れていても、Claude Code はこのアカウントで次に動いたときに自分で更新する
  if (res.status === 401) throw new Error('ログインの期限が切れています（このアカウントで一度実行すると復旧します）');
  if (!res.ok) throw new Error(`使用量を取得できませんでした（HTTP ${res.status}）`);
  const j: any = await res.json();
  return { at: new Date().toISOString(), session: toWindow(j.five_hour, '5時間枠'), week: toWindow(j.seven_day, '週間枠') };
}

/** そのアカウントの使用量を覗き、アカウントに残す */
export async function refreshAccountUsage(host: IrisHost, id: string): Promise<UsageSnapshot | undefined> {
  const s = store(host);
  const acc = s.get(id);
  if (!acc) return undefined;
  try {
    const usage = acc.kind === 'token' ? await checkUsageProbe(host, readToken(host, id)) : await oauthUsage(host, id);
    if (usage) s.update(id, { usage, usageError: undefined });
    return usage ?? undefined;
  } catch (e) {
    s.update(id, { usageError: (e as Error).message });
    return undefined;
  }
}
