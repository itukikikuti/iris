// セッションに渡すシステムプロンプトの追記。Claude Code の標準のシステムプロンプトの後ろに足す。
// 調べても分からない「この仕組みの約束」だけを書く。人格・呼び方・振る舞い・何を覚えるかは決めない
// （人ごとに決めたいものは、データの側のファイルに置く。メインの圧縮の指示は <データ>/prompts/main-compact.md）。

import fs from 'node:fs';
import path from 'node:path';
import type { Device, SessionMeta } from '../shared/types.ts';
import type { App } from './app.ts';
import { APP_DIR } from './config.ts';
import { sshCommand } from './devices.ts';
import { leadDir } from './folder.ts';

/** 画像やファイルを画面に見せる書き方（画面に出せるのは、データの置き場所の中だけ。秘密の置き場所は除く） */
const showRule = (app: App, work: boolean): string => {
  const d = app.config.dataDir;
  return `- 画像やファイルを見せるときは、${d} の中に置いて、絶対パスで \`![説明](パス)\` / \`[名前](パス)\` と書く（空白を含むパスは <> で囲む）。${work ? `作業ディレクトリが ${d} の外なら、見せたいものは ${path.join(d, 'files')}/ などにコピーしてから書く。` : ''}\n`;
};

/** メインかエージェントの呼び名（道具の答えやメッセージに出す） */
export const leadName = (s: SessionMeta): string => (s.team ? `エージェント「${s.team}」` : 'メイン');

/** メインとエージェントの一覧（1件1行。メインかエージェントに見せる） */
export const leadLines = (app: App, selfId?: string): string =>
  app.store
    .leads()
    .map((l) => `  - ${l.id}: ${leadName(l)}${l.id === selfId ? '（このセッション）' : ''}${l.description ? ` … ${l.description}` : ''}`)
    .join('\n');

/** メインセッションとエージェント（同じ種類のセッションで、違うのは専用フォルダと、エージェントなら名前と役割） */
export function mainAppend(app: App, s: SessionMeta): string {
  const dir = leadDir(app.config, s);
  const self = s.team ? `- このセッションは iris のエージェント「${s.team}」。${s.description ? `役割: ${s.description}` : ''}\n` : '';
  const others = app.store.leads().some((l) => l.id !== s.id)
    ? `- iris には同じ種類のセッション（メインとエージェント）がほかにもある。send_to_session で、それらや、それらが作ったセッションにもメッセージを送れる（最近のセッションは list_sessions で分かる）。\n${leadLines(app, s.id)}\n`
    : '';
  return `# iris

${self}- 使える道具は、Web の検索と取得、ファイルの道具（読む・書く・直す・探す）、iris の道具だけ。
- 専用フォルダ ${dir} がある。自由に使ってよい。ファイルの道具で扱えるのはこのフォルダの中だけ。
- 実際の作業は、start_session で新しいセッションを作って頼む。セッションがターンを終えるたびに、その結果がこの会話に届く。続きを頼むときは send_to_session。
- start_session は人の許可を待つ。「許可待ち」が返ったら、結果が届くまで待ってターンを終える（同じ依頼で呼び直さない）。
- 作業セッションへの send_to_session も人の許可を待つ。「許可待ち」が返ったら、そのままターンを終える（同じ依頼で呼び直さない）。
${others}${showRule(app, false)}`;
}

/** メインとエージェントの会話を圧縮（要約）するときの指示を置く場所（どれも同じファイル）。人ごとの中身（呼び名・人格・機器など）なので、ソースではなくデータの側に置く */
const mainCompactFile = (app: App): string => path.join(app.config.dataDir, 'prompts', 'main-compact.md');

/** メインとエージェントの会話を圧縮（要約）するときの指示。ファイルが無い・空なら渡さない（Claude Code の標準の要約のまま） */
export function mainCompactInstructions(app: App): string | undefined {
  try {
    return fs.readFileSync(mainCompactFile(app), 'utf8').trimEnd() || undefined;
  } catch {
    return undefined;
  }
}

/** デバイスで作業するセッションに伝える、そのデバイスへの入り方と、つながらないときのこと */
function deviceLines(app: App, s: SessionMeta, d: Device): string {
  const windows = d.os === 'windows';
  return `- 作業の対象はデバイス「${d.label}」（${windows ? 'Windows' : 'Linux'}）${d.note ? `。メモ: ${d.note}` : ''}。このセッション自身は iris と同じ環境で動いているので、デバイスには SSH で入って操作する:
  \`${sshCommand(app.config.dataDir, d)}\`
  scp も同じ -i と -o で使える${d.port && d.port !== 22 ? '（ポートは -P）' : ''}。デバイスの上の作業フォルダは ${s.deviceCwd || 'ホーム'}。
${windows ? '- デバイスのシェルは cmd か PowerShell で、sh とは引用符・変数・パスの書き方が違う。PowerShell の処理は `powershell -NoProfile -Command "…"` で渡す。\n' : ''}- SSH が時間切れなどでつながらないときは、デバイスがスリープ・電源オフ・オフラインの可能性が高い。試し続けずに、そのことを結果で報告する。
- デバイスの上の画像やファイルを見せるときは、scp などで ${path.join(app.config.dataDir, 'files')}/ などに持ってきてから、下の書き方で示す。
`;
}

/**
 * 作ったセッション。device は作業するデバイス（無ければデバイスには入らない）。
 * parent は作ったセッション（メインかエージェント。画面や外から作られたもの・作ったエージェントを消したものは無し）
 */
export function workAppend(app: App, s: SessionMeta, device?: Device, parent?: SessionMeta): string {
  const transcripts = path.join(app.config.dataDir, 'sessions');
  // 頭の側の会話を続けられない（デバイスの上で動いていた前の形のセッションなど）ときは、新しく始めたことと、これまでの記録の場所を伝える
  const fresh =
    !s.headSessionId && s.turns > 1 ? `- このセッションの前の会話は引き継がれておらず、新しい会話として始まっている。これまでのやり取りは ${path.join(transcripts, s.id, 'transcript.md')} にある。\n` : '';
  // メインの分はこれまでどおり「メインセッション」と呼ぶ
  const by = parent?.role === 'main' ? (parent.team ? leadName(parent) : 'メインセッション') : undefined;
  const from = by ? `- このセッションは、iris の${by}に頼まれて動いている。` : '- このセッションは、iris の画面か外から直接作られた（頼んだメインやエージェントはいない）。';
  return `# iris

${from}
- ターンを終える前に、必ず submit_result で結果を1回だけ出す（完了・質問・途中のどれか）。結果は出したときにすぐタスク画面に載${by ? `り、${by}にも届く` : 'る'}。普通の返答は、人がこのセッションを開いているときしか読まれない。
- ターンを終える前に、submit_result が成功したことを確かめる。失敗したら短くして出し直す。バックグラウンドの作業の知らせを受けて続きをしたときは、その分の結果をもう一度 submit_result で出す（前に出した結果はもう届いていて、そのあとの作業の結果にはならない）。
- 返事や続きの頼みは、このセッションへのメッセージとして届く。
- 全セッションの記録は ${transcripts}/<セッションID>/transcript.md にある。
- iris 自身のソースコードは ${APP_DIR}（git のリポジトリ）。直したら、人が設定画面の「再起動」ボタンで反映する（押したあとも、確認が通って、動いているセッションが区切りになるまでは入り口が起き直らない）。GitHub へは git push や gh で送れる。
${fresh}${device ? deviceLines(app, s, device) : ''}${showRule(app, true)}`;
}
