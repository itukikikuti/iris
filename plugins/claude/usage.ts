// 作ったセッションが答えを出し終えたあと、使い捨てで claude CLI を起こして `/usage` を覗き、利用枠の様子を取る。
// `/usage` は対話の中だけのコマンド（画面の無い実行では使えない）なので、claude setup-token（login.ts）と同じやり方で
// 擬似端末（script コマンド）の中で動かす。見終わったら、そのまま畳んで消す（会話は何も残さない）。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { IrisHost } from '../../shared/plugin.ts';
import type { UsageSnapshot } from '../../shared/types.ts';
import { bundledClaude } from './login.ts';

/** 端末の飾り（色・カーソル移動など）を落とす。login.ts と同じやり方 */
function plain(s: string): string {
  return s
    .replace(/\x1b\[\d*G/g, ' ')
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?>]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[78=>]/g, '')
    .replace(/\r/g, '');
}

/** 専用の置き場所（本物の設定とは分ける）。初めてのときだけ、面談（テーマ選び）とフォルダの信頼を素通りさせておく */
function bootstrap(cfgDir: string, cwd: string): void {
  const file = path.join(cfgDir, '.claude.json');
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // まだ無い
  }
  data.hasCompletedOnboarding = true;
  data.theme ??= 'dark';
  data.officialMarketplaceAutoInstallAttempted ??= true;
  const projects = (data.projects ??= {}) as Record<string, unknown>;
  projects[cwd] = { ...(projects[cwd] as object), hasTrustDialogAccepted: true };
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function parseUsage(text: string): UsageSnapshot | undefined {
  const session = /Current session.*?(\d{1,3})%\s*used.*?Resets\s+(.*?)(?=Current week|$)/is.exec(text);
  const week = /Current week.*?(\d{1,3})%\s*used.*?Resets\s+(.*?)(?=What's contributing|$)/is.exec(text);
  if (!session && !week) return undefined;
  return {
    at: new Date().toISOString(),
    session: session ? { percent: Number(session[1]), resetsAt: session[2].trim() } : undefined,
    week: week ? { percent: Number(week[1]), resetsAt: week[2].trim() } : undefined,
  };
}

const READY = /auto mode (on|off)/i;
const TRUST = /trust the files in this folder|Quick safety check/i;
const THEME = /Choose the text style/i;
const LOGIN = /Select login method/i;

async function run(host: IrisHost, token: string): Promise<UsageSnapshot | undefined> {
  const claudeBin = bundledClaude(host.appDir);
  if (!claudeBin || process.platform === 'win32' || !fs.existsSync('/usr/bin/script')) return undefined;

  const cfgDir = path.join(host.home, 'usage-check');
  fs.mkdirSync(path.join(cfgDir, 'cwd'), { recursive: true });
  const cwd = fs.realpathSync(path.join(cfgDir, 'cwd'));
  bootstrap(cfgDir, cwd);

  return new Promise((resolve) => {
    const child = spawn('script', ['-qc', claudeBin, '/dev/null'], {
      cwd,
      env: {
        ...process.env,
        CLAUDE_CODE_OAUTH_TOKEN: token,
        CLAUDE_CONFIG_DIR: cfgDir,
        // 使い捨てだと示す。本物の記録（セッションの会話）を残さない
        CLAUDE_CODE_CHILD_SESSION: '1',
        TERM: 'xterm-256color',
        COLUMNS: '220',
        LINES: '50',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let acc = '';
    let askedUsage = false;
    let actedTheme = false;
    let actedTrust = false;
    let settled = false;
    const finish = (snap: UsageSnapshot | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      resolve(snap);
    };
    const timer = setTimeout(() => finish(askedUsage ? parseUsage(plain(acc)) : undefined), 45_000);
    child.stdout.on('data', (d: Buffer) => {
      acc += d.toString('utf8');
      const text = plain(acc);
      if (!askedUsage) {
        if (LOGIN.test(text)) {
          console.log('[iris] 利用枠の確認：使い捨て用のログインがまだ済んでいない');
          finish(undefined);
          return;
        }
        if (THEME.test(text) && !actedTheme) {
          actedTheme = true;
          child.stdin.write('\r');
          return;
        }
        if (TRUST.test(text) && !actedTrust) {
          actedTrust = true;
          child.stdin.write('\x1b[B');
          setTimeout(() => child.stdin.write('\r'), 300);
          return;
        }
        if (READY.test(text)) {
          askedUsage = true;
          acc = '';
          // 「もう動かせる」の文字が出てすぐだと、まだ入力を受け付けていないことがある。少し待ってから打つ
          setTimeout(() => child.stdin.write('/usage\r'), 1500);
        }
        return;
      }
      const snap = parseUsage(text);
      if (snap?.session && snap?.week) finish(snap);
    });
    child.on('error', () => finish(undefined));
    // 子が先に終わったあとに書くと EPIPE になる。受け皿が無いとプロセスごと落ちる
    child.stdin.on('error', () => {});
    child.on('exit', () => finish(askedUsage ? parseUsage(plain(acc)) : undefined));
  });
}

/** トークンごとの、動いている確認 */
const inFlight = new Map<string, Promise<UsageSnapshot | undefined>>();
/** 確認の置き場所（usage-check）は1つなので、別のトークンの確認は前のが終わってから順に動かす */
let queue: Promise<unknown> = Promise.resolve();

/** 同じトークンで同時に何件呼ばれても、起こすのは1つだけ。別のトークンの結果を取り違えない */
export function checkUsage(host: IrisHost, token: string | undefined): Promise<UsageSnapshot | undefined> {
  if (!token) return Promise.resolve(undefined);
  let p = inFlight.get(token);
  if (!p) {
    p = queue
      .then(() => run(host, token))
      .catch((e) => {
        console.log(`[iris] 利用枠の確認に失敗: ${(e as Error).message}`);
        return undefined;
      })
      .finally(() => {
        inFlight.delete(token);
      });
    inFlight.set(token, p);
    queue = p;
  }
  return p;
}
