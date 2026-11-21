// セッションの記録（ターンごとのファイル）の読み書きと、テキストへの変換

import fs from 'node:fs';
import path from 'node:path';
import type { HeadEvent, SessionMeta, TurnData, TurnInput } from '../shared/types.ts';
import { readJsonFile } from '../shared/jsonfile.ts';
import { truncate } from './util.ts';

export type TurnFileKind = 'in.json' | 'out.jsonl' | 'err.txt';

export function sessionDir(dataDir: string, id: string): string {
  return path.join(dataDir, 'sessions', id);
}

export function turnFile(dataDir: string, id: string, turn: number, kind: TurnFileKind): string {
  return path.join(sessionDir(dataDir, id), `turn-${String(turn).padStart(4, '0')}.${kind}`);
}

function parseJsonLines<T = unknown>(text: string): T[] {
  const out: T[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // 書き込み途中の行などは読み飛ばす
    }
  }
  return out;
}

export function readTurn(dataDir: string, id: string, turn: number): TurnData {
  const input = readJsonFile<TurnInput>(turnFile(dataDir, id, turn, 'in.json'), {
    text: '',
    source: 'user',
    at: '',
  });
  let events: HeadEvent[] = [];
  try {
    events = parseJsonLines<HeadEvent>(fs.readFileSync(turnFile(dataDir, id, turn, 'out.jsonl'), 'utf8')).filter(
      (ev) => !(ev.type === 'system' && ev.subtype === 'thinking_tokens'),
    );
  } catch {
    // まだ出力が無い
  }
  return { turn, input, events };
}

export function readTurns(dataDir: string, meta: SessionMeta, fromTurn = 1): TurnData[] {
  const turns: TurnData[] = [];
  for (let t = Math.max(1, fromTurn); t <= meta.turns; t++) turns.push(readTurn(dataDir, meta.id, t));
  return turns;
}

// ---- 画面に送る形（新しい方から少しずつ・画像は別の URL で） ----

/** 道具の結果に入っている画像（base64）を、出てくる順に1つずつ渡す（n は、そのターンの中の何番目か） */
function forEachToolImage(events: HeadEvent[], fn: (block: { type: 'image'; source: any }, n: number) => void): void {
  let n = 0;
  for (const ev of events) {
    if (ev.type !== 'user') continue;
    const content = contentOf(ev);
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b?.type !== 'tool_result' || !Array.isArray(b.content)) continue;
      for (const x of b.content as any[]) {
        if (x?.type === 'image' && x.source?.type === 'base64' && typeof x.source.data === 'string') fn(x, n++);
      }
    }
  }
}

/** 画面で読むターンの画像の URL（トークンは画面が添える） */
const turnImagePath = (id: string, turn: number, n: number): string =>
  `/api/sessions/${encodeURIComponent(id)}/turn-image?turn=${turn}&n=${n}`;

/**
 * 画面に送るために軽くする（読み直したばかりのものを書き換える）。
 * ・道具の結果の画像（base64）は、その画像を返す URL（source.type: 'url'）に置き換える
 * ・Read の tool_use_result に重ねて入っている画像（file.base64）は、画面で使わないので外す
 * ・返答の message.input_transformations は、画面で使わないので外す
 */
export function slimTurn(id: string, t: TurnData): TurnData {
  forEachToolImage(t.events, (block, n) => {
    block.source = { type: 'url', media_type: block.source.media_type, url: turnImagePath(id, t.turn, n) };
  });
  for (const ev of t.events) {
    // 返答ごとに付く、送る前に手直しした箇所の一覧（長い会話では1件で数十 KB になる。画面では使わない）
    const msg = ev.message as { input_transformations?: unknown } | undefined;
    if (msg && typeof msg === 'object' && msg.input_transformations !== undefined) ev.message = { ...msg, input_transformations: undefined };
    const r = ev.tool_use_result as { file?: { base64?: unknown } } | undefined;
    if (r && typeof r === 'object' && r.file && typeof r.file === 'object' && typeof r.file.base64 === 'string') {
      ev.tool_use_result = { ...r, file: { ...r.file, base64: undefined } };
    }
  }
  return t;
}

/** ターンの n 番目の道具の結果の画像。無ければ undefined */
export function turnImage(dataDir: string, id: string, turn: number, n: number): { type: string; data: Buffer } | undefined {
  let found: { type: string; data: Buffer } | undefined;
  forEachToolImage(readTurn(dataDir, id, turn).events, (block, k) => {
    if (k === n) found = { type: String(block.source.media_type ?? ''), data: Buffer.from(block.source.data, 'base64') };
  });
  return found;
}

/**
 * before より前のターンを、新しい方から limit 件（中身が maxChars を超えたら、そこまで。少なくとも1件）読んで、古い順に返す。
 * 開いたときに全部を読まないため（長く続くメインやエージェントは、全部で数十 MB になる）
 */
export function readTurnPage(dataDir: string, meta: SessionMeta, before: number, limit: number, maxChars: number): TurnData[] {
  const out: TurnData[] = [];
  let chars = 0;
  for (let t = Math.min(before, meta.turns + 1) - 1; t >= 1 && out.length < limit; t--) {
    const turn = slimTurn(meta.id, readTurn(dataDir, meta.id, t));
    chars += JSON.stringify(turn).length;
    if (out.length && chars > maxChars) break;
    out.push(turn);
  }
  return out.reverse();
}

// ---- テキストへの変換（読みやすい記録 transcript.md のため） ----

interface Piece {
  role: string;
  text: string;
  depth: number;
}

/** stream-json の中身のかたまり（assistant・user の message.content の1つ）。使う欄だけで、どの欄も無いことがある */
export interface ContentBlock {
  type?: string;
  text?: string;
  name?: string;
  input?: unknown;
  content?: unknown;
  is_error?: boolean;
}

/** assistant・user の出来事の中身（文か、かたまりの並び）。記録をそのまま読むので、形は確かめていない */
export const contentOf = (ev: HeadEvent) => (ev.message as { content?: string | ContentBlock[] } | null | undefined)?.content;

function toolResultText(block: ContentBlock | undefined): string {
  const c = block?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .map((x: ContentBlock | null) => (x?.type === 'text' ? x.text : x?.type === 'image' ? '[画像]' : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/** ツールの呼び出しを、あとで正確に思い出せるだけの中身つきでテキストにする */
function toolText(name: string | undefined, input: any, max: number): string {
  if (!input || typeof input !== 'object') return '';
  const edit = (o: string, n: string) => `--- 変更前\n${o}\n+++ 変更後\n${n}`;
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return truncate(`${input.command ?? ''}${input.description ? `  （${input.description}）` : ''}`, max);
    case 'Write':
      return truncate(`${input.file_path}\n${input.content ?? ''}`, max);
    case 'Edit':
      return truncate(`${input.file_path}\n${edit(input.old_string ?? '', input.new_string ?? '')}`, max);
    case 'MultiEdit':
      return truncate(
        `${input.file_path}\n${(input.edits ?? []).map((e: any) => edit(e.old_string ?? '', e.new_string ?? '')).join('\n')}`,
        max,
      );
    case 'Read':
      return String(input.file_path ?? '');
    default:
      return truncate(JSON.stringify(input), max);
  }
}

/** 記録の中の、道具の呼び出しと結果を切り詰める長さ（字数） */
const RESULT_CHARS = 1500;

/** 1ターン分を、人が読めるテキストの断片に分ける */
export function turnPieces(turn: TurnData): Piece[] {
  const pieces: Piece[] = [];
  const src: Record<string, string> = {
    user: 'ユーザー',
    answer: 'タスク画面からの返信',
    result: 'セッションの結果',
    approval: 'セッション作成・送信の依頼',
    // 作り直す前の記録に残っている
    wakeup: 'アラーム',
    session: '別のセッションから',
    system: 'システム',
  };
  const input = (i: TurnInput) => {
    if (i.text) pieces.push({ role: src[i.source] ?? 'ユーザー', text: i.text, depth: 0 });
  };
  input(turn.input);
  for (const ev of turn.events) {
    const depth = ev.parent_tool_use_id ? 1 : 0;
    // ターンの途中に差し込んだメッセージ（送った位置に本体が書いたもの）
    if (ev.type === 'iris_input') input(ev.input as TurnInput);
    else if (ev.type === 'assistant') {
      for (const b of (contentOf(ev) ?? []) as ContentBlock[]) {
        if (b.type === 'text' && b.text?.trim()) pieces.push({ role: 'あなた', text: b.text, depth });
        else if (b.type === 'tool_use') pieces.push({ role: `ツール ${b.name}`, text: toolText(b.name, b.input, RESULT_CHARS), depth });
      }
    } else if (ev.type === 'user' && !ev.isReplay) {
      const content = contentOf(ev);
      if (typeof content === 'string') {
        pieces.push({ role: 'システム', text: content, depth });
      } else if (Array.isArray(content)) {
        for (const b of content) {
          if (b.type === 'tool_result') {
            const t = toolResultText(b);
            if (t) pieces.push({ role: b.is_error ? '結果（エラー）' : '結果', text: truncate(t, RESULT_CHARS), depth });
          } else if (b.type === 'text' && b.text) {
            pieces.push({ role: 'システム', text: b.text, depth });
          }
        }
      }
    } else if (ev.type === 'result' && ev.is_error) {
      pieces.push({ role: 'エラー', text: String(ev.result ?? ''), depth: 0 });
    }
  }
  return pieces;
}

export function turnsToText(turns: TurnData[]): string {
  const lines: string[] = [];
  for (const t of turns) {
    lines.push(`\n===== ターン${t.turn}（${t.input.at}） =====`);
    for (const p of turnPieces(t)) {
      const indent = p.depth ? '    ' : '';
      lines.push(`${indent}【${p.role}】${p.text.replace(/\n/g, `\n${indent}`)}`);
    }
  }
  return lines.join('\n');
}
