import type { AppState, ServerEvent, SessionMeta } from '../shared/types.ts';
import type { Config } from './config.ts';
import { mainDir } from './folder.ts';
import { HIDDEN_ENTRIES } from './files.ts';
import { irisDevice } from './devices.ts';
import { McpHttp } from './mcp-http.ts';
import { Plugins } from './plugins.ts';
import { Runner } from './runner.ts';
import { Store } from './store.ts';
import { firstLine } from './util.ts';

/** 画面が使うのは、待っているメッセージの件数だけ。中身（長い文になりうる）は送らず、短く切る */
const slim = (s: SessionMeta): SessionMeta => (s.queue.length ? { ...s, queue: s.queue.map((q) => ({ ...q, text: firstLine(q.text, 80) })) } : s);

/** 体の部品をまとめたもの */
export class App {
  config: Config;
  store: Store;
  runner: Runner;
  /** iris の道具と hook を HTTP で出す入り口（頭が使う） */
  mcpHttp = new McpHttp();
  /** プラグイン（頭） */
  plugins: Plugins;
  /** 画面（SSE）への送り口。接続ごとに1つ */
  clients = new Set<(data: string) => void>();
  private stateTimer: NodeJS.Timeout | undefined;

  constructor(config: Config) {
    this.config = config;
    this.store = new Store(config.dataDir);
    this.plugins = new Plugins(this);
    this.runner = new Runner(this);
    this.store.on('change', () => this.touch());
  }

  state(): AppState {
    const { store, config } = this;
    const main = store.main();
    const sessions = store.sessions
      .filter((s) => s.role === 'work')
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .filter((s, i) => i < 300 || s.status === 'running')
      .map(slim);
    // 結果は、画面に出すセッションの分だけ（一覧から外れた古いセッションの結果は、タスク画面にも出ない）
    const shown = new Set(sessions.map((s) => s.id));
    const closed = store.todos
      .filter((t) => t.status === 'done')
      .sort((a, b) => (b.closedAt ?? '').localeCompare(a.closedAt ?? ''))
      .slice(0, 100);
    // 許可待ちは全部、決着したものは新しい 200 件だけ（古いカードは、ふつうの道具の表示に戻る）
    const settled = store.approvals.filter((a) => a.status !== 'pending').slice(-200);
    const approvals = [...store.approvals.filter((a) => a.status === 'pending'), ...settled].map(({ prompt: _, ...a }) => a);
    return {
      main: main && slim(main),
      mainDir: mainDir(config),
      teams: store
        .leads()
        .filter((s) => s.team)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map(slim),
      files: { root: config.dataDir, hidden: HIDDEN_ENTRIES },
      sessions,
      devices: [irisDevice(config), ...store.devices],
      results: store.results.filter((r) => shown.has(r.sessionId)),
      todos: [...store.todos.filter((t) => t.status === 'open'), ...closed],
      approvals,
      models: this.plugins.models(),
      defaultModelId: config.defaultModelId,
      usage: store.usage,
      /** 再起動の予定（設定画面の「再起動」ボタン）。決まっていなければ無し */
      restart: this.runner.restartInfo(),
    };
  }

  emit(ev: ServerEvent): void {
    const data = JSON.stringify(ev);
    for (const send of this.clients) send(data);
  }

  /** 状態が変わったことを画面に知らせる */
  touch(): void {
    if (this.stateTimer) return;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = undefined;
      this.emit({ type: 'state', state: this.state() });
    }, 80);
  }
}
