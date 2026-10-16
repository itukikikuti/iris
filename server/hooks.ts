// 作ったセッションに、1ターンに必ず1件だけ「結果」を出させる。
//
// 中身で判定はしない。見るのは「このターンに submit_result を呼んだか」だけで、それはサーバーが知っている。
//   - 呼んでいれば、そのまま終わらせる（何回呼んでも、残るのは最後の1件）
//   - 呼ばずに終えようとしたら、一度だけ止めて呼ばせる
//   - それでも呼ばなければ（stop_hook_active）通す。ターンの後で、仕組みが最後の返答から「途中」の結果を作る
// こうして、出し忘れ（0件）も、質問と報告が別々に出る（2件以上）ことも、起きないようにする。

import type { HookCallbackMatcher, HookEvent, StopHookInput } from '@anthropic-ai/claude-agent-sdk';

export const RESULT_NUDGE =
  'まだ submit_result で結果を出していない。このターンの結果を submit_result で1回だけ出してから終えて' +
  '（済んだなら done、返事が無いと進めないなら question、途中なら progress）。';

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
            console.log(`[allama] 結果が出ていないので、ターンの終わりで止めた（session=${sessionId}）`);
            return { decision: 'block', reason: RESULT_NUDGE };
          },
        ],
      },
    ],
  };
}
