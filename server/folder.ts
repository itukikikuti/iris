// メインセッションの専用フォルダ。メインが読み書きできるのは、この中だけ。
// パスは、たどった先（シンボリックリンクの先も含めて）がフォルダの中にあるときだけ通す。

import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.ts';

export const mainDir = (cfg: Config): string => path.join(cfg.dataDir, 'main');

const inside = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/**
 * 専用フォルダの中のパスに直す。外を指していたら投げる。
 * 存在するいちばん近い所までたどり、その実体（リンクの先）がフォルダの実体の中にあるか確かめる。
 * データの置き場所の途中にリンクがあっても、リンクを通した書き方・実体の書き方のどちらでも通る。
 * 先が無いリンク（切れたリンク）を通るものは、書いたときにどこへ行くか確かめられないので断る。
 * ~ で始まるものは、道具の側でホームに直されるので断る
 */
export function resolveInside(root: string, p: string | undefined): string {
  fs.mkdirSync(root, { recursive: true });
  const realRoot = fs.realpathSync(root);
  const raw = (p ?? '').trim();
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) throw new Error(`ワークスペースの外は扱えません: ${raw}`);
  const target = path.resolve(root, raw);
  let probe = target;
  for (;;) {
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(probe);
    } catch {
      // まだ無い
    }
    if (st) {
      if (st.isSymbolicLink() && !fs.existsSync(probe)) throw new Error(`ワークスペース内の切れたリンクは扱えません: ${raw}`);
      break;
    }
    const up = path.dirname(probe);
    if (up === probe) throw new Error(`ワークスペースの外は扱えません: ${raw}`);
    probe = up;
  }
  if (!inside(realRoot, fs.realpathSync(probe))) throw new Error(`ワークスペースの外は扱えません: ${raw}`);
  return target;
}

/** フォルダの中の相対パス（区切りは /）。実体の書き方で渡されたパスは、実体のフォルダから数える */
export const relInside = (root: string, p: string): string => {
  const rel = inside(root, p) ? path.relative(root, p) : path.relative(fs.realpathSync(root), p);
  return rel.split(path.sep).join('/');
};
