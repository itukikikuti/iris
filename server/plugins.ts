// プラグイン（頭）を読み込んで持つ。
//
// プラグインは plugins/<名前>/ に置かれたパッケージで、package.json の "iris": { "plugin": "<入口>" } で入口を示す。
// 入口が default export する IrisPlugin を、本体はこの約束（shared/plugin.ts）だけを通して使う。
// 入れているかどうかは config.json の plugins（無ければ、見つかったものを全部）。

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { IrisHost, IrisPlugin, ModelKind } from '../shared/plugin.ts';
import type { ModelConfig } from './config.ts';
import type { ModelOption, PluginInfo } from '../shared/types.ts';
import type { App } from './app.ts';
import { APP_DIR, savePlugins } from './config.ts';
import { sshTools } from './devices.ts';

interface Loaded {
  plugin: IrisPlugin;
  dir: string;
  host: IrisHost;
}

/** プラグインを探す場所。同梱のもの（あとで、外から入れたものの置き場所も足す） */
const pluginRoots = () => [path.join(APP_DIR, 'plugins')];

export class Plugins {
  private app: App;
  private loaded = new Map<string, Loaded>();

  constructor(app: App) {
    this.app = app;
  }

  /** プラグインを探して読み込む（起きたときに一度） */
  async load(): Promise<void> {
    for (const root of pluginRoots()) {
      let dirs: string[] = [];
      try {
        dirs = fs.readdirSync(root);
      } catch {
        continue;
      }
      for (const name of dirs) {
        const dir = path.join(root, name);
        const pkgFile = path.join(dir, 'package.json');
        if (!fs.existsSync(pkgFile)) continue;
        try {
          const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
          const entry = pkg?.iris?.plugin;
          if (typeof entry !== 'string') continue;
          const mod = await import(pathToFileURL(path.join(dir, entry)).href);
          const plugin: IrisPlugin = mod.default;
          if (!plugin?.id || typeof plugin.run !== 'function') throw new Error('IrisPlugin を default export していない');
          if (this.loaded.has(plugin.id)) throw new Error(`同じ名前のプラグインがもうある: ${plugin.id}`);
          const host = this.hostFor(plugin.id);
          await plugin.setup?.(host);
          this.loaded.set(plugin.id, { plugin, dir, host });
          console.log(`[iris] プラグイン: ${plugin.id}（${plugin.label}）${this.isEnabled(plugin.id) ? '' : '・入れていない'}`);
        } catch (e) {
          console.error(`[iris] プラグインを読み込めなかった（${dir}）: ${(e as Error).message}`);
        }
      }
    }
  }

  /** プラグインに渡すもの */
  private hostFor(id: string): IrisHost {
    const { config } = this.app;
    const home = path.join(config.dataDir, 'plugins', id);
    fs.mkdirSync(home, { recursive: true });
    return {
      home,
      appDir: APP_DIR,
      get ollamaHost() {
        return config.ollamaHost;
      },
      changed: () => this.app.touch(),
      ssh: sshTools(config.dataDir),
    };
  }

  /** 見つかったプラグイン全部 */
  all(): IrisPlugin[] {
    return [...this.loaded.values()].map((l) => l.plugin);
  }

  isEnabled(id: string): boolean {
    const list = this.app.config.plugins;
    return this.loaded.has(id) && (list ? list.includes(id) : true);
  }

  /** 入れているプラグイン */
  enabled(): IrisPlugin[] {
    return this.all().filter((p) => this.isEnabled(p.id));
  }

  get(id: string): IrisPlugin | undefined {
    return this.loaded.get(id)?.plugin;
  }

  host(id: string): IrisHost {
    const l = this.loaded.get(id);
    if (!l) throw new Error(`プラグインが無い: ${id}`);
    return l.host;
  }

  /** 入れる・外す */
  setEnabled(id: string, on: boolean): void {
    if (!this.loaded.has(id)) throw new Error(`プラグインが無い: ${id}`);
    const now = new Set(this.app.config.plugins ?? [...this.loaded.keys()]);
    if (on) now.add(id);
    else now.delete(id);
    savePlugins(this.app.config, [...now]);
    this.app.touch();
  }

  /** その種類のモデルを動かすプラグイン（入れているものだけ） */
  forKind(kind: string): { plugin: IrisPlugin; kind: ModelKind } | undefined {
    for (const p of this.enabled()) {
      const k = p.kinds.find((x) => x.key === kind);
      if (k) return { plugin: p, kind: k };
    }
    return undefined;
  }

  /** そのモデルを動かすプラグイン。無ければ、なぜ使えないかを投げる */
  forModel(m: ModelConfig): IrisPlugin {
    const found = this.forKind(m.kind);
    if (found) return found.plugin;
    const owner = this.all().find((p) => p.kinds.some((k) => k.key === m.kind));
    throw new Error(
      owner
        ? `モデル「${m.label}」を動かすプラグイン「${owner.label}」を入れていない（プラグインの画面で入れる）`
        : `モデル「${m.label}」の種類「${m.kind}」を出すプラグインが無い`,
    );
  }

  /** 画面に出すプラグインの様子 */
  async info(): Promise<PluginInfo[]> {
    return Promise.all(
      this.all().map(async (p) => ({
        id: p.id,
        label: p.label,
        enabled: this.isEnabled(p.id),
        loggedIn: p.login ? await p.login.loggedIn(this.host(p.id)).catch(() => false) : true,
        login: p.login ? { needsCode: !!p.login.submit, secret: !!p.login.setSecret } : undefined,
        kinds: p.kinds,
        device: !!p.device,
      })),
    );
  }

  /** 画面に出すモデルの一覧（どの頭で動くか・その頭を入れているか。ログインの様子はプラグインの一覧で見る） */
  models(): ModelOption[] {
    return this.app.config.models.map((m) => {
      const found = this.forKind(m.kind);
      return {
        id: m.id,
        label: m.label,
        kind: m.kind,
        head: found?.plugin.id ?? '',
        effort: !!found?.kind.effort,
        ready: !!found,
      };
    });
  }
}
