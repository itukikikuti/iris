// サーバーとWeb画面で共有する型

/** stopped は人が停止ボタンで止めたとき */
export type SessionStatus = 'running' | 'idle' | 'error' | 'stopped';

/** Claude が考える量（推論エフォート）。Claude のモデルのときだけ使える */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];
export const EFFORT_LABEL: Record<EffortLevel, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

/** 頭（セッションを考えて動かすもの）。頭はプラグインが受け持ち、プラグインの名前で表す（例: claude・codex） */
export type HeadId = string;

/**
 * main=記憶役のセッション（メイン1つと、分野ごとのエージェント。team があればエージェント） /
 * work=メインかエージェントが作ったセッション
 */
export type SessionRole = 'main' | 'work';

export interface SessionMeta {
  /** iris の中でのセッションの ID（頭の側の会話の ID は headSessionId。最初は同じ ID で始めることもあるが、別のものとして扱う） */
  id: string;
  role: SessionRole;
  title: string;
  modelId: string;
  /** 作業フォルダ（iris の側のパス。セッションはいつも iris の側で動く。デバイスで作業するセッションは既定のフォルダ） */
  cwd: string;
  /** 作業するデバイス（セッションは SSH で入って作業する）。無ければデバイスには入らない */
  deviceId?: string;
  /**
   * デバイスの上の作業フォルダ（空ならデバイスのホーム）。デバイスで作業するセッションはいつも持つ。
   * deviceId があってこれが無いのは、デバイスの上でセッションを動かしていた前の形の分（起動時に直す）
   */
  deviceCwd?: string;
  /** このセッションを作ったセッション（メインかエージェント） */
  parentId?: string;
  /** エージェントの名前（＝ <データ>/teams/ の下のフォルダ名）。エージェントだけが持つ（メインには無い） */
  team?: string;
  /** エージェントの役割（短い説明） */
  description?: string;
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
  /**
   * 結果をまだ作ったセッション（メインかエージェント）に渡していないターン（作ったセッションだけ）。ターンを始めるときに付け、結果をその待ち行列に積んだら消す。
   * 起き直したときに残っていたら（再起動・落ちた）、そのターンの結果を作って渡す
   */
  undelivered?: number;
  lastError?: string;
  lastCostUsd?: number;
  /** 動かしている頭（無ければ claude）。メインとエージェントはいつも claude */
  head?: HeadId;
  /** 頭の側の会話の ID（Claude はセッション ID、Codex はスレッド ID など）。無ければ次のターンで新しく始める */
  headSessionId?: string;
}

/** 結果の種類。done=完了 / question=質問（返事が要る） / progress=途中 */
export type ResultKind = 'done' | 'question' | 'progress';

export const RESULT_LABEL: Record<ResultKind, string> = { done: '完了', question: '質問', progress: '途中経過' };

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

/** start_session と、作業セッションへの send_to_session で、人へ許可を求める文（request）の上限（字数。コードポイントで数える）。超えたら・空なら許可待ちにせず、自動で拒否する */
export const APPROVAL_REQUEST_MAX = 300;

/** pending=許可待ち / approved=許可して作った・送った / rejected=拒否 / auto-rejected=許可を求める文が長すぎる・空で自動で拒否 / failed=許可したが作れなかった・送れなかった */
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'auto-rejected' | 'failed';

/**
 * 人の許可を待つ依頼。kind=start は start_session（無ければ start。種類を分ける前の分）、send は作業セッションへの send_to_session。
 * start の題名・機器・モデル・作業フォルダは、確かめて決めたもの（省略されたら既定）。send の題名は送り先の題名
 */
export interface Approval {
  id: string;
  kind?: 'start' | 'send';
  /** 頼んだセッション（メインかエージェント） */
  sessionId: string;
  /** start は渡す指示、send は送るメッセージ */
  prompt: string;
  /** 人へ許可を求める文（無ければ、この引数を足す前の分） */
  request?: string;
  title: string;
  /** send の送り先 */
  targetId?: string;
  modelId?: string;
  /** 作業するデバイス（無ければデバイスには入らない） */
  deviceId?: string;
  /** 作業フォルダ（デバイスを指したときは、そのデバイスの上のフォルダ） */
  cwd?: string;
  effort?: EffortLevel;
  status: ApprovalStatus;
  createdAt: string;
  closedAt?: string;
  /** 許可して作ったセッション */
  createdSessionId?: string;
  /** 作れなかった・送れなかったときの誤り */
  error?: string;
}

/** user=人 / answer=タスク画面からの返事 / session=別のセッションから / result=作ったセッションの結果 / approval=許可待ちの決着 / system=まとめて届いた */
export type InputSource = 'user' | 'answer' | 'session' | 'result' | 'approval' | 'system';

export interface TurnInput {
  text: string;
  source: InputSource;
  at: string;
  fromSessionId?: string;
}

/**
 * 頭が出す出来事の1件（Claude Code の stream-json の形。ほかの頭のプラグインも、この形に寄せて出す）。
 * 中身は出来事の種類や頭ごとにさまざまなので、仕組みが読む欄だけを書く。ほかの欄は、読む側が確かめてから使う
 */
export interface HeadEvent {
  /** 出来事の種類（system・assistant・user・result など） */
  type: string;
  subtype?: string;
  /** サブエージェントの中の出来事なら、その呼び出しの ID */
  parent_tool_use_id?: string | null;
  /** result: 最後の返答（エラーならその中身） */
  result?: unknown;
  /** result: エラーで終わったか */
  is_error?: boolean;
  /** result: このターンの費用（ドル） */
  total_cost_usd?: number;
  [key: string]: unknown;
}

export interface TurnData {
  turn: number;
  input: TurnInput;
  /** 頭が出した出来事（Claude Code の stream-json の形。1行1イベント） */
  events: HeadEvent[];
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
  /** 動いているターンにメッセージを差し込めるか（できなければ、ターンが終わるまで待たせる） */
  interject: boolean;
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
  kinds: ModelKind[];
  /** プラグインの設定の項目と、今の値 */
  settings: PluginSettingField[];
  values: Record<string, string>;
  /** 選べるモデルの一覧を出せるか */
  listModels: boolean;
  /** 複数のアカウントを持てるプラグインなら、そのアカウント */
  accounts?: AccountInfo[];
}

/** 頭のアカウントの1つ（画面に出す形） */
export interface AccountInfo {
  id: string;
  label: string;
  /** 使うアカウントか */
  active: boolean;
  /** ログインの種類（例: ログイン・トークン） */
  kindLabel: string;
  /** 契約の種類など */
  detail?: string;
  usage?: UsageSnapshot;
  usageError?: string;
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

/** プラグインが出すモデルの種類（設定画面の「種類」に並ぶ） */
export interface ModelKind {
  /** 設定に書く名前（例: claude・ollama・codex） */
  key: string;
  label: string;
  /** モデル名の欄の例 */
  placeholder: string;
  /** モデル名を空にしてよいか（空なら頭の既定） */
  nameOptional: boolean;
  /** 考える量（エフォート）を選べるか */
  effort: boolean;
}

/** ログインの様子（画面に出す） */
export interface LoginState {
  status: 'idle' | 'starting' | 'waiting' | 'checking' | 'done' | 'error';
  /** 開いて許可してもらう URL */
  url?: string;
  /** URL の先で入れてもらうコード（Codex のように、iris が出したコードを URL の先で入れる頭） */
  code?: string;
  /** 画面からコードを貼ってもらう必要があるか */
  needsCode?: boolean;
  message?: string;
}

/** 選べるモデルの1件（設定画面の候補に並ぶ） */
export interface ModelChoice {
  /** モデルの欄に入れる値 */
  name: string;
  label: string;
  description?: string;
}

/** 使用制限の1つの窓（5時間・週・月など） */
export interface UsageWindow {
  /** 使った割合（0〜100） */
  percent: number;
  /** リセットされる時刻。画面にそのまま出す文字（例: "12:00"、"11/14 12:00"） */
  resetsAt: string;
  /** 窓の呼び名（例: "5時間"）。無ければ画面側の既定（session=5時間、week=週） */
  label?: string;
}

/** 頭（プラグイン）が覗いて取れた、利用枠の様子（Claude・Codex・Ollama など。覗き方は頭ごとに違う） */
export interface UsageSnapshot {
  at: string;
  /** どの頭の利用枠か（画面に出す名前）。仕組みが埋める */
  label?: string;
  session?: UsageWindow;
  week?: UsageWindow;
}

export type DeviceOs = 'linux' | 'windows';

/** 登録したデバイス。作ったセッションは iris の側で動き、指されたデバイスに SSH で入って作業する */
export interface Device {
  /** 英数字と - だけ（メインが start_session で指す名前） */
  id: string;
  label: string;
  os: DeviceOs;
  host: string;
  port?: number;
  user: string;
  /** 作業フォルダの既定（空なら機器のホーム） */
  defaultCwd?: string;
  /** メモ（何に使う機器か）。メインにもそのまま見せる */
  note?: string;
  createdAt: string;
  /** 最後に確かめた結果 */
  check?: DeviceCheck;
}

export interface DeviceCheck {
  at: string;
  /** SSH でつながったか */
  ok: boolean;
  message: string;
}

export interface AppState {
  /** メインセッション。まだ一度も話していなければ無い */
  main?: SessionMeta;
  /** メインの専用フォルダ */
  mainDir: string;
  /** エージェント（作った順）。専用フォルダはそれぞれの cwd */
  teams: SessionMeta[];
  /** ファイル画面で見られる範囲。root: データの置き場所（絶対パス）/ hidden: その直下で見せないもの */
  files: { root: string; hidden: string[] };
  /** メインかエージェントが作ったセッション */
  sessions: SessionMeta[];
  devices: Device[];
  results: SessionResult[];
  todos: Todo[];
  /** start_session の許可待ちと、決着したもの（新しい分だけ。プロンプトは会話の記録の側にあるので送らない） */
  approvals: Omit<Approval, 'prompt'>[];
  models: ModelOption[];
  defaultModelId: string;
  /** 頭（プラグイン）ごとの利用枠。覗けたものだけ入る */
  usage?: Record<string, UsageSnapshot>;
  /** 再起動の予定（設定画面の「再起動」ボタン）。決まっていなければ無し */
  restart?: { reason: string; active: number; queued: number };
}

/** ファイル画面のフォルダの1件 */
export interface FileEntry {
  name: string;
  dir: boolean;
  /** ファイルのときだけ（バイト） */
  size?: number;
  mtime: string;
}

/** ファイル画面のフォルダ（GET /api/fs/list の答え）。path はデータの置き場所からの相対パス（置き場所そのものは ''） */
export interface FileListing {
  path: string;
  entries: FileEntry[];
  /** 多すぎて一部だけ */
  truncated?: boolean;
}

/**
 * ファイル画面のファイル（GET /api/fs/read の答え）。
 * markdown / text は text に中身。image は GET /api/fs/raw で読む。binary / large は中身なし（画面はサイズだけ出す）。dir はフォルダ（中身は GET /api/fs/list）
 */
export interface FileContent {
  path: string;
  name: string;
  size: number;
  mtime: string;
  kind: 'markdown' | 'text' | 'image' | 'binary' | 'large' | 'dir';
  text?: string;
}

/** /api/events が ping を送る間隔。画面は、これの1.5倍何も来なければ接続が止まったとみて繋ぎ直す */
export const EVENTS_PING_MS = 20_000;

export type ServerEvent =
  | { type: 'state'; state: AppState }
  | { type: 'turn-start'; sessionId: string; turn: number; input: TurnInput }
  | { type: 'session-event'; sessionId: string; turn: number; event: HeadEvent };

/** 設定画面で扱うモデル（config.json の models の1件） */
export interface ModelSetting {
  id: string;
  label: string;
  /** 種類（プラグインが出す。例: claude・codex） */
  kind: string;
  /** その種類でのモデル名（空ならその頭の既定） */
  name: string;
}

/** 作業セッションの既定（start_session でモデルを指さなかったとき）。決めていない項目は無し */
export interface WorkDefault {
  modelId?: string;
  effort?: EffortLevel;
}

/** 設定画面で扱う分（GET /api/settings の答え）。workDefault は決めていなければ空 */
export interface Settings {
  models: ModelSetting[];
  defaultModelId: string;
  workDefault: WorkDefault;
}

export interface CheckResult {
  ok: boolean;
  message: string;
}

/** 音声通話の設定（画面に出す分。API キーの中身は出さない） */
export interface CallSettings {
  /** OpenAI の API キーを設定してあるか */
  configured: boolean;
  /** Realtime のモデル名 */
  model: string;
  /** 読み上げの声 */
  voice: string;
  /** 選べるモデル */
  models: { id: string; label: string }[];
  /** 選べる声 */
  voices: string[];
}
