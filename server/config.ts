import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { HeadId } from '../shared/types.ts';
import { HOME_DIR, LEGACY_HOME_DIR, moveLegacyHome } from './migrate.ts';

/** この仕組みのソースコードの場所 */
export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** セッションに使うモデル。Ollama のモデルか、Claude（Anthropic）のモデルのどちらか */
const ModelSchema = z
  .object({
    id: z.string().trim().min(1, 'モデルのIDは必須'),
    label: z.string().trim().min(1, 'モデルの表示名は必須'),
    /** Ollama のモデル名（例: deepseek-v4.1-flash:cloud）。`ollama launch claude` と同じ設定で動かす */
    ollama: z.string().trim().optional(),
    /** Claude のモデル名（例: opus）。空なら Claude Code の既定 */
    claude: z.string().trim().optional(),
    /** Codex のモデル名（例: gpt-5.6）。空なら Codex の既定 */
    codex: z.string().trim().optional(),
  })
  .refine((m) => [m.ollama, m.claude, m.codex].filter((v) => v !== undefined).length === 1, {
    message: 'モデルは Ollama・Claude・Codex のどれか1つを指定する',
  })
  .refine((m) => m.ollama === undefined || m.ollama.length > 0, { message: 'Ollama のモデル名が空' });

const SettingsSchema = z
  .object({
    ollamaHost: z.string().trim().min(1).default('http://127.0.0.1:11434'),
    models: z.array(ModelSchema).min(1, 'モデルが1つも無い'),
    defaultModelId: z.string(),
  })
  .refine((s) => s.models.some((m) => m.id === s.defaultModelId), { message: '既定のモデルが一覧に無い' })
  .refine((s) => new Set(s.models.map((m) => m.id)).size === s.models.length, { message: 'モデルのIDが重複している' });

export type ModelConfig = z.infer<typeof ModelSchema>;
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

/** そのモデルを動かす頭。Claude と Ollama のモデルは Claude Code、Codex のモデルは Codex */
export const headOf = (m: ModelConfig | undefined): HeadId => (m?.codex !== undefined ? 'codex' : 'claude');

/** 古い形（command: ["claude", "--model", "opus"]）を今の形に直す */
function migrateModel(m: any): any {
  if (m.ollama !== undefined || m.claude !== undefined || m.codex !== undefined)
    return { id: m.id, label: m.label, ollama: m.ollama, claude: m.claude, codex: m.codex };
  const c: string[] = m.command ?? ['claude'];
  return { id: m.id, label: m.label, claude: c[1] === '--model' ? c[2] ?? '' : '' };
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
  const models = (raw.models?.length ? raw.models : [{ id: 'claude', label: 'Claude', claude: '' }]).map(migrateModel);
  const settings = SettingsSchema.parse({
    ollamaHost: raw.ollamaHost ?? process.env.OLLAMA_HOST,
    models,
    defaultModelId: raw.defaultModelId ?? models[0].id,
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

export function getSettings(cfg: Config): Settings {
  return { ollamaHost: cfg.ollamaHost, models: cfg.models, defaultModelId: cfg.defaultModelId };
}

/** 設定画面からの変更を確かめて config.json に書き、動いている設定にもすぐ反映する */
export function saveSettings(cfg: Config, input: unknown): Settings {
  const r = SettingsSchema.safeParse(input);
  if (!r.success) throw new Error(r.error.issues.map((i) => i.message).join('、'));
  const raw = { ...readRaw(), ...r.data };
  // もう使わない項目（記憶の仕組み・目覚まし）は書き戻さない
  for (const k of ['ownerName', 'memory', 'fallbackPatrolHours']) delete raw[k];
  const file = configFile();
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(raw, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
  Object.assign(cfg, r.data);
  return getSettings(cfg);
}

/** `ollama launch claude` が Claude Code に渡すのと同じ設定 */
export function ollamaEnv(host: string, model: string): Record<string, string> {
  const base = /^https?:\/\//.test(host) ? host : `http://${host}`;
  return {
    ANTHROPIC_BASE_URL: base.replace(/\/+$/, ''),
    ANTHROPIC_AUTH_TOKEN: 'ollama',
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
  };
}
