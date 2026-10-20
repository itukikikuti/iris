import type { AppState, ServerEvent } from '../shared/types.ts';
import type { Config } from './config.ts';
import { mainDir } from './folder.ts';
import { irisDevice } from './devices.ts';
import { McpHttp } from './mcp-http.ts';
import { Photos } from './photos.ts';
import { Plugins } from './plugins.ts';
import { Runner } from './runner.ts';
import { Store } from './store.ts';

/** 体の部品をまとめたもの */
export class App {
  config: Config;
  store: Store;
  runner: Runner;
  /** iris の道具と hook を HTTP で出す入り口（Codex の頭が使う） */
  mcpHttp = new McpHttp();
  /** プラグイン（頭） */
  plugins: Plugins;
  /** Google フォトからの取り込み */
  photos: Photos;
  /** 画面（SSE）への送り口。接続ごとに1つ */
  clients = new Set<(data: string) => void>();
  private stateTimer: NodeJS.Timeout | undefined;

  constructor(config: Config) {
    this.config = config;
    this.store = new Store(config.dataDir);
    this.plugins = new Plugins(this);
    this.photos = new Photos(this);
    this.runner = new Runner(this);
    this.store.on('change', () => this.touch());
  }

  state(): AppState {
    const { store, config } = this;
    const sessions = store.sessions
      .filter((s) => s.role === 'work')
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .filter((s, i) => i < 300 || s.status === 'running');
    const closed = store.todos
      .filter((t) => t.status === 'done')
      .sort((a, b) => (b.closedAt ?? '').localeCompare(a.closedAt ?? ''))
      .slice(0, 100);
    return {
      main: store.main(),
      mainDir: mainDir(config),
      sessions,
      devices: [irisDevice(config), ...store.devices],
      results: store.results,
      todos: [...store.todos.filter((t) => t.status === 'open'), ...closed],
      models: this.plugins.models(),
      defaultModelId: config.defaultModelId,
      usage: store.usage,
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
