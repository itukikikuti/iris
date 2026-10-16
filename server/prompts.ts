// セッションに渡すシステムプロンプトの追記。Claude Code の標準のシステムプロンプトの後ろに足す。
// 調べても分からない「この仕組みの約束」だけを書く。人格・呼び方・振る舞い・何を覚えるかは決めない。

import path from 'node:path';
import type { App } from './app.ts';
import { mainDir } from './folder.ts';

/** メインセッション */
export function mainAppend(app: App): string {
  return `# allama

- 使える道具は allama の道具だけ。
- 専用フォルダ ${mainDir(app.config)} がある。自由に使ってよい。読み書きできるのはこのフォルダの中だけ。
- 実際の作業は、start_session で新しいセッションを作って頼む。セッションがターンを終えるたびに、その結果がこの会話に届く。続きを頼むときは send_to_session。
`;
}

/** メインが作ったセッション */
export function workAppend(app: App): string {
  return `# allama

- このセッションは、allama のメインセッションに頼まれて動いている。
- ターンを終える前に、必ず submit_result で結果を1回だけ出す（完了・質問・途中のどれか）。結果はタスク画面に載り、メインセッションにも届く。普通の返答は、人がこのセッションを開いているときしか読まれない。
- 返事や続きの頼みは、このセッションへのメッセージとして届く。
- 全セッションの記録は ${path.join(app.config.dataDir, 'sessions')}/<セッションID>/transcript.md にある。
`;
}
