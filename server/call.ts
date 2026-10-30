// 通話機能：音声→文字（Whisper base。small は2倍遅い）と、文字→音声（Google 翻訳の読み上げ）

import path from 'node:path';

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
