// サーバーとWeb画面で共有する型

export type SessionStatus = 'running' | 'idle' | 'error';

/** Claude が考える量（推論エフォート）。Claude のモデルのときだけ使える */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];
export const EFFORT_LABEL: Record<EffortLevel, string> = {
  low: '低い',
  medium: '普通',
  high: '高い',
  xhigh: 'とても高い',
  max: '最大',
};

/** 頭（セッションを考えて動かすもの）。頭はプラグインが受け持ち、プラグインの名前で表す（例: claude・codex） */
export type HeadId = string;

/** main=記憶役のメインセッション（1つだけ） / work=メインが作ったセッション */
export type SessionRole = 'main' | 'work';

export interface SessionMeta {
  /** Claude CodeのセッションIDと同じ */
  id: string;
  role: SessionRole;
  title: string;
  modelId: string;
  /** 作業フォルダ（機器の上で動くときは、その機器の上のパス。空なら機器のホーム） */
  cwd: string;
  /** 動かす機器。無ければ iris 自身（コンテナの中） */
  deviceId?: string;
  /** このセッションを作ったセッション（メイン） */
  parentId?: string;
  createdAt: string;
  updatedAt: string;
  status: SessionStatus;
  /** 直近のターンの一言要約（Claude Code の post_turn_summary） */
  summary?: string;
  /** 考える量（Claude のモデルのときだけ）。未設定なら Claude Code の既定 */
  effort?: EffortLevel;
  /** 開始したターン数 */
  turns: number;
  /** 実行中に届いたメッセージ。ターンが終わったら渡す */
  queue: TurnInput[];
  lastError?: string;
  lastCostUsd?: number;
  /** 動かしている頭（無ければ claude）。メインはいつも claude */
  head?: HeadId;
  /** 頭の側の会話の ID（Claude はセッション ID、Codex はスレッド ID など）。無ければ次のターンで新しく始める */
  headSessionId?: string;
}

/** 結果の種類。done=完了 / question=質問（返事が要る） / progress=途中 */
export type ResultKind = 'done' | 'question' | 'progress';

export const RESULT_LABEL: Record<ResultKind, string> = { done: '完了', question: '質問', progress: '途中' };

/** 作ったセッションが1ターンの終わりに必ず1件だけ出すもの。セッションごとに最新の1件だけを持つ */
export interface SessionResult {
  sessionId: string;
  turn: number;
  kind: ResultKind;
  body: string;
  at: string;
  /** セッション自身が出さず、仕組みが代わりに作ったもの（出し忘れ・エラー・中断） */
  auto?: boolean;
  /** 人が見て片づけた（返事をした・確認した） */
  seen?: boolean;
}

/** あなたのToDo */
export interface Todo {
  id: string;
  sessionId: string;
  title: string;
  body?: string;
  /** 期限 */
  due?: string;
  status: 'open' | 'done';
  answer?: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
}

/** user=人 / answer=タスク画面からの返事 / session=別のセッションから / result=作ったセッションの結果 / system=まとめて届いた */
export type InputSource = 'user' | 'answer' | 'session' | 'result' | 'system';

export interface TurnInput {
  text: string;
  source: InputSource;
  at: string;
  fromSessionId?: string;
}

export interface TurnData {
  turn: number;
  input: TurnInput;
  /** Claude Code の stream-json 出力（1行1イベント） */
  events: any[];
}

/** 画面から預かったファイル。置いた場所をそのままセッションから読める */
export interface UploadedFile {
  /** 置いた絶対パス */
  path: string;
  name: string;
  size: number;
}

export interface ModelOption {
  id: string;
  label: string;
  /** モデルの種類（プラグインが出す） */
  kind: string;
  /** その種類でのモデル名（空ならその頭の既定） */
  name: string;
  /** このモデルで動かす頭（プラグイン）。その種類を出すプラグインが入っていなければ空 */
  head: HeadId;
  /** 考える量（エフォート）を選べるか */
  effort: boolean;
  /** 今使えるか（プラグインが入っていて、ログインしてある） */
  ready: boolean;
}

/** 画面に出す、プラグインの様子 */
export interface PluginInfo {
  id: string;
  label: string;
  /** 入れてあるか */
  enabled: boolean;
  /** ログインしてあるか（ログインの要らないプラグインは true） */
  loggedIn: boolean;
  /**
   * ログインがあるか。start なら画面からログインでき、needsCode なら URL の先で出たコードを画面に貼る。
   * secret があれば、トークンやキーを手で貼れる。optional なら、ログインしなくても動く
   */
  login?: { start: boolean; needsCode: boolean; optional: boolean; secret?: { label: string; placeholder: string; help?: string } };
  kinds: { key: string; label: string; placeholder: string; nameOptional: boolean; effort: boolean }[];
  /** 機器の上で動かせるか */
  device: boolean;
  /** プラグインの設定の項目と、今の値 */
  settings: PluginSettingField[];
  values: Record<string, string>;
  /** 選べるモデルの一覧を出せるか */
  listModels: boolean;
}

/** プラグインの設定の1項目（プラグインの画面に並ぶ） */
export interface PluginSettingField {
  key: string;
  label: string;
  placeholder?: string;
  /** 何も入れていないときの値 */
  default?: string;
  help?: string;
}

/** 選べるモデルの1件（設定画面の候補に並ぶ） */
export interface ModelChoice {
  /** モデルの欄に入れる値 */
  name: string;
  label: string;
  description?: string;
}

/** 使用制限の1つの窓（5時間・週など）。claude CLI の `/usage` が画面に出した、そのままの文字 */
export interface UsageWindow {
  /** 使った割合（0〜100） */
  percent: number;
  /** リセットされる時刻。`/usage` が出した文字のまま（例: "12am (Asia/Tokyo)"） */
  resetsAt: string;
  /** 窓の呼び名（例: "5時間"）。無ければ画面側の既定（session=5時間、week=週） */
  label?: string;
}

/** 使い捨てで claude CLI を起こし `/usage` を覗いて取れた、利用枠の様子 */
export interface UsageSnapshot {
  at: string;
  /** どの頭の利用枠か（画面に出す名前）。仕組みが埋める */
  label?: string;
  session?: UsageWindow;
  week?: UsageWindow;
}

export type DeviceOs = 'linux' | 'windows';

/** iris 自身（docker ならその入れ物）を表す、最初からある機器の名前 */
export const IRIS_DEVICE_ID = 'iris';

/** 登録した機器。作ったセッションを、SSH 越しにこの機器の上で動かす */
export interface Device {
  /** 英数字と - だけ（メインが start_session で指す名前） */
  id: string;
  label: string;
  os: DeviceOs;
  host: string;
  port?: number;
  user: string;
  /** 機器の上の claude（空なら PATH、無ければ標準の入れ場所） */
  claudePath?: string;
  /** 作業フォルダの既定（空なら機器のホーム） */
  defaultCwd?: string;
  /** メモ（何に使う機器か）。メインにもそのまま見せる */
  note?: string;
  createdAt: string;
  /** 最後に確かめた結果 */
  check?: DeviceCheck;
  /** 最初からある機器（iris 自身）。消したり直したりできない */
  builtin?: boolean;
}

export interface DeviceCheck {
  at: string;
  /** SSH でつながったか */
  ok: boolean;
  message: string;
  /** 頭（プラグイン）ごとの様子（その機器の上で動かせるか） */
  heads?: Record<string, { ready: boolean; message: string }>;
}

export interface AppState {
  /** メインセッション。まだ一度も話していなければ無い */
  main?: SessionMeta;
  /** メインの専用フォルダ */
  mainDir: string;
  /** メインが作ったセッション */
  sessions: SessionMeta[];
  devices: Device[];
  results: SessionResult[];
  todos: Todo[];
  models: ModelOption[];
  defaultModelId: string;
  /** 頭（プラグイン）ごとの利用枠。覗けたものだけ入る */
  usage?: Record<string, UsageSnapshot>;
}

/** 中継が残した、メインセッションの1回の送信 */
export interface RelayEntry {
  id: string;
  at: string;
  path: string;
  /** 本会話の送信か（題名づけなどの付随する送信なら false） */
  main: boolean;
  model?: string;
  /** messages の件数 */
  messages?: number;
  /** 送った本文の大きさ（バイト） */
  bytes: number;
  /** 送信のヘッダー（鍵・トークンの類は除いてある） */
  headers: Record<string, string>;
  /** 送った本文。そのまま */
  body: string;
  /** 送り先の返事の HTTP ステータス */
  status?: number;
  error?: string;
}

export type RelaySummary = Omit<RelayEntry, 'body'>;

/** 専用フォルダの1件 */
export interface FolderEntry {
  /** 専用フォルダからの相対パス（区切りは /） */
  path: string;
  dir: boolean;
  size: number;
  mtime: string;
}

export type ServerEvent =
  | { type: 'state'; state: AppState }
  | { type: 'turn-start'; sessionId: string; turn: number; input: TurnInput }
  | { type: 'session-event'; sessionId: string; turn: number; event: any }
  | { type: 'relay'; entry: RelaySummary };

/** 設定画面で扱うモデル（config.json の models の1件） */
export interface ModelSetting {
  id: string;
  label: string;
  /** 種類（プラグインが出す。例: claude・codex・opencode） */
  kind: string;
  /** その種類でのモデル名（空ならその頭の既定） */
  name: string;
}

export interface Settings {
  models: ModelSetting[];
  defaultModelId: string;
  /** 作業セッションの既定（start_session でモデルを指さなかったとき） */
  workDefault?: { modelId?: string; effort?: EffortLevel };
}

export interface CheckResult {
  ok: boolean;
  message: string;
}
