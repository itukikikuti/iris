// iris のプラグイン（頭）の約束。
//
// iris の本体は、メイン・セッション・結果・ToDo・機器・画面を持ち、
// 実際に考えて動く部分（頭）はプラグインが受け持つ。本体はどの頭かを知らない。
//
// プラグインは1つのパッケージ（plugins/<名前>/ か、あとで外から入れたもの）で、package.json に
//   "iris": { "plugin": "index.ts" }
// と書き、その入口が IrisPlugin を default export する。
// プラグインは本体の中身には触らず、本体が渡すもの（IrisHost・PluginTurn）だけを使う。

import type { Readable, Writable } from 'node:stream';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AccountInfo, CheckResult, Device, EffortLevel, HeadEvent, LoginState, ModelChoice, ModelKind, PluginSettingField, UsageSnapshot } from './types.ts';

// ログインの様子・モデルの種類・出来事は画面でも使うので、types.ts に置いている
export type { HeadEvent, LoginState, ModelChoice, ModelKind, PluginSettingField };

/** 本体がプラグインに渡すもの */
export interface IrisHost {
  /** このプラグインが自分のもの（ログインなど）を置いてよい場所 */
  home: string;
  /** iris の本体（ソース）の場所 */
  appDir: string;
  /** このプラグインの設定（プラグインの画面で決めたもの。入れていない項目は既定の値） */
  settings(): Record<string, string>;
  /** 入れてあるほかのプラグインの設定とログイン（無ければ undefined） */
  peer(id: string): { settings: Record<string, string>; loggedIn(): Promise<boolean> } | undefined;
  /** 本体へ「様子が変わった」と知らせる（画面の更新） */
  changed(): void;
  /** 機器（SSH）の道具 */
  ssh: SshTools;
}

/** 本体が持つ、機器の上でものを動かす道具 */
export interface SshTools {
  /** 機器の上で1つのコマンドを動かし、終わるのを待つ */
  run(device: Device, command: string, input?: string | Uint8Array, timeoutMs?: number): Promise<{ code: number; stdout: string; stderr: string }>;
  /** Windows では PowerShell の処理を、そのまま渡せる形にする */
  ps(script: string): string;
  /**
   * 機器の上でプログラムを起こし、標準入出力でつなぐ（戻り値は ChildProcess と同じ形）。
   * 起こす前にスクリプトを置き、作業フォルダへ移り、環境変数を置いてから起こす
   */
  spawn(o: RemoteProgram): SpawnedProgram;
}

/** 機器の上で起こしたプログラム（ChildProcess もこの形を満たす） */
export interface SpawnedProgram {
  stdin: Writable;
  stdout: Readable;
  readonly killed: boolean;
  readonly exitCode: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  kill(signal: NodeJS.Signals): boolean;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  once(event: 'error', listener: (error: Error) => void): void;
  off(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  off(event: 'error', listener: (error: Error) => void): void;
}

export interface RemoteProgram {
  device: Device;
  /** プログラムの名前（PATH から探す）か、機器の上のパス */
  program: string;
  /** PATH に無いときに探す、ホームからの場所（例: .local/bin/claude） */
  fallbacks: string[];
  args: string[];
  env: Record<string, string>;
  /** 中身をそのまま環境変数にするファイル（ホームからの場所）。トークンなど、コマンドラインに載せたくないもの */
  envFiles?: Record<string, string>;
  cwd?: string;
  /**
   * 機器から iris 側へ届かせたい場所（ssh の逆向きの転送）。env に、機器から見た URL が入る。
   * port は機器の側で待つポート（引数に URL を書きたいときに、頭の側で先に決める。無ければ選ぶ）
   */
  forward?: { env: string; url: string; port?: number };
  signal?: AbortSignal;
  onStderr?: (text: string) => void;
}

/** 1ターン分の頼み */
export interface PluginTurn {
  session: {
    id: string;
    /** main=メインかエージェント（同じ制限で動かす） */
    role: 'main' | 'work';
    /** 作業フォルダ（機器の上ならその機器の上のパス。メインとエージェントなら専用フォルダ） */
    cwd: string;
    effort?: EffortLevel;
    /** 動かす機器（無ければ iris 自身） */
    device?: Device;
  };
  model: { id: string; kind: string; name: string };
  /** 頭に渡す文（頭を替えた直後は、これまでの会話の写しが前に付く） */
  prompt: string;
  /** この仕組みの約束（システムプロンプトに足す文） */
  instructions: string;
  /**
   * 画面に出す画像などを置いてよい場所（iris の上のフォルダ。まだ無いこともある）。
   * ここに置いたファイルは、このセッションの画像として画面から読める（例: 頭が作った画像を写しておき、出来事でそのパスを指す）
   */
  mediaDir: string;
  /** 会話を圧縮（要約）するときの指示。何を残し、何を忘れるか（頭が対応していれば使う） */
  compactInstructions?: string;
  /** iris の道具。SDK の中に渡せる頭は server()、URL で渡す頭は url を使う */
  tools: { server: () => McpServer; url: string };
  /** hook。頭はターンの終わりと道具を使う前に、これに聞く */
  hooks: {
    /** 結果を出さずに終えようとしたら、止めて渡す理由（無ければ止めない） */
    stop(stopHookActive: boolean): string | undefined;
    /** メインで、その道具を使ってよいか（理由を返したら断る） */
    toolUse(tool: string, input: unknown): string | undefined;
    /** hook を外のコマンドで動かす頭のための URL（name は stop か toolUse） */
    url(name: 'stop' | 'toolUse'): string;
  };
  abort: AbortController;
  /** 頭の stderr などを書き足す */
  log(text: string): void;
  /** 続ける会話の ID。無ければ新しく始める */
  resumeId?: string;
  /** 新しく始めるときに使う ID（頭が自分で決めるなら使わなくてよい） */
  newSessionId: string;
  /** 頭が会話の ID を決めた・分かったら知らせる */
  onSessionId(id: string): void;
  /** ターンの途中で考える量を変える窓口（できる頭だけ） */
  onLive?(ctl: { setEffort(e: EffortLevel | null): void }): void;
}

/** 機器ごとの、このプラグインの様子（機器の画面に出す） */
export interface DeviceStatus {
  ready: boolean;
  message: string;
}

export interface IrisPlugin {
  id: string;
  label: string;
  /** このプラグインが出すモデルの種類 */
  kinds: ModelKind[];
  /** プラグインの設定の項目（プラグインの画面に並ぶ） */
  settings?: PluginSettingField[];
  /** その種類で選べるモデルの一覧（設定画面の候補） */
  listModels?(kind: string, host: IrisHost): Promise<ModelChoice[]>;

  /** 起こされたときに一度だけ呼ばれる */
  setup?(host: IrisHost): void | Promise<void>;

  login?: {
    loggedIn(host: IrisHost): Promise<boolean>;
    /** ログインしていなくても動く（キーは要るときだけ貼る）か */
    optional?: boolean;
    /** 画面からのログインの流れ（できるプラグインだけ）。account を指せばそのアカウントのログインし直し、無ければアカウントを足す */
    state?(): LoginState;
    start?(host: IrisHost, account?: string): Promise<LoginState>;
    /** 画面から貼ってもらったコード */
    submit?(code: string): LoginState;
    cancel?(): void;
    /** 手でトークンやキーを貼る（できるプラグインだけ）。アカウントを持つプラグインでは、貼るとアカウントが1つ増える */
    setSecret?(host: IrisHost, value: string): Promise<void>;
    /** 貼る欄の説明 */
    secret?: { label: string; placeholder: string; help?: string };
  };

  /**
   * 複数のアカウント（Orca と同じ形。アカウントごとに専用のフォルダを持ち、使うアカウントを切り替える）。
   * 切り替えは次に起こすものから効く
   */
  accounts?: {
    list(host: IrisHost): Promise<AccountInfo[]>;
    activate(host: IrisHost, id: string): Promise<void>;
    remove(host: IrisHost, id: string): Promise<void>;
    rename(host: IrisHost, id: string, label: string): Promise<void>;
    /** そのアカウントの使用量を覗き直す */
    refreshUsage(host: IrisHost, id: string): Promise<void>;
  };

  /** 1ターン動かし、出来事（Claude Code の stream-json の形）を順に返す。最後に type: 'result' を1つ出す */
  run(turn: PluginTurn, host: IrisHost): AsyncGenerator<HeadEvent>;

  /** 設定画面の「確かめる」 */
  checkModel?(model: { kind: string; name: string }, host: IrisHost): Promise<CheckResult>;

  /** 使える量の残りを覗く（できるプラグインだけ。作ったセッションが答えを出し終えたあとに呼ぶ） */
  checkUsage?(host: IrisHost): Promise<UsageSnapshot | undefined | null>;
  /** 自分のセッションを持たないプラグインが、利用枠をこの間隔（ミリ秒）で本体に覗かせる */
  usagePollMs?: number;

  /** 機器の上で動かすための準備（できるプラグインだけ） */
  device?: {
    status(device: Device, host: IrisHost): Promise<DeviceStatus>;
    /** 機器にこの頭を入れる */
    install?(device: Device, host: IrisHost): Promise<string>;
    /** 機器にログインを配る */
    prepare?(device: Device, host: IrisHost): Promise<void>;
  };
}
