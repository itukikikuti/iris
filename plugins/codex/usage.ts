// Codex の利用枠。`codex app-server` に account/rateLimits/read を聞く（ログインしている Codex のアカウントの値）。

import { spawn } from 'node:child_process';
import type { UsageSnapshot, UsageWindow } from '../../shared/types.ts';
import { clockText } from '../../shared/term.ts';

type RawWindow = { usedPercent?: number; windowDurationMins?: number | null; resetsAt?: number | null };

function labelOf(mins: number | null | undefined): string | undefined {
  if (!mins) return undefined;
  if (mins < 60 * 24) return `${Math.round(mins / 60)}時間枠`;
  if (mins === 7 * 24 * 60) return '週間枠';
  if (mins >= 28 * 24 * 60 && mins <= 31 * 24 * 60) return '月間枠';
  return `${Math.round(mins / (24 * 60))}日枠`;
}

function resetText(sec: number | null | undefined): string {
  if (!sec) return '?';
  const d = new Date(sec * 1000);
  return clockText(d);
}

function toWindow(w: RawWindow | null | undefined): UsageWindow | undefined {
  if (!w || typeof w.usedPercent !== 'number') return undefined;
  return { percent: Math.round(w.usedPercent), resetsAt: resetText(w.resetsAt), label: labelOf(w.windowDurationMins) };
}

/** 利用枠と、そのとき分かった契約の種類（rateLimits.planType。無ければ undefined） */
export interface UsageProbe {
  snap: UsageSnapshot | undefined;
  plan: string | undefined;
}

export function checkUsage(codexJs: string, env: NodeJS.ProcessEnv): Promise<UsageProbe> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [codexJs, 'app-server'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    let buf = '';
    let settled = false;
    const finish = (result: UsageProbe) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      resolve(result);
    };
    const timer = setTimeout(() => finish({ snap: undefined, plan: undefined }), 30_000);
    const send = (o: object) => child.stdin.write(JSON.stringify(o) + '\n');
    child.stdout.on('data', (d: Buffer) => {
      buf += d.toString('utf8');
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read' });
        } else if (msg.id === 2) {
          const r = msg.result?.rateLimits;
          const session = toWindow(r?.primary);
          const week = toWindow(r?.secondary);
          const plan = typeof r?.planType === 'string' ? r.planType : undefined;
          finish({ snap: session || week ? { at: new Date().toISOString(), session, week } : undefined, plan });
        }
      }
    });
    child.on('error', () => finish({ snap: undefined, plan: undefined }));
    // 子が先に終わったあとに書くと EPIPE になる。受け皿が無いとプロセスごと落ちる
    child.stdin.on('error', () => {});
    child.on('exit', () => finish({ snap: undefined, plan: undefined }));
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'iris', version: '1' } } });
  });
}
