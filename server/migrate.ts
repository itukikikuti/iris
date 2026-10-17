// 以前の名前（allama）のデータを、iris の場所へ移す。
//   ~/.allama → ~/.iris（設定・記録・メインの専用フォルダごと）
// 窓（desktop/main.js）も起動の最初に同じことをする。どちらが先に動いても結果は同じ。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOME_DIR = path.join(os.homedir(), '.iris');
export const LEGACY_HOME_DIR = path.join(os.homedir(), '.allama');

/**
 * ~/.allama があって ~/.iris が無ければ、丸ごと移す。
 * 移せなかったとき（使用中など）は、今回は ~/.allama をそのまま使う（データを置き去りにして空の所で始めないように）。
 * 戻り値は、今回使うデータの置き場所。
 */
export function moveLegacyHome(): string {
  if (fs.existsSync(HOME_DIR) || !fs.existsSync(LEGACY_HOME_DIR)) return HOME_DIR;
  try {
    fs.renameSync(LEGACY_HOME_DIR, HOME_DIR);
    console.log(`[iris] 以前のデータを移した: ${LEGACY_HOME_DIR} → ${HOME_DIR}`);
    return HOME_DIR;
  } catch (e) {
    console.error(`[iris] 以前のデータを移せなかったので、今回は ${LEGACY_HOME_DIR} を使う: ${(e as Error).message}`);
    return LEGACY_HOME_DIR;
  }
}

/** Claude Code がセッションの記録を置く場所 */
const claudeProjects = (): string => path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), 'projects');

/** 作業フォルダごとの記録の置き場所の名前（Claude Code と同じ決め方） */
const projectName = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-');

/**
 * セッションの作業フォルダが変わったときに、Claude Code の記録（<ID>.jsonl と <ID>/）を新しい作業フォルダの側へ写す。
 * Claude Code は作業フォルダごとに記録を分けて持つので、写さないと続きから再開できない。
 */
export function carrySessionRecord(sessionId: string, newCwd: string): boolean {
  const root = claudeProjects();
  const dest = path.join(root, projectName(newCwd));
  if (fs.existsSync(path.join(dest, `${sessionId}.jsonl`))) return true;
  let dirs: string[];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return false;
  }
  for (const d of dirs) {
    const file = path.join(root, d, `${sessionId}.jsonl`);
    if (!fs.existsSync(file)) continue;
    fs.mkdirSync(dest, { recursive: true });
    fs.copyFileSync(file, path.join(dest, `${sessionId}.jsonl`));
    const sub = path.join(root, d, sessionId);
    if (fs.existsSync(sub)) fs.cpSync(sub, path.join(dest, sessionId), { recursive: true });
    console.log(`[iris] セッションの記録を新しい作業フォルダの側へ写した: ${sessionId}`);
    return true;
  }
  return false;
}

/**
 * 頭をプラグインに分ける前のログインの置き場所から、プラグインの置き場所へ移す。
 *   Claude のトークン: <データ>/secrets.json の claudeToken → <データ>/plugins/claude/token
 *   Codex のログイン:  <データ>/.codex → <データ>/plugins/codex/codex-home
 */
export function moveLegacyLogins(dataDir: string): void {
  const secrets = path.join(dataDir, 'secrets.json');
  const claudeToken = path.join(dataDir, 'plugins', 'claude', 'token');
  try {
    if (fs.existsSync(secrets) && !fs.existsSync(claudeToken)) {
      const token = JSON.parse(fs.readFileSync(secrets, 'utf8')).claudeToken;
      if (typeof token === 'string' && token.trim()) {
        fs.mkdirSync(path.dirname(claudeToken), { recursive: true });
        fs.writeFileSync(claudeToken, token.trim(), { mode: 0o600 });
        console.log('[iris] Claude のトークンを、Claude プラグインの置き場所へ移した');
      }
      fs.rmSync(secrets, { force: true });
    }
  } catch (e) {
    console.error(`[iris] Claude のトークンを移せなかった: ${(e as Error).message}`);
  }
  const oldCodex = path.join(dataDir, '.codex');
  const newCodex = path.join(dataDir, 'plugins', 'codex', 'codex-home');
  try {
    if (fs.existsSync(oldCodex) && !fs.lstatSync(oldCodex).isSymbolicLink() && !fs.existsSync(newCodex)) {
      fs.mkdirSync(path.dirname(newCodex), { recursive: true });
      fs.renameSync(oldCodex, newCodex);
      console.log('[iris] Codex のログインを、Codex プラグインの置き場所へ移した');
    }
    // Codex は会話の記録の場所を、以前の置き場所のままで覚えている。以前の場所から新しい場所へつないでおく（続きから再開できるように）
    if (fs.existsSync(newCodex) && !fs.existsSync(oldCodex)) {
      fs.symlinkSync(path.relative(dataDir, newCodex), oldCodex, process.platform === 'win32' ? 'junction' : 'dir');
    }
  } catch (e) {
    console.error(`[iris] Codex のログインを移せなかった: ${(e as Error).message}`);
  }
}
