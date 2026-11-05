// セッションに渡すシステムプロンプトの追記。Claude Code の標準のシステムプロンプトの後ろに足す。
// 調べても分からない「この仕組みの約束」だけを書く。人格・呼び方・振る舞い・何を覚えるかは決めない
// （人ごとに決めたいものは、データの側のファイルに置く。メインの圧縮の指示は <データ>/prompts/main-compact.md）。

import fs from 'node:fs';
import path from 'node:path';
import type { Device } from '../shared/types.ts';
import type { App } from './app.ts';
import { APP_DIR } from './config.ts';
import { mainDir } from './folder.ts';

/** 画像やファイルを画面に見せる書き方（画面に出せるのは、データの置き場所の中だけ。秘密の置き場所は除く） */
const showRule = (app: App, work: boolean): string => {
  const d = app.config.dataDir;
  return `- 画像やファイルを見せるときは、${d} の中に置いて、絶対パスで \`![説明](パス)\` / \`[名前](パス)\` と書く（空白を含むパスは <> で囲む）。${work ? `作業ディレクトリが ${d} の外なら、見せたいものは ${path.join(d, 'files')}/ などにコピーしてから書く。` : ''}\n`;
};

/** メインセッション */
export function mainAppend(app: App): string {
  const dir = mainDir(app.config);
  return `# iris

- 使える道具は、Web の検索と取得、ファイルの道具（読む・書く・直す・探す）、iris の道具だけ。
- 専用フォルダ ${dir} がある。自由に使ってよい。ファイルの道具で扱えるのはこのフォルダの中だけ。
- 実際の作業は、start_session で新しいセッションを作って頼む。セッションがターンを終えるたびに、その結果がこの会話に届く。続きを頼むときは send_to_session。
${showRule(app, false)}`;
}

/** メインの会話を圧縮（要約）するときの指示を置く場所。人ごとの中身（呼び名・人格・機器など）なので、ソースではなくデータの側に置く */
export const mainCompactFile = (app: App): string => path.join(app.config.dataDir, 'prompts', 'main-compact.md');

/** メインの会話を圧縮（要約）するときの指示。ファイルが無い・空なら渡さない（Claude Code の標準の要約のまま） */
export function mainCompactInstructions(app: App): string | undefined {
  try {
    return fs.readFileSync(mainCompactFile(app), 'utf8').trimEnd() || undefined;
  } catch {
    return undefined;
  }
}

/** メインが作ったセッション。機器の上で動くときは、その機器のことを添える */
export function workAppend(app: App, device?: Device): string {
  const where = device
    ? `- このセッションは、登録された機器「${device.label}」（${device.os === 'windows' ? 'Windows' : 'Linux'}、${device.user}@${device.host}）の上で動いている。iris 本体とは別の機械なので、iris の記録や画面から預かったファイルはここからは見えない。`
    : `- 全セッションの記録は ${path.join(app.config.dataDir, 'sessions')}/<セッションID>/transcript.md にある。
- iris 自身のソースコードは ${APP_DIR}（git のリポジトリ）。直したら、人が設定画面の「再起動」ボタンで反映する（押したあとも、確認が通って、動いているセッションが区切りになるまでは入り口が起き直らない）。GitHub へは git push や gh で送れる。`;
  const images = device
    ? '- このセッションのファイルは iris とは別の機械にあるので、画像を iris の画面に表示することはできない。\n'
    : showRule(app, true);
  return `# iris

- このセッションは、iris のメインセッションに頼まれて動いている。
- ターンを終える前に、必ず submit_result で結果を1回だけ出す（完了・質問・途中のどれか）。結果はタスク画面に載り、メインセッションにも届く。普通の返答は、人がこのセッションを開いているときしか読まれない。
- ターンを終える前に、submit_result が成功したことを確かめる。失敗したら短くして出し直す。バックグラウンドの作業を待ったときも同じで、その作業が終わってから、最後の報告を submit_result で出す（前に出した途中の報告は、そのあとの作業の結果にならない）。
- 返事や続きの頼みは、このセッションへのメッセージとして届く。
${where}
${images}`;
}
