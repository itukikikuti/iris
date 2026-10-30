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
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) throw new Error(`専用フォルダの外は扱えない: ${raw}`);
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
      if (st.isSymbolicLink() && !fs.existsSync(probe)) throw new Error(`専用フォルダの中の切れたリンクは扱えない: ${raw}`);
      break;
    }
    const up = path.dirname(probe);
    if (up === probe) throw new Error(`専用フォルダの外は扱えない: ${raw}`);
    probe = up;
  }
  if (!inside(realRoot, fs.realpathSync(probe))) throw new Error(`専用フォルダの外は扱えない: ${raw}`);
  return target;
}

/** フォルダの中の相対パス（区切りは /）。実体の書き方で渡されたパスは、実体のフォルダから数える */
export const relInside = (root: string, p: string): string => {
  const rel = inside(root, p) ? path.relative(root, p) : path.relative(fs.realpathSync(root), p);
  return rel.split(path.sep).join('/');
};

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
