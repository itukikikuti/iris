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
