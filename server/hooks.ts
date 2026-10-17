// 作ったセッションに、1ターンに必ず1件だけ「結果」を出させる。
//
// 中身で判定はしない。見るのは「このターンに submit_result を呼んだか」だけで、それはサーバーが知っている。
//   - 呼んでいれば、そのまま終わらせる（何回呼んでも、残るのは最後の1件）
//   - 呼ばずに終えようとしたら、一度だけ止めて呼ばせる
//   - それでも呼ばなければ（stop_hook_active）通す。ターンの後で、仕組みが最後の返答から「途中」の結果を作る
// こうして、出し忘れ（0件）も、質問と報告が別々に出る（2件以上）ことも、起きないようにする。

import type { HookCallbackMatcher, HookEvent, PreToolUseHookInput, StopHookInput } from '@anthropic-ai/claude-agent-sdk';

export const RESULT_NUDGE =
  'まだ submit_result で結果を出していない。このターンの結果を submit_result で1回だけ出してから終えて' +
  '（済んだなら done、返事が無いと進めないなら question、途中なら progress）。';

/** メインに渡す標準の道具。ファイルの道具は、専用フォルダの中だけに絞る（confineToFolder） */
export const MAIN_TOOLS = ['WebSearch', 'WebFetch', 'Read', 'Write', 'Edit', 'Grep', 'Glob'];

/** 道具ごとの、パスを受け取る欄 */
const PATH_FIELDS: Record<string, string[]> = {
  Read: ['file_path'],
  Write: ['file_path'],
  Edit: ['file_path'],
  Grep: ['path'],
  Glob: ['path'],
};

/**
 * PreToolUse hook。ファイルの道具が専用フォルダの外を指したら断る。
 * パスを省いた Grep・Glob は作業フォルダ（＝専用フォルダ）の中を探すので通す。
 * Glob の pattern が絶対パスや .. で外へ出るのも断る。
 */
export function confineToFolder(root: string, inside: (p: string) => boolean): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const deny = (reason: string) => ({
    hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason },
  });
  return {
    PreToolUse: [
      {
        hooks: [
          async (input) => {
            const i = input as PreToolUseHookInput;
            const fields = PATH_FIELDS[i.tool_name];
            if (!fields) return { continue: true };
            const args = (i.tool_input ?? {}) as Record<string, unknown>;
            for (const f of fields) {
              const p = args[f];
              if (typeof p === 'string' && p.trim() && !inside(p)) return deny(`専用フォルダ（${root}）の外は扱えない: ${p}`);
            }
            const pattern = args.pattern;
            if (i.tool_name === 'Glob' && typeof pattern === 'string' && (/^([\\/]|[A-Za-z]:)/.test(pattern) || /(^|[\\/])\.\.([\\/]|$)/.test(pattern))) {
              return deny(`専用フォルダの外を指す pattern は使えない: ${pattern}`);
            }
            return { continue: true };
          },
        ],
      },
    ],
  };
}

/** Stop hook。結果を出さずに終えようとしたら、一度だけ止める */
export function requireResult(
  sessionId: string,
  hasResult: () => boolean,
): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  return {
    Stop: [
      {
        hooks: [
          async (input) => {
            const i = input as StopHookInput;
            if (hasResult()) return { continue: true };
            // 既に一度止めたあとの続き。ここでまた止めるとターンが終われなくなる
            if (i.stop_hook_active) return { continue: true };
            console.log(`[iris] 結果が出ていないので、ターンの終わりで止めた（session=${sessionId}）`);
            return { decision: 'block', reason: RESULT_NUDGE };
          },
        ],
      },
    ],
  };
}
