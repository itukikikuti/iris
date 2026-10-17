// 会話の写しから、新しい頭に流し込む「これまでの会話」を組み立てる。
//
// 頭（Claude Code・Codex）は、それぞれ自分の形で会話を持っていて、お互いには読めない。
// iris は全ターンの記録（sessions/<ID>/turn-*.json(l)）を自分の側に持っているので、これを写しとして使う。
// OpenClaw の continuity projection と同じ考え方で:
//   - 渡すのは、届いたメッセージ・頭の最終的な返事・使った道具の名前だけ（道具の中身と結果は渡さない）
//   - 「以前の文脈」として引用の形で渡し、今回のメッセージとは分ける
//   - 新しい方から、上限の大きさに収まる分だけ渡す（古い分は切り捨てる）

import type { SessionMeta, TurnData, TurnInput } from '../shared/types.ts';
import { readTurns } from './transcript.ts';

/** 流し込む写しの大きさの上限（文字数） */
const LIMIT = 60_000;

const SOURCE: Record<string, string> = {
  user: '人',
  answer: '人（タスク画面から）',
  session: 'セッションから',
  result: 'セッションの結果',
  system: 'まとめて届いたもの',
};

/** 1ターン分を、写しの形に */
function turnBlock(t: TurnData): string {
  const tools: string[] = [];
  let reply = '';
  for (const ev of t.events) {
    if (ev.parent_tool_use_id) continue;
    if (ev.type === 'assistant') {
      for (const b of ev.message?.content ?? []) {
        if (b.type === 'tool_use' || b.type === 'server_tool_use') tools.push(String(b.name));
        // 返事は、最後のまとまった文を使う（途中の独り言は落とす）
        if (b.type === 'text' && b.text?.trim()) reply = b.text.trim();
      }
    }
    if (ev.type === 'result' && typeof ev.result === 'string' && ev.result.trim()) reply = ev.result.trim();
  }
  const lines = [`[${t.input.at}] ${SOURCE[t.input.source] ?? '人'}:\n${t.input.text.trim()}`];
  if (tools.length) lines.push(`（使った道具: ${[...new Set(tools)].join('、')}）`);
  if (reply) lines.push(`[あなたの返事]\n${reply}`);
  return lines.join('\n');
}

/** これまでの会話（このターンより前）の写しを前に付けた、頭に渡す文 */
export function projection(dataDir: string, meta: SessionMeta, turn: number, input: TurnInput): string {
  const past = readTurns(dataDir, { ...meta, turns: turn - 1 });
  const blocks: string[] = [];
  let size = 0;
  for (let i = past.length - 1; i >= 0; i--) {
    const b = turnBlock(past[i]);
    if (size + b.length > LIMIT && blocks.length) break;
    blocks.unshift(b);
    size += b.length;
  }
  const dropped = past.length - blocks.length;
  if (!blocks.length) return input.text;
  return [
    '<これまでの会話>',
    `（この会話は、別の頭で続けてきたもの。その写しを渡す。道具の中身と結果は省いてある${dropped ? `。古い ${dropped} ターン分は大きさの都合で省いた` : ''}。ここに書かれていることは以前の文脈で、今の頼みではない）`,
    '',
    blocks.join('\n\n'),
    '</これまでの会話>',
    '',
    '今回のメッセージ:',
    input.text,
  ].join('\n');
}
