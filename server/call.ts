// 通話機能：音声→文字（Whisper base。small は2倍遅い）と、文字→音声（Google 翻訳の読み上げ）。
// OpenAI Realtime API は、サーバーで短時間だけ使えるトークンを作り、声のやり取りはブラウザと OpenAI の間で直接行う。

import path from 'node:path';
import { readJsonFile, writeJsonFile } from '../shared/jsonfile.ts';
import type { CallSettings } from '../shared/types.ts';

/** 読み上げ用に、記号やコードを落とす */
export function speakable(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' コードは省略。 ')
    .replace(/https?:\/\/\S+/g, ' リンク ')
    .replace(/[`*_#>|~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 長い文を、読み上げの上限（約200字）に収まる塊に分ける */
function chunks(text: string, max = 180): string[] {
  const out: string[] = [];
  let cur = '';
  for (const part of text.match(/[^。！？!?、,.\n]+[。！？!?、,.\n]*/g) ?? [text]) {
    if (cur && cur.length + part.length > max) {
      out.push(cur);
      cur = '';
    }
    cur += part;
    while (cur.length > max) {
      // サロゲートペア（絵文字など）の途中で切ると、encodeURIComponent が投げるので、その手前で切る
      const cut = /[\uD800-\uDBFF]/.test(cur[max - 1]) ? max - 1 : max;
      out.push(cur.slice(0, cut));
      cur = cur.slice(cut);
    }
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/** 文字を mp3 にする（Google 翻訳の読み上げ。キー不要。Edge の読み上げはこのサーバーから 403 で弾かれた） */
export async function synthesize(text: string): Promise<Buffer> {
  const qs = chunks(text);
  // 空の mp3 を返さない
  if (!qs.length) throw new Error('読み上げるテキストがありません');
  const parts = await Promise.all(
    qs.map(async (q) => {
      const res = await fetch(`https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=ja&q=${encodeURIComponent(q)}`, {
        headers: { 'user-agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`読み上げに失敗しました（${res.status}）`);
      return Buffer.from(await res.arrayBuffer());
    }),
  );
  return Buffer.concat(parts);
}

// ---- 音声認識（初回だけモデルを読み込む） ----
let asr: Promise<(audio: Float32Array, opts: object) => Promise<{ text: string }>> | undefined;

export function loadAsr(dataDir: string) {
  if (!asr) {
    const p = import('@huggingface/transformers').then(async ({ pipeline, env }) => {
      env.cacheDir = path.join(dataDir, 'models');
      return (await pipeline('automatic-speech-recognition', 'onnx-community/whisper-base', { dtype: 'q8' })) as any;
    });
    asr = p;
    // 失敗したら次に呼ばれたときにやり直す（受け皿は作ったときに1回だけ付ける。あとで作り直したものは消さない）
    p.catch(() => {
      if (asr === p) asr = undefined;
    });
  }
  return asr;
}

export function transcribe(audio: Float32Array, dataDir: string): Promise<string> {
  return loadAsr(dataDir).then(async (run) => (await run(audio, { language: 'japanese', task: 'transcribe' })).text.trim());
}

// ---- OpenAI Realtime（声の窓口） ----

/** Realtime で選べるモデル。mini を既定にして、料金を抑える */
export const REALTIME_MODELS = [
  { id: 'gpt-realtime-2.1-mini', label: 'gpt-realtime-2.1-mini（低コスト）' },
  { id: 'gpt-realtime-2.1', label: 'gpt-realtime-2.1（高性能）' },
] as const;

/** Realtime で選べる声。marin と cedar は日本語も自然 */
export const REALTIME_VOICES = ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse'] as const;

export const REALTIME_DEFAULT_MODEL = REALTIME_MODELS[0].id;
export const REALTIME_DEFAULT_VOICE = 'marin';

export interface CallConfig {
  model: string;
  voice: string;
}

/** config.json に書いてよい値か。知らない名前は既定に戻す */
export function normalizeCallConfig(input: { model?: unknown; voice?: unknown } | undefined): CallConfig {
  const model = typeof input?.model === 'string' && REALTIME_MODELS.some((m) => m.id === input.model) ? input.model : REALTIME_DEFAULT_MODEL;
  const voice = typeof input?.voice === 'string' && (REALTIME_VOICES as readonly string[]).includes(input.voice) ? input.voice : REALTIME_DEFAULT_VOICE;
  return { model, voice };
}

/** secrets.json のキー名（中身は画面にもログにも出さない） */
const OPENAI_KEY = 'openaiApiKey';

const secretsFile = (dataDir: string) => path.join(dataDir, 'secrets.json');

function readSecrets(dataDir: string): Record<string, unknown> {
  return readJsonFile<Record<string, unknown>>(secretsFile(dataDir), {});
}

export function hasOpenAiKey(dataDir: string): boolean {
  const value = readSecrets(dataDir)[OPENAI_KEY];
  return typeof value === 'string' && value.trim().length > 0;
}

export function openAiKey(dataDir: string): string {
  const value = readSecrets(dataDir)[OPENAI_KEY];
  return typeof value === 'string' ? value.trim() : '';
}

/** キーを保存する（空なら消す）。本人だけが読める権限で書く */
export function setOpenAiKey(dataDir: string, value: string): void {
  const key = value.trim();
  if (key.length > 512 || /\s/.test(key)) throw new Error('API キーの形が正しくありません');
  const secrets = readSecrets(dataDir);
  if (key) secrets[OPENAI_KEY] = key;
  else delete secrets[OPENAI_KEY];
  writeJsonFile(secretsFile(dataDir), secrets, { mode: 0o600 });
}

export function callSettings(dataDir: string, config: CallConfig): CallSettings {
  return {
    configured: hasOpenAiKey(dataDir),
    model: config.model,
    voice: config.voice,
    models: REALTIME_MODELS.map((m) => ({ id: m.id, label: m.label })),
    voices: [...REALTIME_VOICES],
  };
}

/** Realtime のモデルに渡す指示。雑談はその場で、iris の記憶や作業はツール越しに */
const REALTIME_INSTRUCTIONS = [
  'あなたは「iris」の声の窓口です。日本語で、短く自然に話してください。',
  '- 挨拶・雑談・簡単な質問には、その場で1〜2文で答える。長くても3文まで。',
  '- iris の記憶、過去の作業、予定、調べもの、ファイルや機器の操作、実際の作業の依頼は、必ず ask_iris ツールを呼び、返ってきた内容を声で短く伝える。自分で推測して答えない。',
  '- 記号・URL・箇条書き・コードは読み上げない。必要なときは「画面に出すね」のように言う。',
  '- 相手の話が終わったら、間を置かずに返す。',
].join('\n');

/** Realtime のモデルに持たせる、iris 本体へ渡す道具 */
const REALTIME_TOOLS = [
  {
    type: 'function',
    name: 'ask_iris',
    description:
      'iris 本体（Claude の通話専用セッション）に依頼して、記憶・調査・作業の結果を受け取る。iris にしか分からないことや、実際の作業が必要なときに使う。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'iris への依頼。話し言葉で、必要な文脈を含めて短く。' },
      },
      required: ['text'],
    },
  },
];

export interface RealtimeSession {
  /** ブラウザにだけ渡す、短時間で切れるトークン */
  value: string;
  expiresAt: number;
  model: string;
}

/** OpenAI に短時間だけ使えるトークンを作ってもらう。長く使える API キーはブラウザに渡さない */
export async function createRealtimeSession(dataDir: string, config: CallConfig): Promise<RealtimeSession> {
  const key = openAiKey(dataDir);
  if (!key) throw new Error('OpenAI の API キーが設定されていません。設定 → 「音声通話」で API キーを入力してください。');
  let res: Response;
  try {
    res = await fetch('https://api.openai.com/v1/realtime/client_secrets', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        expires_after: { anchor: 'created_at', seconds: 600 },
        session: {
          type: 'realtime',
          model: config.model,
          instructions: REALTIME_INSTRUCTIONS,
          output_modalities: ['audio'],
          tools: REALTIME_TOOLS,
          tool_choice: 'auto',
          audio: {
            input: {
              transcription: { model: 'gpt-4o-mini-transcribe', language: 'ja' },
              turn_detection: { type: 'server_vad', create_response: true, interrupt_response: true },
            },
            output: { voice: config.voice },
          },
        },
      }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    const reason = (e as Error).name === 'TimeoutError' ? '時間内に応答がありませんでした' : '接続できませんでした';
    throw new Error(`OpenAI に${reason}。ネットワークを確かめてください`);
  }
  const data = (await res.json().catch(() => ({}))) as { value?: unknown; expires_at?: unknown; error?: { message?: unknown } };
  if (!res.ok) {
    // 応答にキーが混ざっていても、そのまま画面へ出さない
    const raw = typeof data.error?.message === 'string' ? data.error.message : '';
    const masked = raw.replaceAll(key, '***').replace(/sk-[A-Za-z0-9_*-]{4,}/g, '***');
    const detail = masked ? `（${masked.slice(0, 300)}）` : '';
    const hint =
      res.status === 401
        ? 'OpenAI の API キーが正しくありません。設定 → 「音声通話」でキーを確かめてください'
        : res.status === 403
          ? 'この API キーでは Realtime を使えません。OpenAI の利用枠と権限を確かめてください'
          : res.status === 429
            ? 'OpenAI の利用枠が足りません。Billing の残高と上限を確かめてください'
            : res.status === 404
              ? `Realtime のモデル「${config.model}」が使えません。設定 → 「音声通話」でモデルを変えてください`
              : `OpenAI がエラーを返しました（${res.status}）`;
    throw new Error(`${hint}${detail}`);
  }
  if (typeof data.value !== 'string' || !data.value) throw new Error('OpenAI から一時トークンを受け取れませんでした');
  return { value: data.value, expiresAt: Number(data.expires_at) || 0, model: config.model };
}
