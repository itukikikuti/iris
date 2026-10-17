// メインセッションの送信の中継。
// メインセッションの Claude Code は、ANTHROPIC_BASE_URL をここへ向けて起動する。
// ここは届いた送信を本来の送り先（Anthropic、または Ollama）へそのまま転送し、返答もストリームのまま素通しする。
// 転送のついでに、送った中身（本文）だけを残す。記憶画面は、これを加工せずに見せる。
//   - 認証情報（ヘッダーの鍵・トークン）は残さない
//   - 本会話の送信と、題名づけなどの付随する送信を分けて残す

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type { RelayEntry, RelaySummary } from '../shared/types.ts';
import type { App } from './app.ts';
import { readJson, writeJsonAtomic } from './util.ts';

/** 付随する送信も含めて、最近のものをいくつ残すか */
const KEEP_RECENT = 40;

/** 残してよいヘッダー。鍵・トークン・クッキーの類は名前も値も残さない */
const SECRET_HEADER = /auth|key|token|secret|cookie|session-token|account/i;

/** ヘッダーを転送するときに外すもの（つなぎ方は中継が決め直す） */
const HOP_HEADERS = new Set(['host', 'connection', 'keep-alive', 'content-length', 'transfer-encoding', 'proxy-connection']);

/** メインの道具の名前の頭。本会話の送信には、これが道具として載っている */
export const MAIN_TOOL_PREFIX = 'mcp__iris__';

function decodeBody(buf: Buffer, encoding: string | undefined): string {
  try {
    if (encoding === 'gzip') return zlib.gunzipSync(buf).toString('utf8');
    if (encoding === 'br') return zlib.brotliDecompressSync(buf).toString('utf8');
    if (encoding === 'deflate') return zlib.inflateSync(buf).toString('utf8');
    // Codex は本文を zstd で縮めて送る
    if (encoding === 'zstd') return (zlib as any).zstdDecompressSync(buf).toString('utf8');
  } catch {
    // 読めなければそのまま
  }
  return buf.toString('utf8');
}

/** 本会話の送信か。題名づけなどの付随する送信には、メインの道具が載っていない（Codex は道具の名前の形が違うことがあるので、iris の start_session があるかでも見る） */
export function isMainConversation(body: any): boolean {
  const names: string[] = Array.isArray(body?.tools) ? body.tools.map((t: any) => String(t?.name ?? t?.function?.name ?? '')) : [];
  if (names.some((n) => n.startsWith(MAIN_TOOL_PREFIX) || (/iris/.test(n) && /start_session/.test(n)))) return true;
  // Codex は tools を送らず、約束（developer のメッセージ）を input の中に入れて送る。メインの約束には start_session が書いてある
  return Array.isArray(body?.input) && body.input.some((i: any) => i?.role === 'developer' && JSON.stringify(i.content ?? '').includes('start_session'));
}

/** Codex（ChatGPT のログイン）の本来の送り先 */
const CODEX_UPSTREAM = 'https://chatgpt.com/backend-api/codex';

/** 中継の道の頭。これで送り先を分ける（無ければ Claude Code：Anthropic か Ollama） */
export type RelayRoute = 'claude' | 'codex';

export class Relay {
  app: App;
  private server: http.Server | undefined;
  private port = 0;
  /** 中継の入り口の秘密の道。ほかのプログラムがたまたま叩いても転送しない */
  private secret = crypto.randomBytes(12).toString('hex');
  private dir: string;

  constructor(app: App) {
    this.app = app;
    this.dir = path.join(app.config.dataDir, 'relay');
  }

  start(): Promise<void> {
    fs.mkdirSync(path.join(this.dir, 'recent'), { recursive: true });
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this.handle(req, res));
      // Codex はまず WebSocket でつなごうとする（設定で切っても試す）。断れば普通の HTTP で送り直すので、中身を残せる HTTP の方に寄せる
      // 400 などで答えると Codex はそのターンをあきらめるが、つながらなかった（切られた）ときは HTTP で送り直す。なので黙って切る
      server.on('upgrade', (req, socket) => {
        if (process.env.IRIS_RELAY_DEBUG) console.log(`[iris] 中継: WebSocket を断った ${(req.url ?? '').replace(/^\/[0-9a-f]+/, '')}`);
        socket.destroy();
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        this.port = (server.address() as { port: number }).port;
        this.server = server;
        console.log(`[iris] メインの中継: 127.0.0.1:${this.port}`);
        resolve();
      });
    });
  }

  /** メインの送り先として渡す値。Claude Code は ANTHROPIC_BASE_URL、Codex は openai_base_url */
  baseUrl(route: RelayRoute = 'claude'): string {
    if (!this.server) throw new Error('中継がまだ起きていない');
    return `http://127.0.0.1:${this.port}/${this.secret}${route === 'codex' ? '/codex' : ''}`;
  }

  /** 本来の送り先。メインのモデルが Ollama なら Ollama、そうでなければ Anthropic（利用者が自分で別の所を指していればそこ） */
  private upstream(): string {
    const { config, store } = this.app;
    const main = store.main();
    const model = config.models.find((m) => m.id === main?.modelId) ?? config.models.find((m) => m.id === config.defaultModelId);
    const base = model?.ollama ? config.ollamaHost : process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';
    return (/^https?:\/\//.test(base) ? base : `http://${base}`).replace(/\/+$/, '');
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const prefix = `/${this.secret}`;
    const url = req.url ?? '/';
    if (!url.startsWith(`${prefix}/`) && url !== prefix) {
      res.writeHead(404).end();
      return;
    }
    let rest = url.slice(prefix.length) || '/';
    // Codex の道は、ChatGPT の Codex の送り先へ
    let upstream = this.upstream();
    if (rest === '/codex' || rest.startsWith('/codex/') || rest.startsWith('/codex?')) {
      upstream = CODEX_UPSTREAM;
      rest = rest.slice('/codex'.length) || '/';
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const target = new URL(upstream + rest);
      const headers: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(req.headers)) if (!HOP_HEADERS.has(k) && v !== undefined) headers[k] = v;
      headers['content-length'] = body.length;
      headers.host = target.host;

      const entry = this.record(req, rest, body);
      const lib = target.protocol === 'https:' ? https : http;
      const up = lib.request(target, { method: req.method, headers }, (ur) => {
        if (process.env.IRIS_RELAY_DEBUG) console.log(`[iris] 中継: ${req.method} ${target.origin}${target.pathname} → ${ur.statusCode}`);
        if (entry) this.finish(entry, ur.statusCode ?? 0);
        res.writeHead(ur.statusCode ?? 502, ur.headers);
        ur.pipe(res);
      });
      up.on('error', (e) => {
        if (entry) this.finish(entry, 502, e.message);
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `iris の中継が送り先に届かなかった: ${e.message}` } }));
      });
      // 受け手（Claude Code）が切ったら、送り先との間も切る
      res.on('close', () => {
        if (!res.writableFinished) up.destroy();
      });
      up.end(body);
    });
  }

  /** 送信の中身を残す。対象はモデルへの送信（Claude Code は /v1/messages、Codex は /responses）だけ */
  private record(req: http.IncomingMessage, rest: string, body: Buffer): RelayEntry | undefined {
    const p = rest.split('?')[0];
    if (req.method !== 'POST' || !/(\/v1\/messages|\/responses)$/.test(p)) return undefined;
    const raw = decodeBody(body, req.headers['content-encoding'] as string | undefined);
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    const safeHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (SECRET_HEADER.test(k) || HOP_HEADERS.has(k) || v === undefined) continue;
      safeHeaders[k] = Array.isArray(v) ? v.join(', ') : v;
    }
    const at = new Date().toISOString();
    const entry: RelayEntry = {
      id: `${at.replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`,
      at,
      path: p,
      main: isMainConversation(parsed),
      model: typeof parsed?.model === 'string' ? parsed.model : undefined,
      // Claude Code は messages、Codex は input に会話が入っている
      messages: Array.isArray(parsed?.messages) ? parsed.messages.length : Array.isArray(parsed?.input) ? parsed.input.length : undefined,
      bytes: body.length,
      headers: safeHeaders,
      body: raw,
    };
    this.save(entry);
    return entry;
  }

  private finish(entry: RelayEntry, status: number, error?: string): void {
    entry.status = status;
    if (error) entry.error = error;
    this.save(entry);
  }

  private save(entry: RelayEntry): void {
    try {
      writeJsonAtomic(path.join(this.dir, 'recent', `${entry.id}.json`), entry);
      if (entry.main) {
        writeJsonAtomic(path.join(this.dir, 'latest-main.json'), entry);
        this.app.emit({ type: 'relay', entry: summarize(entry) });
      }
      this.prune();
    } catch (e) {
      console.error('[iris] 中継の記録に失敗', e);
    }
  }

  private prune(): void {
    const dir = path.join(this.dir, 'recent');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
    for (const f of files.slice(0, Math.max(0, files.length - KEEP_RECENT))) fs.rmSync(path.join(dir, f), { force: true });
  }

  /** 本会話の最新の送信 */
  latestMain(): RelayEntry | undefined {
    return readJson<RelayEntry | undefined>(path.join(this.dir, 'latest-main.json'), undefined);
  }

  /** 最近の送信の一覧（付随する送信も含む。中身は付けない） */
  recent(): RelaySummary[] {
    const dir = path.join(this.dir, 'recent');
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().reverse();
    } catch {
      return [];
    }
    return files
      .map((f) => readJson<RelayEntry | undefined>(path.join(dir, f), undefined))
      .filter((e): e is RelayEntry => !!e)
      .map(summarize);
  }

  entry(id: string): RelayEntry | undefined {
    if (!/^[\w-]+$/.test(id)) return undefined;
    return readJson<RelayEntry | undefined>(path.join(this.dir, 'recent', `${id}.json`), undefined);
  }
}

function summarize({ body: _body, ...rest }: RelayEntry): RelaySummary {
  return rest;
}
