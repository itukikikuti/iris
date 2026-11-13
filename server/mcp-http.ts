// iris の道具と hook を、HTTP で出す入り口（127.0.0.1 だけで待つ）。
// 頭（Claude Code・Codex など）には、道具を MCP の設定（URL）で渡すので、ここで出す。
// Codex の hook は「外のコマンド」なので、そのコマンド（hook.mjs）がここへ問い合わせて答えをもらう。
// Claude Code の hook は HTTP の hook で、hook の入力をそのまま送ってきて、Claude Code の形の答えを待つ（ここで直す）。
//
//   POST /mcp/<鍵>        … そのターンの iris の道具（MCP、状態を持たない形）
//   POST /hook/<鍵>/<名>  … そのターンの hook（stop・toolUse）。中身は頭によらない形（HookBody）か、Claude Code の hook の入力
// 鍵はターンごとに作り、ターンが終わったら捨てる。鍵を知らないものは何もできない。

import crypto from 'node:crypto';
import http from 'node:http';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

export interface TurnEndpoints {
  /** そのターンの道具（呼ばれるたびに作る） */
  tools: () => McpServer;
  /** hook の名前 → 答え（reason があれば止める・断る。頭の形に直すのはコマンドの側） */
  hooks?: Record<string, (body: HookBody) => HookAnswer | Promise<HookAnswer>>;
}

/** hook に届く中身（stop は { stopHookActive }、toolUse は { tool, input }）。届いたままなので、どの欄も確かめてから使う */
export type HookBody = Record<string, unknown> | null;

/** hook の答え */
export interface HookAnswer {
  reason?: string;
}

/**
 * Claude Code の HTTP の hook（入力に hook_event_name がある）なら、頭によらない形に直したものと、答えを Claude Code の形に直す手を返す。
 * 止めない・断らないときは空の答え（Claude Code はそのまま続ける）
 */
function claudeHook(body: unknown): { body: HookBody; answer: (a: HookAnswer) => object } | undefined {
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : undefined;
  if (b?.hook_event_name === 'Stop') {
    return { body: { stopHookActive: !!b.stop_hook_active }, answer: (a) => (a.reason ? { decision: 'block', reason: a.reason } : {}) };
  }
  if (b?.hook_event_name === 'PreToolUse') {
    return {
      body: { tool: String(b.tool_name ?? ''), input: b.tool_input },
      answer: (a) => (a.reason ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: a.reason } } : {}),
    };
  }
  return undefined;
}

/** 本文の上限（道具の引数は大きめになることがあるので、ゆとりをもたせる） */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

/**
 * 本文を読む。上限を超えたら undefined（残りは読み捨てる。途中で止めて req を壊すと、413 の返事まで切れてしまうため）。
 * 読み切る前に切れたら失敗にする
 */
function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length'] ?? 0) > limit) {
      req.on('error', () => {});
      req.resume();
      resolve(undefined);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      if (over) return;
      size += c.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        resolve(undefined);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(over ? undefined : Buffer.concat(chunks)));
    req.on('error', reject);
    req.on('close', () => {
      if (!req.complete) reject(new Error('本文を読み切る前に切れた'));
    });
  });
}

export class McpHttp {
  private server: http.Server | undefined;
  private port = 0;
  private turns = new Map<string, TurnEndpoints>();

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        // 本文を読む途中で切れた（頭が止められた等）ときなども、プロセスごと落とさずに、その1件だけ失敗にする
        this.handle(req, res).catch((err: Error) => {
          console.error(`[iris] 道具・hook の入り口で失敗した: ${err.message}`);
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        this.port = (server.address() as { port: number }).port;
        this.server = server;
        resolve();
      });
    });
  }

  /** ターンの入り口を作る。戻り値の鍵で URL を作り、終わったら close で捨てる */
  open(e: TurnEndpoints): { key: string; mcpUrl: string; hookUrl: (name: string) => string; close: () => void } {
    const key = crypto.randomBytes(16).toString('hex');
    this.turns.set(key, e);
    const base = `http://127.0.0.1:${this.port}`;
    return {
      key,
      mcpUrl: `${base}/mcp/${key}`,
      hookUrl: (name) => `${base}/hook/${key}/${name}`,
      close: () => this.turns.delete(key),
    };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const m = (req.url ?? '').match(/^\/(mcp|hook)\/([0-9a-f]{32})(?:\/(\w+))?$/);
    const e = m ? this.turns.get(m[2]) : undefined;
    if (!m || !e) {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== 'POST') {
      // 状態を持たない形なので、受けるのは POST だけ
      res.writeHead(405).end();
      return;
    }
    const raw = await readBody(req, MAX_BODY_BYTES);
    if (!raw) {
      res.writeHead(413, { connection: 'close' }).end();
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(raw.toString('utf8') || '{}');
    } catch {
      res.writeHead(400).end();
      return;
    }

    if (m[1] === 'hook') {
      const fn = e.hooks?.[m[3] ?? ''];
      const claude = claudeHook(body);
      const out = fn
        ? await Promise.resolve(fn(claude ? claude.body : (body as HookBody))).catch((err: Error) => {
            console.error(`[iris] hook「${m[3]}」で失敗した: ${err.message}`);
            return {};
          })
        : {};
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(claude ? claude.answer(out ?? {}) : (out ?? {})));
      return;
    }

    const server = e.tools();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }
}
