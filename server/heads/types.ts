// 頭（セッションを考えて動かすもの）の受け口。
// iris の本体（runner）は、頭が何かを知らずに「1ターン動かして、出来事を受け取る」だけをする。
// 出来事は Claude Code の stream-json の形に揃える（画面と読みやすい記録がその形を読むため）。

import type { Device, EffortLevel, HeadId, SessionMeta } from '../../shared/types.ts';
import type { App } from '../app.ts';
import type { ModelConfig } from '../config.ts';

export interface HeadTurn {
  app: App;
  meta: SessionMeta;
  model: ModelConfig;
  /** 頭に渡す文（頭を替えた直後は、これまでの会話の写しが前に付く） */
  prompt: string;
  abort: AbortController;
  /** 頭の stderr を書き足す所 */
  errFile: string;
  /** 動かす機器（無ければ iris 自身） */
  device?: Device;
  /** 続ける会話の ID。無ければ新しく始める */
  resumeId?: string;
  /** 新しく始めるときに使う ID（頭が自分で決めるなら使わなくてよい） */
  newSessionId: string;
  /** このターンに submit_result が出たか（作ったセッションの Stop hook が見る） */
  hasResult: () => boolean;
  /** 頭が会話の ID を決めた・分かったら知らせる */
  onSessionId: (id: string) => void;
  /** ターンの途中で考える量を変える窓口（できる頭だけ） */
  onLive?: (ctl: { setEffort: (e: EffortLevel | null) => void }) => void;
}

export interface Head {
  id: HeadId;
  /** 1ターン動かし、出来事（Claude Code の stream-json の形）を順に返す。最後に type: 'result' を1つ出す */
  run(t: HeadTurn): AsyncGenerator<any>;
}
