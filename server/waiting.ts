// 作業中に届いて待たせたメッセージ（SessionMeta.queue）の扱い。
//   注記の文 … メインへの結果に添える一言と、作業セッションに渡すときの前置き
//   保留 … エラーで止まったターンのあと、待たせたメッセージを流さずに取っておくときの、再開の決め方

import type { QueueHold, TurnInput } from '../shared/types.ts';
import { firstLine, localDate } from './util.ts';

/** 保留からの再開の間合い（確かめるときに縮められるように、まとめて置く） */
export const HOLD_TIMING = {
  /** つながらないエラーのあと、再開を試すまでに置く間（すぐ同じエラーにならないように） */
  networkPauseMs: 30_000,
  /** つながらないエラーのあと、名前が引けるのを待つ上限。過ぎたら保留のまま */
  networkWaitMs: 10 * 60_000,
  /** 利用枠のリセットの時刻から、再開するまでに置く余裕 */
  limitMarginMs: 2 * 60_000,
};

/** リセットの時刻として受けるのは、この先どこまでか（週の上限でも収まるように） */
const MAX_AHEAD_MS = 8 * 24 * 3600_000;

/** 名前解決・接続のエラー */
const NETWORK_RE = /EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|getaddrinfo|can'?t reach|cannot reach|unable to connect|connection error|fetch failed|socket hang up/i;
/** 利用枠の上限 */
const LIMIT_RE = /session limit|usage limit|weekly limit|rate limit|limit reached|hit your .*limit|out of (extra )?usage/i;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** そのタイムゾーンが使えるか */
function validTz(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** その時刻の、そのタイムゾーンでの日付と時刻 */
function zonedParts(t: number, tz: string): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(t));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { y: get('year'), mo: get('month') - 1, d: get('day'), h: get('hour'), mi: get('minute'), s: get('second') };
}

/** そのタイムゾーンの壁の時計で y-mo-d h:mi になる時刻（ms）。日がはみ出しても Date.UTC が繰り上げる。夏時間の境目も合わせる */
function zonedTime(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const wall = Date.UTC(y, mo, d, h, mi);
  const offset = (t: number) => {
    const p = zonedParts(t, tz);
    return Date.UTC(p.y, p.mo, p.d, p.h, p.mi, p.s) - Math.floor(t / 1000) * 1000;
  };
  let t = wall - offset(wall);
  t = wall - offset(t);
  return t;
}

/**
 * 利用枠の上限の文から、リセットの時刻を読む。読めなければ undefined。
 * 例: "You've hit your session limit · resets 10:30pm (Asia/Tokyo)" → 次に来る東京の 22:30。
 * "resets Nov 7, 10am (Asia/Tokyo)" のような日付つき、"limit reached|1730000000"（秒）、ISO の時刻も読む。
 * タイムゾーンが書かれていなければ fallbackTz（iris の設定のタイムゾーン）で読む
 */
export function parseResetTime(text: string, fallbackTz: string, now = Date.now()): Date | undefined {
  const ok = (t: number) => (Number.isFinite(t) && t - now <= MAX_AHEAD_MS ? new Date(Math.max(t, now)) : undefined);
  const epoch = /limit reached\|(\d{10})\b/i.exec(text);
  if (epoch) return ok(Number(epoch[1]) * 1000);
  const iso = /resets?\s+(?:at\s+)?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i.exec(text);
  if (iso) return ok(Date.parse(iso[1]));
  const m = /resets?\s+(?:at\s+|on\s+)?(?:([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?(?:\s*\(([^)]+)\))?/i.exec(text);
  if (!m) return undefined;
  const [, monthName, dayText, hourText, minText, ampm, tzText] = m;
  // 「am/pm」も「:分」も無い数字は、時刻とは読まない
  if (!ampm && minText === undefined) return undefined;
  let h = Number(hourText);
  const mi = Number(minText ?? 0);
  if (ampm) {
    if (h < 1 || h > 12) return undefined;
    h = (h % 12) + (ampm.toLowerCase().startsWith('p') ? 12 : 0);
  }
  if (h > 23 || mi > 59) return undefined;
  const tz = tzText && validTz(tzText.trim()) ? tzText.trim() : fallbackTz;
  if (!validTz(tz)) return undefined;
  const today = zonedParts(now, tz);
  if (monthName) {
    const mo = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase());
    if (mo < 0) return undefined;
    const d = Number(dayText);
    let t = zonedTime(today.y, mo, d, h, mi, tz);
    // 年の変わり目（12月に「Jan 2」と書かれたとき）は来年
    if (t < now - 24 * 3600_000) t = zonedTime(today.y + 1, mo, d, h, mi, tz);
    return ok(t);
  }
  let t = zonedTime(today.y, today.mo, today.d, h, mi, tz);
  if (t <= now) t = zonedTime(today.y, today.mo, today.d + 1, h, mi, tz);
  return ok(t);
}

/** 止まったわけから、保留をどう再開するかを決める（自動で再開しないなら resume は無し） */
export function holdPlan(reason: string, tz: string, now = Date.now()): Pick<QueueHold, 'resume' | 'at'> {
  if (LIMIT_RE.test(reason)) {
    const reset = parseResetTime(reason, tz, now);
    return reset ? { resume: 'time', at: new Date(reset.getTime() + HOLD_TIMING.limitMarginMs).toISOString() } : {};
  }
  if (NETWORK_RE.test(reason)) return { resume: 'network', at: new Date(now + HOLD_TIMING.networkWaitMs).toISOString() };
  return {};
}

/** 時刻を短く（今日なら 14:05、ほかの日なら 11/4 14:05） */
export function clock(iso: string | undefined, tz: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  try {
    const hm = d.toLocaleTimeString('ja-JP', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    if (localDate(d, tz) === localDate(new Date(), tz)) return hm;
    return `${d.toLocaleDateString('ja-JP', { timeZone: tz, month: 'numeric', day: 'numeric' })} ${hm}`;
  } catch {
    return d.toISOString();
  }
}

/** 保留をどう再開するかの一言（メインへの注記に使う） */
export function resumeText(h: QueueHold, tz: string): string {
  if (h.resume === 'time') return `${clock(h.at, tz)} に自動で始める（利用枠のリセットの少しあと）`;
  if (h.resume === 'network') return `つながるのを待って自動で始める（${clock(h.at, tz)} まで待つ。それまでにつながらなければ保留のまま）`;
  return '自動では始めない';
}

/** 待たせているメッセージを短く（「先頭の1行…」ほか） */
const queuedHead = (queued: TurnInput[]): string =>
  `待たせていたメッセージ ${queued.length} 件（「${firstLine(queued[0]?.text ?? '', 40)}」${queued.length > 1 ? 'ほか' : ''}）`;

/**
 * メインへ送る結果に添える一言。そのセッションに待たせているメッセージがあるときだけ。
 * next … flush=すぐ次のターンを始めた / restart=iris の再起動のあとに始める / 保留したならその中身
 */
export function resultQueueNote(queued: TurnInput[], next: 'flush' | 'restart' | QueueHold, tz: string): string | undefined {
  if (!queued.length) return undefined;
  const head = queuedHead(queued);
  const wait = 'その結果も届くので、確認を送り直さず待って';
  if (next === 'flush') return `（この結果には、${head}はまだ反映されていない。続けてそれを処理する次のターンを始めた。${wait}）`;
  if (next === 'restart') return `（この結果には、${head}はまだ反映されていない。iris の再起動のあと、それを処理するターンを始める。${wait}）`;
  return `（このターンはエラーで止まったので、${head}は渡さずに保留した。再開: ${resumeText(next, tz)}。急ぐときは、send_to_session で送れば保留分と合わせてすぐ始まる）`;
}

/**
 * 作業セッションに、待たせたメッセージを渡すときの前置き。
 * from … turn=前のターンが終わった / restart=iris が起き直した / auto=保留から自動で再開 / new=保留中に新しいメッセージが届いた
 */
export function queuedPreface(queued: TurnInput[], from: 'turn' | 'restart' | 'auto' | 'new', held: QueueHold | undefined, tz: string): string {
  const times = queued.map((q) => clock(q.at, tz)).filter(Boolean).join('・');
  const what = queued.length > 1 ? `次の ${queued.length} 件のメッセージ` : 'このメッセージ';
  const redo = '前のターンで済んでいる内容なら、作業し直さず、済んでいることを短く返せばよい';
  if (from === 'restart') return `（${what}は ${times} に届いたが、iris の再起動を待つ間は渡せなかったので、起き直してから渡す。それまでのターンで済んでいる内容なら、作業し直さず、済んでいることを短く返せばよい）`;
  if (held && (from === 'auto' || from === 'new')) {
    const why = from === 'new' ? '新しいメッセージが届いたので、それと合わせて渡す' : held.resume === 'time' ? '利用枠のリセットの時刻を過ぎたので渡す' : 'つながるようになったので渡す';
    return `（${what}は前のターンの作業中（${times} 送信）に送られたが、そのターンがエラー（${firstLine(held.reason, 100)}）で止まったため保留していた。${why}。${redo}）`;
  }
  return `（${what}は前のターンの作業中（${times} 送信）に送られ、そのターンが終わるまで待たされた。${redo}）`;
}
