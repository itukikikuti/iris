// iris のプラグイン（頭）の約束。
//
// iris の本体は、メイン・セッション・結果・ToDo・デバイス・画面を持ち、
// 実際に考えて動く部分（頭）はプラグインが受け持つ。本体はどの頭かを知らない。
//
// プラグインは1つのパッケージ（plugins/<名前>/ か、あとで外から入れたもの）で、package.json に
//   "iris": { "plugin": "index.ts" }
// と書き、その入口が IrisPlugin を default export する。
// プラグインは本体の中身には触らず、本体が渡すもの（IrisHost・PluginTurn）だけを使う。

import type { AccountInfo, CheckResult, EffortLevel, HeadEvent, LoginState, ModelChoice, ModelKind, PluginSettingField, UsageSnapshot } from './types.ts';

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
}

/** 1ターン分の頼み */
export interface PluginTurn {
  session: {
    id: string;
    /** main=メインかエージェント（同じ制限で動かす） */
    role: 'main' | 'work';
    /** 作業フォルダ（メインとエージェントなら専用フォルダ） */
    cwd: string;
    effort?: EffortLevel;
  };
  model: { id: string; kind: string; name: string };
  /** 頭に渡す文（頭を替えた直後は、これまでの会話の写しが前に付く） */
  prompt: string;
  /** この仕組みの約束（システムプロンプトに足す文。デバイスで作業するセッションなら、そのデバイスへの入り方も入っている） */
  instructions: string;
  /**
   * 画面に出す画像などを置いてよい場所（iris の上のフォルダ。まだ無いこともある）。
   * ここに置いたファイルは、このセッションの画像として画面から読める（例: 頭が作った画像を写しておき、出来事でそのパスを指す）
   */
  mediaDir: string;
  /** 会話を圧縮（要約）するときの指示。何を残し、何を忘れるか（頭が対応していれば使う） */
  compactInstructions?: string;
  /** iris の道具（MCP の URL） */
  tools: { url: string };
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

  /**
   * 1ターン動かし、出来事（Claude Code の stream-json の形）を順に返す。最後に type: 'result' を1つ出す。
   * 書いている途中の文字は stream_event（content_block_delta の text_delta・thinking_delta）で出してよい（画面に流すだけで残さない。かたまりが完成したら assistant を出す）
   */
  run(turn: PluginTurn, host: IrisHost): AsyncGenerator<HeadEvent>;

  /**
   * 動いているターン（run に渡した turn）に、作業を止めずにメッセージを差し込む（できるプラグインだけ）。
   * 差し込めたら true。頭が読んだら、書いた文のまま user の出来事を isReplay 付きで出す。差し込めない状態なら false（本体は待ち行列に積む）
   */
  inject?(turn: PluginTurn, text: string): boolean;

  /** 設定画面の「確かめる」 */
  checkModel?(model: { kind: string; name: string }, host: IrisHost): Promise<CheckResult>;

  /** 使える量の残りを覗く（できるプラグインだけ。作ったセッションが答えを出し終えたあとに呼ぶ） */
  checkUsage?(host: IrisHost): Promise<UsageSnapshot | undefined | null>;
  /** 自分のセッションを持たないプラグインが、利用枠をこの間隔（ミリ秒）で本体に覗かせる */
  usagePollMs?: number;
}
