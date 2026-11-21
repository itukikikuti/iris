// `codex app-server` と JSON-RPC（1行に1つの JSON）で話す。ターンを動かすのに使う（途中のメッセージを turn/steer で差し込めるので）。
// app-server の型は同梱していないので、使う欄だけ読む（codex app-server generate-ts で確かめた形）。

import { spawn } from 'node:child_process';
import readline from 'node:readline';
import type { ThreadItem } from '@openai/codex-sdk';

/** app-server の知らせ */
export interface Notice {
  method: string;
  params: any;
}

/** app-server（v2）の項目を、SDK（codex exec）の項目の形に直す（画面への直し方はその形を読む）。扱わない項目は undefined */
export function fromV2(it: any): ThreadItem | undefined {
  const status = (s: string) => (s === 'failed' || s === 'declined' ? 'failed' : s === 'inProgress' ? 'in_progress' : 'completed');
  switch (it?.type) {
    case 'agentMessage':
      return { id: it.id, type: 'agent_message', text: it.text ?? '' };
    case 'reasoning': {
      // 中身の無い考え（要約が出ないとき）は出さない
      const text = [...(it.summary ?? []), ...(it.content ?? [])].join('\n');
      return text ? { id: it.id, type: 'reasoning', text } : undefined;
    }
    case 'commandExecution':
      return { id: it.id, type: 'command_execution', command: it.command, aggregated_output: it.aggregatedOutput ?? '', exit_code: it.exitCode ?? undefined, status: status(it.status) } as ThreadItem;
    case 'fileChange':
      return { id: it.id, type: 'file_change', changes: (it.changes ?? []).map((c: any) => ({ path: c.path, kind: c.kind?.type })), status: status(it.status) } as ThreadItem;
    case 'mcpToolCall':
      return { id: it.id, type: 'mcp_tool_call', server: it.server, tool: it.tool, arguments: it.arguments, result: it.result ?? undefined, error: it.error ?? undefined, status: status(it.status) } as ThreadItem;
    case 'webSearch':
      return { id: it.id, type: 'web_search', query: it.query ?? '' };
  }
  return undefined;
}

/** app-server を1つ起こす。要求の答えは request の Promise で、知らせは notices で順に受ける */
export function appServer(cmd: string, args: string[], env: Record<string, string>, cwd: string, log: (text: string) => void) {
  const proc = spawn(cmd, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  // 子が先に終わったあとに書くと EPIPE になる。受け皿が無いとプロセスごと落ちる
  proc.stdin.on('error', () => {});
  proc.stderr.on('data', (b: Buffer) => log(b.toString()));
  let nextId = 1;
  const waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  const queue: Notice[] = [];
  let wake: (() => void) | undefined;
  let closed: Error | undefined;
  const send = (o: object) => {
    if (proc.stdin.writable) proc.stdin.write(`${JSON.stringify(o)}\n`);
  };
  const close = (e: Error) => {
    closed ??= e;
    for (const w of waiting.values()) w.reject(closed);
    waiting.clear();
    wake?.();
  };
  readline.createInterface({ input: proc.stdout }).on('line', (line) => {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return log(`${line}\n`);
    }
    if (msg.id !== undefined && msg.method) {
      // codex からの頼み（許可など）。確認なしで動かしているので来ないはずだが、来たら断って待たせない
      send({ id: msg.id, error: { code: -32601, message: 'iris は受け付けない' } });
    } else if (msg.id !== undefined) {
      const w = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (msg.error) w?.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
      else w?.resolve(msg.result);
    } else if (msg.method) {
      queue.push(msg);
      wake?.();
    }
  });
  proc.on('exit', (code, sig) => close(new Error(`codex app-server が終わりました（${sig ?? code}）`)));
  proc.on('error', close);
  return {
    proc,
    request: (method: string, params: object) =>
      new Promise<any>((resolve, reject) => {
        if (closed) return reject(closed);
        const id = nextId++;
        waiting.set(id, { resolve, reject });
        send({ id, method, params });
      }),
    notify: (method: string) => send({ method }),
    /** 次の知らせ。app-server が終わっていたら投げる */
    async next(): Promise<Notice> {
      for (;;) {
        const n = queue.shift();
        if (n) return n;
        if (closed) throw closed;
        await new Promise<void>((r) => (wake = r));
      }
    },
  };
}
