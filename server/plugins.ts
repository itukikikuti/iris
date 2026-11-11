// プラグイン（頭）を読み込んで持つ。
//
// プラグインは plugins/<名前>/ に置かれたパッケージで、package.json の "iris": { "plugin": "<入口>" } で入口を示す。
// 入口が default export する IrisPlugin を、本体はこの約束（shared/plugin.ts）だけを通して使う。
// 入れているかどうかは config.json の plugins（無ければ、見つかったものを全部）。

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { IrisHost, IrisPlugin, ModelChoice, ModelKind } from '../shared/plugin.ts';
import type { ModelConfig } from './config.ts';
import type { ModelOption, PluginInfo } from '../shared/types.ts';
import type { App } from './app.ts';
import { APP_DIR, savePluginSettings, savePlugins } from './config.ts';
import { sshTools } from './devices.ts';

interface Loaded {
  plugin: IrisPlugin;
  dir: string;
  host: IrisHost;
}

/** プラグインを探す場所。同梱のもの（あとで、外から入れたものの置き場所も足す） */
const pluginRoots = () => [path.join(APP_DIR, 'plugins')];

/** まとめて取り直すとき、直前に取れたばかりのものは省く長さ（連打よけ） */
const RECENT_USAGE_MS = 15_000;

export class Plugins {
  private app: App;
  private loaded = new Map<string, Loaded>();
  /** 取得中のプラグインは、同じ Promise を返して重ねて起こさない */
  private usageInflight = new Map<string, Promise<void>>();
  /** プラグインごと、最後に取得を試した時刻（連打よけに使う） */
  private usageCheckedAt = new Map<string, number>();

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
          if (plugin.checkUsage && plugin.usagePollMs) {
            setTimeout(() => void this.refreshUsage(plugin.id), 3000).unref();
            setInterval(() => void this.refreshUsage(plugin.id), plugin.usagePollMs).unref();
          }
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
      settings: () => this.values(id),
      peer: (other) => {
        const o = this.isEnabled(other) ? this.get(other) : undefined;
        if (!o) return undefined;
        return { settings: this.values(other), loggedIn: () => (o.login ? o.login.loggedIn(this.host(other)).catch(() => false) : Promise.resolve(true)) };
      },
      changed: () => this.app.touch(),
      ssh: sshTools(config.dataDir),
    };
  }

  /** プラグインの設定の今の値（入れていない項目は既定の値） */
  values(id: string): Record<string, string> {
    const saved = this.app.config.pluginSettings[id] ?? {};
    const out: Record<string, string> = {};
    for (const f of this.get(id)?.settings ?? []) out[f.key] = saved[f.key]?.trim() || f.default || '';
    return out;
  }

  /**
   * 起き直した直後に名前が引けるまで待つ相手（入れているプラグインの設定にある URL の名前。docker の ollama など）。
   * IP で書いたものと localhost は名前を引かないので外す
   */
  hostsToWaitFor(): string[] {
    const names = new Set<string>();
    for (const p of this.enabled()) {
      for (const v of Object.values(this.values(p.id))) {
        try {
          const { hostname } = new URL(v);
          if (hostname && hostname !== 'localhost' && !/^[\d.]+$|:/.test(hostname)) names.add(hostname);
        } catch {
          // URL でない設定
        }
      }
    }
    return [...names];
  }

  /** プラグインの設定を変える（項目に無いものは捨てる） */
  setValues(id: string, input: Record<string, unknown>): Record<string, string> {
    const p = this.get(id);
    if (!p) throw new Error(`プラグインが見つかりません: ${id}`);
    const values: Record<string, string> = {};
    for (const f of p.settings ?? []) if (typeof input[f.key] === 'string') values[f.key] = (input[f.key] as string).trim();
    savePluginSettings(this.app.config, id, values);
    this.app.touch();
    return this.values(id);
  }

  /** その種類で選べるモデルの一覧 */
  async listModels(kind: string): Promise<ModelChoice[]> {
    const found = this.forKind(kind) ?? this.all().map((plugin) => ({ plugin })).find((x) => x.plugin.kinds.some((k) => k.key === kind));
    if (!found?.plugin.listModels) return [];
    return found.plugin.listModels(kind, this.host(found.plugin.id));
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

  /**
   * 利用枠を覗いて store に置く（入れていないもの・取れないものは何もしない）。
   * 同じプラグインの取得が既に走っていれば、新しく起こさずその Promise を返す（定期・ターン終わり・手動が重なっても子プロセスが増えないように）
   */
  async refreshUsage(id: string): Promise<void> {
    const inflight = this.usageInflight.get(id);
    if (inflight) return inflight;
    const promise = this.doRefreshUsage(id).finally(() => this.usageInflight.delete(id));
    this.usageInflight.set(id, promise);
    return promise;
  }

  private async doRefreshUsage(id: string): Promise<void> {
    const p = this.get(id);
    if (!p?.checkUsage || !this.isEnabled(id)) return;
    try {
      const usage = await p.checkUsage(this.host(id));
      if (usage) this.app.store.setUsage(id, { ...usage, label: await this.usageLabel(p) });
      else if (usage === null) this.app.store.clearUsage(id);
    } catch {
      // 取れなかったら前の値のまま
    } finally {
      this.usageCheckedAt.set(id, Date.now());
    }
  }

  /** 入れていて使用量を持てるプラグインを並行に取り直す。直前（15秒以内）に取れたばかりのものは省く */
  async refreshAllUsage(): Promise<void> {
    const targets = this.enabled().filter((p) => p.checkUsage && Date.now() - (this.usageCheckedAt.get(p.id) ?? 0) >= RECENT_USAGE_MS);
    await Promise.all(targets.map((p) => this.refreshUsage(p.id)));
  }

  /** 画面の上に出す利用枠の名前（アカウントを持つプラグインは、使っているアカウントも添える） */
  async usageLabel(p: IrisPlugin): Promise<string> {
    const active = p.accounts ? (await p.accounts.list(this.host(p.id)).catch(() => [])).find((a) => a.active) : undefined;
    return active ? `${p.label}（${active.label}）` : p.label;
  }

  get(id: string): IrisPlugin | undefined {
    return this.loaded.get(id)?.plugin;
  }

  host(id: string): IrisHost {
    const l = this.loaded.get(id);
    if (!l) throw new Error(`プラグインが見つかりません: ${id}`);
    return l.host;
  }

  /** 入れる・外す */
  setEnabled(id: string, on: boolean): void {
    if (!this.loaded.has(id)) throw new Error(`プラグインが見つかりません: ${id}`);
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
        ? `モデル「${m.label}」を実行するプラグイン「${owner.label}」がインストールされていません（プラグイン画面でインストールしてください）`
        : `モデル「${m.label}」の種類「${m.kind}」に対応するプラグインがありません`,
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
        login: p.login
          ? {
              start: !!p.login.start,
              needsCode: !!p.login.submit,
              optional: !!p.login.optional,
              secret: p.login.setSecret ? (p.login.secret ?? { label: 'トークンを貼り付け', placeholder: 'トークン' }) : undefined,
            }
          : undefined,
        kinds: p.kinds,
        device: !!p.device,
        settings: p.settings ?? [],
        values: this.values(p.id),
        listModels: !!p.listModels,
        accounts: p.accounts ? await p.accounts.list(this.host(p.id)).catch(() => []) : undefined,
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
        name: m.name,
        head: found?.plugin.id ?? '',
        effort: !!found?.kind.effort,
        ready: !!found,
      };
    });
  }
}
