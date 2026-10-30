// JSON のファイルを読み書きする。本体（server/）とプラグイン（plugins/）の両方が使う。
//   読む … 無ければ既定の値。壊れていたら、そのファイルを <名前>.corrupt-<中身のハッシュ> に写して残してから既定の値（次の保存で上書きされても、元は残る。同じ中身は1回だけ写す）
//   書く … 一時ファイルに書いて fsync してから置き換える（途中で落ちても、前の中身か新しい中身のどちらかが残る）

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function readJsonFile<T>(file: string, fallback: T): T {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return fallback;
  }
  try {
    return JSON.parse(text) as T;
  } catch (e) {
    const keep = `${file}.corrupt-${crypto.createHash('sha1').update(text).digest('hex').slice(0, 10)}`;
    if (fs.existsSync(keep)) return fallback;
    try {
      fs.copyFileSync(file, keep);
    } catch {
      // 写せなくても、読めないことは伝える
    }
    console.error(`[iris] ${file} が壊れていて読めなかった（${(e as Error).message}）。元の中身は ${keep} に残した`);
    return fallback;
  }
}

export function writeJsonFile(file: string, data: unknown, opts: { mode?: number; trailingNewline?: boolean } = {}): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const fd = fs.openSync(tmp, 'w', opts.mode ?? 0o666);
  try {
    fs.writeSync(fd, `${JSON.stringify(data, null, 2)}${opts.trailingNewline ? '\n' : ''}`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}
