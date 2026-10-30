// 設定画面の「再起動」ボタンの前の確認。
// 壊れたまま再起動すると自分では直せなくなるので、確かめてから再起動する。

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { APP_DIR } from './config.ts';

function run(label: string, args: string[]): Promise<{ ok: boolean; log: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      args,
      { cwd: APP_DIR, windowsHide: true, timeout: 5 * 60_000, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const out = `${stdout}${stderr}`.trim();
        resolve({ ok: !err, log: err ? `✗ ${label}\n${out.slice(-4000)}` : `✓ ${label}` });
      },
    );
  });
}

/**
 * 組み上がった画面を、配っている web/dist と入れ替える。
 * 配っている所へ直接組むと、組んでいる間（中身を空にしてから書く）は画面が欠けるので、脇に組んでから名前の付け替えで入れ替える
 */
function swapDist(next: string): void {
  const dist = path.join(APP_DIR, 'web', 'dist');
  const old = path.join(APP_DIR, 'web', '.dist-old');
  fs.rmSync(old, { recursive: true, force: true });
  if (fs.existsSync(dist)) fs.renameSync(dist, old);
  fs.renameSync(next, dist);
  try {
    fs.rmSync(old, { recursive: true, force: true });
  } catch (e) {
    console.error(`[iris] 前の画面（${old}）を消せなかった: ${(e as Error).message}`);
  }
}

let checking: Promise<{ ok: boolean; log: string }> | undefined;

/** 型チェック・画面のビルド・読み込みの確認。どれかが失敗したら再起動しない。確かめている最中に呼ばれたら、同じ確認の結果を待つ */
export function checkBody(): Promise<{ ok: boolean; log: string }> {
  checking ??= runChecks().finally(() => {
    checking = undefined;
  });
  return checking;
}

async function runChecks(): Promise<{ ok: boolean; log: string }> {
  const next = path.join(APP_DIR, 'web', '.dist-next');
  const tsc = path.join(APP_DIR, 'node_modules', 'typescript', 'bin', 'tsc');
  const vite = path.join(APP_DIR, 'node_modules', 'vite', 'bin', 'vite.js');
  const steps: [string, string[]][] = [
    ['サーバーの型チェック', [tsc, '-p', 'tsconfig.json']],
    ['画面の型チェック', [tsc, '-p', 'web/tsconfig.json']],
    ['画面のビルド', [vite, 'build', '--config', 'web/vite.config.ts', '--outDir', next, '--emptyOutDir', '--logLevel', 'warn']],
    [
      'サーバーの読み込み',
      ['--no-warnings', '--input-type=module', '-e', "await import('./server/api.ts'); await import('./server/app.ts');"],
    ],
  ];
  const logs: string[] = [];
  try {
    for (const [label, args] of steps) {
      const r = await run(label, args);
      logs.push(r.log);
      if (!r.ok) return { ok: false, log: logs.join('\n') };
    }
    swapDist(next);
  } catch (e) {
    logs.push(`✗ 画面の入れ替え\n${(e as Error).message}`);
    return { ok: false, log: logs.join('\n') };
  } finally {
    fs.rmSync(next, { recursive: true, force: true });
  }
  return { ok: true, log: logs.join('\n') };
}

