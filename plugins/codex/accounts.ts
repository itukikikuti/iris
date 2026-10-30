// Codex のアカウント（Orca と同じ形）。
//   - アカウントごとに専用の CODEX_HOME を持ち、Codex を起こすときにそこへ向ける。ログインは `codex login --device-auth`（login.ts）
//   - 会話の記録（sessions・archived_sessions）は、アカウントの間で共有する（共有の置き場所へのリンク）。
//     アカウントを替えても、同じ会話を続けられる
//   - 使用量は、そのアカウントの CODEX_HOME で app-server に聞く（usage.ts）

import fs from 'node:fs';
import path from 'node:path';
import { AccountStore, jwtClaims, linkInto, symlinkDir, type AccountMeta } from '../../shared/accounts.ts';
import type { IrisHost } from '../../shared/plugin.ts';

export const store = (host: IrisHost) => new AccountStore(host.home);

/** そのアカウントの CODEX_HOME */
export const homeOf = (host: IrisHost, id: string) => path.join(store(host).dir(id), 'codex-home');

/** アカウントの間で共有する、会話の記録の置き場所 */
const SHARED = ['sessions', 'archived_sessions'];
const sharedDir = (host: IrisHost, name: string) => path.join(host.home, 'shared', name);

/** アカウントの CODEX_HOME を用意し、会話の記録を共有の置き場所につなぐ（起こすたびに呼ぶ） */
export function prepareHome(host: IrisHost, home: string): string {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  for (const name of SHARED) {
    fs.mkdirSync(sharedDir(host, name), { recursive: true });
    linkInto(sharedDir(host, name), path.join(home, name));
  }
  return home;
}

/** 使うアカウントの CODEX_HOME（アカウントが無ければ、空の置き場所。ログインしていないと言われる） */
export function activeHome(host: IrisHost): string {
  const acc = store(host).active();
  return prepareHome(host, acc ? homeOf(host, acc.id) : path.join(host.home, 'no-account'));
}

/** ログイン（auth.json）から、画面に出す名前と契約の種類を取る */
export function describeLogin(home: string): { label: string; detail?: string } {
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(home, 'auth.json'), 'utf8'));
    const claims = jwtClaims<{ email: string; 'https://api.openai.com/auth': { chatgpt_plan_type?: unknown } }>(auth?.tokens?.id_token);
    const plan = claims['https://api.openai.com/auth']?.chatgpt_plan_type;
    return { label: claims.email ?? 'ChatGPT', detail: plan ? String(plan) : undefined };
  } catch {
    return { label: 'ChatGPT' };
  }
}

/** フォルダの中身を、別のフォルダへ移す（同じ名前があれば残す） */
function moveContents(from: string, to: string): void {
  if (!fs.existsSync(from) || fs.lstatSync(from).isSymbolicLink()) return;
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    const src = path.join(from, name);
    const dest = path.join(to, name);
    if (!fs.existsSync(dest)) fs.renameSync(src, dest);
    else if (fs.statSync(src).isDirectory() && fs.statSync(dest).isDirectory()) moveContents(src, dest);
  }
  fs.rmSync(from, { recursive: true, force: true });
}

/** 前の形の codex-home の場所（今はアカウントのフォルダへのリンク） */
const legacyHome = (host: IrisHost) => path.join(host.home, 'codex-home');

/**
 * 前の形（プラグインの置き場所に codex-home が1つ）を、アカウント1つに移す。
 * Codex は会話の記録の場所を前の場所のまま覚えているので、前の場所から新しい場所へリンクを残す。
 * 前の場所から動かしたらすぐ登録する（途中で失敗しても、ログインが登録されないまま宙に浮かないように）
 */
export function migrateLegacyHome(host: IrisHost): AccountMeta | undefined {
  const legacy = legacyHome(host);
  if (!fs.existsSync(legacy) || fs.lstatSync(legacy).isSymbolicLink() || store(host).list().length) return undefined;
  if (!fs.existsSync(path.join(legacy, 'auth.json'))) return undefined;
  const s = store(host);
  const { id } = s.reserve();
  const home = homeOf(host, id);
  fs.rmSync(home, { recursive: true, force: true });
  fs.renameSync(legacy, home);
  const meta = s.add({ id, kind: 'chatgpt', ...describeLogin(home) });
  for (const name of SHARED) moveContents(path.join(home, name), sharedDir(host, name));
  prepareHome(host, home);
  symlinkDir(home, legacy);
  console.log('[iris] Codex のログインを、アカウント1つに移した');
  return meta;
}

/**
 * 前の場所のリンクを、生きているアカウントへ向け直す。
 * 指していたアカウントが消された・絶対パスで張っていてずれた、などで切れたままにならないように（起動とアカウントを消したあとに呼ぶ）。
 * 会話の記録は共有なので、どのアカウントへ向けても同じ記録が見える。アカウントが無ければリンクを外す
 */
export function repairLegacyLink(host: IrisHost): void {
  const legacy = legacyHome(host);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(legacy);
  } catch {
    return;
  }
  if (!st.isSymbolicLink()) return;
  const cur = fs.readlinkSync(legacy);
  const alive = fs.existsSync(legacy);
  if (alive && (process.platform === 'win32' || !path.isAbsolute(cur))) return;
  const acc = store(host).active();
  const target = alive ? path.resolve(path.dirname(legacy), cur) : acc ? homeOf(host, acc.id) : undefined;
  fs.unlinkSync(legacy);
  if (target && fs.existsSync(target)) symlinkDir(target, legacy);
  console.log(`[iris] Codex の前の場所のリンクを${target ? '張り直した' : '外した（アカウントが無い）'}`);
}
