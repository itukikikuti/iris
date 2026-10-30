// メインセッションの専用フォルダ。メインが読み書きできるのは、この中だけ。
// パスは、たどった先（シンボリックリンクの先も含めて）がフォルダの中にあるときだけ通す。

import fs from 'node:fs';
import path from 'node:path';
import type { FolderEntry } from '../shared/types.ts';
import type { Config } from './config.ts';

/** 一覧で返す最大の件数 */
const LIST_LIMIT = 2000;

export const mainDir = (cfg: Config): string => path.join(cfg.dataDir, 'main');

const inside = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** 専用フォルダの中のパスに直す。外を指していたら投げる */
export function resolveInside(root: string, p: string | undefined): string {
  fs.mkdirSync(root, { recursive: true });
  const realRoot = fs.realpathSync(root);
  const raw = (p ?? '').trim();
  const target = path.resolve(realRoot, raw);
  if (!inside(realRoot, target)) throw new Error(`ワークスペースの外は扱えません: ${raw}`);
  // 存在するいちばん近い所までたどり、リンクの先も中にあるか確かめる
  let probe = target;
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  if (!inside(realRoot, fs.realpathSync(probe))) throw new Error(`ワークスペースの外は扱えません: ${raw}`);
  return target;
}

/** フォルダの中の相対パス（区切りは /） */
export const relInside = (root: string, p: string): string =>
  path.relative(fs.realpathSync(root), p).split(path.sep).join('/');

/** 専用フォルダの中身を、下の階層まで並べる */
export function listFolder(root: string, sub = ''): FolderEntry[] {
  const base = resolveInside(root, sub);
  const out: FolderEntry[] = [];
  const walk = (dir: string) => {
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    names.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const d of names) {
      if (out.length >= LIST_LIMIT) return;
      const full = path.join(dir, d.name);
      let st: fs.Stats;
      try {
        st = fs.statSync(full);
      } catch {
        continue;
      }
      out.push({ path: relInside(root, full), dir: st.isDirectory(), size: st.size, mtime: st.mtime.toISOString() });
      if (st.isDirectory()) walk(full);
    }
  };
  if (fs.existsSync(base) && fs.statSync(base).isDirectory()) walk(base);
  return out;
}
