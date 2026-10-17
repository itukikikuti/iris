import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { EFFORT_LEVELS } from '../shared/types.ts';
import { HOME_DIR, LEGACY_HOME_DIR, moveLegacyHome } from './migrate.ts';

/** この仕組みのソースコードの場所 */
export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * セッションに使うモデル。種類（kind）はプラグインが出す（Claude プラグインは claude、Codex プラグインは codex、OpenCode プラグインは opencode）。
 * name はその種類でのモデル名（空ならその頭の既定）
 */
const ModelSchema = z.object({
  id: z.string().trim().min(1, 'モデルのIDは必須'),
  label: z.string().trim().min(1, 'モデルの表示名は必須'),
  kind: z.string().trim().min(1, 'モデルの種類が空'),
  name: z.string().trim().default(''),
});

const WorkDefaultSchema = z.object({
  modelId: z.string().optional(),
  effort: z.enum(EFFORT_LEVELS).optional(),
});

const SettingsSchema = z
  .object({
    models: z.array(ModelSchema).min(1, 'モデルが1つも無い'),
    defaultModelId: z.string(),
    /** 入れているプラグイン（無ければ、同梱のものを全部） */
    plugins: z.array(z.string()).optional(),
    /** プラグインごとの設定（プラグインの画面で決める） */
    pluginSettings: z.record(z.string(), z.record(z.string(), z.string())).default({}),
    /** start_session の既定（モデルを指さなかったときのモデルと、エフォート）。無ければ今まで通り */
    workDefault: WorkDefaultSchema.optional(),
  })
  .refine((s) => s.models.some((m) => m.id === s.defaultModelId), { message: '既定のモデルが一覧に無い' })
  .refine((s) => new Set(s.models.map((m) => m.id)).size === s.models.length, { message: 'モデルのIDが重複している' });

export type ModelConfig = z.infer<typeof ModelSchema>;
export type WorkDefault = z.infer<typeof WorkDefaultSchema>;
export type Settings = z.infer<typeof SettingsSchema>;

export interface Config extends Settings {
  host: string;
  port: number;
  dataDir: string;
  defaultCwd: string;
  timezone: string;
  authToken: string;
}

function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
}

/** データの置き場所（~/.iris）。以前の名前の ~/.allama があれば、最初に呼ばれたときに移す */
let home: string | undefined;
const homeDir = (): string => (home ??= moveLegacyHome());

/** 設定の置き場所。版のフォルダの外（データと同じ ~/.iris）に置く。新しい版に入れ替えても残るように */
export const defaultConfigFile = (): string => path.join(homeDir(), 'config.json');

/** 人が場所を決めているとき（以前の名前の ALLAMA_CONFIG も受ける） */
const configOverride = (): string | undefined => process.env.IRIS_CONFIG ?? process.env.ALLAMA_CONFIG;

const configFile = (): string => configOverride() ?? defaultConfigFile();

/** 以前の場所（本体のフォルダ）の config.json を、新しい場所へ移す。場所を人に決められているときは触らない */
function migrateConfigFile(): void {
  if (configOverride()) return;
  const file = defaultConfigFile();
  if (fs.existsSync(file)) return;
  const legacy = path.join(APP_DIR, 'config.json');
  if (!fs.existsSync(legacy)) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(legacy, file);
    fs.unlinkSync(legacy);
    console.log(`[iris] 設定を ${file} へ移した`);
  } catch (e: any) {
    console.log(`[iris] 設定を移せなかった（${legacy}）: ${e.message}`);
  }
}

function readRaw(): any {
  const file = configFile();
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
}

/**
 * 古い形（ollama・claude・codex の欄、さらに古い command: ["claude", "--model", "opus"]）を、種類と名前の形に直す。
 * Ollama のモデルは、Claude Code ではなく OpenCode で動かす（OpenCode では「ollama/モデル名」）
 */
function migrateModel(m: any): any {
  const ollama = m.kind === 'ollama' ? m.name : m.kind ? undefined : m.ollama;
  if (ollama !== undefined) return { id: m.id, label: m.label, kind: 'opencode', name: `ollama/${ollama}` };
  if (m.kind) return { id: m.id, label: m.label, kind: m.kind, name: m.name ?? '' };
  if (m.codex !== undefined) return { id: m.id, label: m.label, kind: 'codex', name: m.codex };
  if (m.claude !== undefined) return { id: m.id, label: m.label, kind: 'claude', name: m.claude };
  const c: string[] = m.command ?? ['claude'];
  return { id: m.id, label: m.label, kind: 'claude', name: c[1] === '--model' ? c[2] ?? '' : '' };
}

/**
 * 置き場所を移したあとも、config.json の dataDir が以前の場所（~/.allama）を指していたら、新しい場所に直す。
 * そのままだと、移したデータを置き去りにして空の ~/.allama で始めてしまう
 */
function fixLegacyDataDir(raw: any): void {
  if (typeof raw.dataDir !== 'string' || homeDir() !== HOME_DIR) return;
  if (path.resolve(APP_DIR, expandHome(raw.dataDir)) !== LEGACY_HOME_DIR) return;
  raw.dataDir = '~/.iris';
  try {
    const file = configFile();
    fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(raw, null, 2)}\n`);
    fs.renameSync(`${file}.tmp`, file);
    console.log(`[iris] config.json の dataDir を ~/.iris に直した`);
  } catch (e: any) {
    console.log(`[iris] config.json の dataDir を直せなかった（今回は ~/.iris を使う）: ${e.message}`);
  }
}

export function loadConfig(): Config {
  homeDir();
  migrateConfigFile();
  const raw = readRaw();
  fixLegacyDataDir(raw);
  const models = (raw.models?.length ? raw.models : [{ id: 'claude', label: 'Claude', kind: 'claude', name: '' }]).map(migrateModel);
  // 以前は Ollama の場所を全体の設定に持っていた。今は OpenCode プラグインの設定
  const pluginSettings = { ...(raw.pluginSettings ?? {}) };
  if (typeof raw.ollamaHost === 'string' && !pluginSettings.opencode?.ollamaHost) pluginSettings.opencode = { ...pluginSettings.opencode, ollamaHost: raw.ollamaHost };
  const settings = SettingsSchema.parse({
    models,
    defaultModelId: raw.defaultModelId ?? models[0].id,
    plugins: Array.isArray(raw.plugins) ? raw.plugins : undefined,
    pluginSettings,
    workDefault: raw.workDefault,
  });
  return {
    ...settings,
    // docker の中では外から開けるように、環境変数で待ち受け場所を決める（設定より強い）
    host: process.env.IRIS_HOST ?? raw.host ?? '127.0.0.1',
    port: raw.port ?? 3170,
    dataDir: raw.dataDir ? path.resolve(APP_DIR, expandHome(raw.dataDir)) : homeDir(),
    defaultCwd: path.resolve(APP_DIR, expandHome(raw.defaultCwd ?? '~')),
    timezone: raw.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    authToken: raw.authToken ?? '',
  };
}

/** 設定画面で扱う分（モデルの一覧と既定） */
export function getSettings(cfg: Config): { models: ModelConfig[]; defaultModelId: string; workDefault: WorkDefault } {
  return { models: cfg.models, defaultModelId: cfg.defaultModelId, workDefault: cfg.workDefault ?? {} };
}

/** config.json の一部を書き換える（もう使わない項目は書き戻さない） */
function writeRaw(patch: Record<string, unknown>): void {
  const raw = { ...readRaw(), ...patch };
  for (const k of ['ownerName', 'memory', 'fallbackPatrolHours', 'ollamaHost']) delete raw[k];
  const file = configFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(raw, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
}

/** 入れているプラグインを変えて config.json に書く */
export function savePlugins(cfg: Config, plugins: string[]): void {
  writeRaw({ plugins });
  cfg.plugins = plugins;
}

/** プラグインの設定を変えて config.json に書く */
export function savePluginSettings(cfg: Config, id: string, values: Record<string, string>): void {
  cfg.pluginSettings = { ...cfg.pluginSettings, [id]: values };
  writeRaw({ pluginSettings: cfg.pluginSettings });
}

/** 設定画面からの変更を確かめて config.json に書き、動いている設定にもすぐ反映する */
export function saveSettings(cfg: Config, input: unknown): ReturnType<typeof getSettings> {
  // 入れているプラグインとその設定は、設定画面からは変えない（プラグインの画面で変える）
  const r = SettingsSchema.safeParse({ ...(input as object), plugins: cfg.plugins, pluginSettings: cfg.pluginSettings, workDefault: cfg.workDefault });
  if (!r.success) throw new Error(r.error.issues.map((i) => i.message).join('、'));
  const { models, defaultModelId } = r.data;
  writeRaw({ models, defaultModelId });
  Object.assign(cfg, { models, defaultModelId });
  return getSettings(cfg);
}

/** 作業セッションの既定を変えて config.json に書く（空なら未設定に戻す） */
export function saveWorkDefault(cfg: Config, input: unknown): WorkDefault {
  const r = WorkDefaultSchema.safeParse(input);
  if (!r.success) throw new Error(r.error.issues.map((i) => i.message).join('、'));
  const { modelId, effort } = r.data;
  if (modelId && !cfg.models.some((m) => m.id === modelId)) throw new Error(`知らないモデル: ${modelId}`);
  const wd: WorkDefault = { ...(modelId ? { modelId } : {}), ...(effort ? { effort } : {}) };
  cfg.workDefault = Object.keys(wd).length ? wd : undefined;
  writeRaw({ workDefault: cfg.workDefault });
  return wd;
}
