// メインセッションとエージェントの専用フォルダ。メイン・エージェントが読み書きできるのは、それぞれのフォルダの中だけ。
// パスは、たどった先（シンボリックリンクの先も含めて）がフォルダの中にあるときだけ通す。

import fs from 'node:fs';
import path from 'node:path';
import type { SessionMeta } from '../shared/types.ts';
import type { Config } from './config.ts';
import { uploadsDir } from './uploads.ts';

export const mainDir = (cfg: Config): string => path.join(cfg.dataDir, 'main');

/** エージェントの専用フォルダ（名前がそのままフォルダ名） */
const teamDir = (cfg: Config, name: string): string => path.join(cfg.dataDir, 'teams', name);

/** メインかエージェントの専用フォルダ */
export const leadDir = (cfg: Config, s: Pick<SessionMeta, 'team'>): string => (s.team ? teamDir(cfg, s.team) : mainDir(cfg));

/** エージェントの名前を確かめて、前後の空白を落とした形にする。フォルダ名になるので、区切り・隠しフォルダになる名前や、Windows で作れない名前は断る */
export function checkTeamName(raw: unknown): string {
  const name = String(raw ?? '').trim();
  if (!name) throw new Error('名前を入力してください');
  if ([...name].length > 40) throw new Error('名前は 40 文字までにしてください');
  // eslint-disable-next-line no-control-regex
  if (/[/\\:*?"<>|\u0000-\u001f\u007f]/.test(name)) throw new Error('名前に / \\ : * ? " < > | や制御文字は使えません');
  if (name.startsWith('.') || name.endsWith('.')) throw new Error('名前の先頭と末尾に . は使えません');
  return name;
}

/** p が root の中（root そのものも含む）か。どちらも絶対パスで、リンクはたどらずに比べる */
export const inside = (root: string, p: string): boolean => {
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

/**
 * 添付の預かり所（uploads）の中にある、いまあるファイルか。メイン・エージェントが添付を Read で見るときだけ使う。
 * 実体（リンクの先・.. をたどった先）が預かり所の実体の中にあるときだけ通す
 */
export function isUploadFile(cfg: Config, root: string, p: string): boolean {
  const raw = p.trim();
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) return false;
  try {
    const real = fs.realpathSync(path.resolve(root, raw));
    const realUploads = fs.realpathSync(uploadsDir(cfg));
    return real !== realUploads && inside(realUploads, real) && fs.statSync(real).isFile();
  } catch {
    return false;
  }
}

/** フォルダの中の相対パス（区切りは /）。実体の書き方で渡されたパスは、実体のフォルダから数える */
export const relInside = (root: string, p: string): string => {
  const rel = inside(root, p) ? path.relative(root, p) : path.relative(fs.realpathSync(root), p);
  return rel.split(path.sep).join('/');
};
