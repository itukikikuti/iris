// 以前の名前（allama）のデータを、iris の場所へ移す。
//   ~/.allama → ~/.iris（設定・記録・メインの専用フォルダごと）
// 窓（desktop/main.js）も起動の最初に同じことをする。どちらが先に動いても結果は同じ。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJsonFile } from '../shared/jsonfile.ts';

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

function lstatOrUndefined(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p);
  } catch {
    return undefined;
  }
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
      const all: Record<string, unknown> = JSON.parse(fs.readFileSync(secrets, 'utf8'));
      const token = all.claudeToken;
      if (typeof token === 'string' && token.trim()) {
        fs.mkdirSync(path.dirname(claudeToken), { recursive: true });
        fs.writeFileSync(claudeToken, token.trim(), { mode: 0o600 });
        console.log('[iris] Claude のトークンを、Claude プラグインの置き場所へ移した');
        // トークン以外のもの（音声通話の API キーなど）は残す。Claude のトークンだけなら、これまで通り名前を変えて残す
        delete all.claudeToken;
        if (Object.keys(all).length) writeJsonFile(secrets, all, { mode: 0o600 });
        else fs.renameSync(secrets, `${secrets}.migrated`);
      }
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
    // existsSync はリンクの先をたどるので、リンク自体があるかは lstat で見る。先が切れていても、新しい場所を指すリンクならそのまま
    // （新しい場所の側が切れていれば、Codex プラグインが読み込みのときに張り直す）
    const link = lstatOrUndefined(oldCodex);
    const want = path.relative(dataDir, newCodex);
    // （Windows の近道は読み返すと書き方が変わることがあるので、切れているときだけ張り直す）
    const differs = !!link?.isSymbolicLink() && path.resolve(dataDir, fs.readlinkSync(oldCodex)) !== path.resolve(newCodex);
    if (differs && (process.platform !== 'win32' || !fs.existsSync(oldCodex))) {
      fs.unlinkSync(oldCodex);
      fs.symlinkSync(want, oldCodex, process.platform === 'win32' ? 'junction' : 'dir');
      console.log('[iris] Codex の以前の置き場所のリンクを、新しい場所へ張り直した');
    } else if (!link && lstatOrUndefined(newCodex)) {
      fs.symlinkSync(want, oldCodex, process.platform === 'win32' ? 'junction' : 'dir');
    }
  } catch (e) {
    console.error(`[iris] Codex のログインを移せなかった: ${(e as Error).message}`);
  }
}
