// hook の中身（頭によらない決まり）。頭はターンの終わりと道具を使う前に、これに聞く（プラグインが自分の hook からつなぐ）。
//
// 作ったセッションには、1ターンに必ず1件だけ「結果」を出させる。
//   中身で判定はしない。見るのは「いまの区切りで submit_result を呼んだか」だけで、それはサーバーが知っている。
//   （頭はバックグラウンドの作業の知らせや、ターンの途中に差し込んだメッセージで、1ターンの中で何度も起き直す。前の区切りで出した結果は、そのあとの作業の結果にならない）
//   - 呼んでいれば、そのまま終わらせる（結果は呼んだときに届けてある）
//   - 呼ばずに終えようとしたら、一度だけ止めて呼ばせる
//   - それでも呼ばなければ通す。ターンの後で、仕組みが最後の返答から「途中」の結果を作る
// メインとエージェントは、使ってよい道具を絞る（Web の検索と取得、専用フォルダの中のファイルの道具、iris の道具）。
// 添付の預かり所（uploads）の中のファイルだけは、Read で見てよい（判定は folder.ts の isUploadFile）。

const RESULT_NUDGE =
  'まだ submit_result で結果を出していない（前に出していても、そのあと作業を続けたなら出し直す）。このターンの結果を submit_result で1回だけ出してから終えて' +
  '（済んだなら done、返事が無いと進めないなら question、途中なら progress）。';

/** 作ったセッションの Stop：止めるなら理由を返す */
export function stopReason(role: 'main' | 'work', hasResult: boolean, stopHookActive: boolean): string | undefined {
  return role === 'work' && !hasResult && !stopHookActive ? RESULT_NUDGE : undefined;
}

/** メインとエージェントで使ってよい、頭の標準の道具（ファイルの道具はパスも見る） */
const WEB_TOOLS = new Set(['WebSearch', 'WebFetch']);
const PATH_FIELDS: Record<string, string[]> = {
  Read: ['file_path'],
  Write: ['file_path'],
  Edit: ['file_path'],
  Grep: ['path'],
  Glob: ['path'],
};

/** iris の道具か（頭によって名前の形が違う：mcp__iris__x・iris__x・iris.x） */
const isIrisTool = (name: string) => /(^|__|\.)iris(__|\.)/.test(name);

/**
 * メインとエージェントの道具を使う前に：断るなら理由を返す。
 * パスを省いた Grep・Glob は作業フォルダ（＝専用フォルダ）の中を探すので通す。Glob の pattern が絶対パス・~・.. で外へ出るのは断る。
 * それ以外の道具（シェル・ファイルの書き換えの別の道具など）は断る
 */
export function mainToolReason(root: string, inside: (p: string) => boolean, tool: string, input: unknown): string | undefined {
  if (isIrisTool(tool) || WEB_TOOLS.has(tool)) return undefined;
  const fields = PATH_FIELDS[tool];
  if (!fields) return 'このセッションでは iris の道具（ワークスペース・セッション）と Web の検索・取得だけを使う';
  const args = (input ?? {}) as Record<string, unknown>;
  for (const f of fields) {
    const p = args[f];
    if (typeof p === 'string' && p.trim() && !inside(p)) return `ワークスペース（${root}）の外は扱えない: ${p}`;
  }
  const pattern = args.pattern;
  if (tool === 'Glob' && typeof pattern === 'string' && (/^([\\/~]|[A-Za-z]:)/.test(pattern) || /(^|[\\/])\.\.([\\/]|$)/.test(pattern))) {
    return `ワークスペースの外を指す pattern は使えない: ${pattern}`;
  }
  return undefined;
}
