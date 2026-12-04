// 画面からファイルを預ける。預けた先は、そのままセッションから読める場所。

import { useEffect, useRef, useState } from 'react';
import { CircleAlert, FileText, Loader2, Paperclip, X } from 'lucide-react';
import type { UploadedFile } from '../../../shared/types.ts';
import { UPLOAD_CHUNK, UnauthorizedError, uploadFile } from '../api.ts';
import { openLightbox } from './Images.tsx';

/** 添付したファイル。画像なら、手元のファイルから作ったサムネイルの URL を持つ */
interface Attached extends UploadedFile {
  preview?: string;
}

/** ブラウザで表示できる画像か（サムネイルを作る） */
const previewable = (f: File) => /^image\/(png|jpeg|gif|webp|avif|bmp|svg\+xml)$/.test(f.type);

/** 送っている途中の大きなファイル（小さいものは出さない） */
interface Sending {
  name: string;
  percent: number;
}

export interface Attachments {
  files: Attached[];
  busy: boolean;
  error: string;
  sending: Sending | null;
  cancel: () => void;
  pick: (list: File[]) => Promise<void>;
  remove: (path: string) => void;
  clear: () => void;
}

export function useAttachments(): Attachments {
  const [files, setFiles] = useState<Attached[]>([]);
  // サムネイルの URL は、外したとき・画面を離れたときに捨てる
  const urls = useRef(new Set<string>());
  useEffect(() => {
    const set = urls.current;
    return () => {
      set.forEach((u) => URL.revokeObjectURL(u));
      set.clear();
    };
  }, []);
  const drop = (list: Attached[]) =>
    list.forEach((f) => {
      if (!f.preview) return;
      URL.revokeObjectURL(f.preview);
      urls.current.delete(f.preview);
    });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sending, setSending] = useState<Sending | null>(null);
  const abort = useRef<AbortController | null>(null);

  const pick = async (list: File[]) => {
    if (!list.length) return;
    setBusy(true);
    setError('');
    const ctl = (abort.current = new AbortController());
    try {
      for (const file of list) {
        const big = file.size > UPLOAD_CHUNK;
        if (big) setSending({ name: file.name, percent: 0 });
        const up: Attached = await uploadFile(file, {
          signal: ctl.signal,
          onProgress: big ? (sent) => setSending({ name: file.name, percent: Math.floor((sent / file.size) * 100) }) : undefined,
        });
        setSending(null);
        if (previewable(file)) {
          up.preview = URL.createObjectURL(file);
          urls.current.add(up.preview);
        }
        setFiles((cur) => [...cur, up]);
      }
    } catch (e) {
      if (ctl.signal.aborted) return;
      // 通信が切れたとき fetch は TypeError（Failed to fetch など）で落ちる
      const why = e instanceof UnauthorizedError ? 'もう一度ログインしてください' : e instanceof TypeError ? 'サーバーに接続できません' : (e as Error).message;
      setError(`アップロードできませんでした: ${why}`);
    } finally {
      abort.current = null;
      setSending(null);
      setBusy(false);
    }
  };

  return {
    files,
    busy,
    error,
    sending,
    cancel: () => abort.current?.abort(),
    pick,
    remove: (p) => {
      drop(files.filter((f) => f.path === p));
      setFiles((cur) => cur.filter((f) => f.path !== p));
    },
    clear: () => {
      drop(files);
      setFiles([]);
    },
  };
}

/** 預けるファイルを選ぶボタン */
export function AttachButton({ up }: { up: Attachments }) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={ref}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          const picked = Array.from(e.target.files ?? []);
          e.target.value = '';
          void up.pick(picked);
        }}
      />
      <button
        type="button"
        className="icon-btn"
        title="ファイルを添付"
        aria-label="ファイルを添付"
        disabled={up.busy}
        onClick={() => ref.current?.click()}
      >
        {up.busy ? <Loader2 className="spin" size={16} /> : <Paperclip size={16} />}
      </button>
    </>
  );
}

/** 預けたファイルの一覧。画像はサムネイルで見せる（押すと拡大） */
export function AttachChips({ up }: { up: Attachments }) {
  const images = up.files.filter((f) => f.preview);
  const others = up.files.filter((f) => !f.preview);
  return (
    <>
      {images.length > 0 && (
        <div className="attach-thumbs">
          {images.map((f) => (
            <span key={f.path} className="attach-thumb" title={f.name}>
              <button type="button" className="attach-thumb-img" aria-label={`${f.name} を拡大`} onClick={() => openLightbox(f.preview!, f.name)}>
                <img src={f.preview} alt={f.name} />
              </button>
              <button type="button" className="attach-thumb-remove" aria-label={`${f.name} を添付から削除`} title="添付から削除" onClick={() => up.remove(f.path)}>
                <X size={12} strokeWidth={2.5} />
              </button>
            </span>
          ))}
        </div>
      )}
      {(others.length > 0 || up.sending) && (
        <div className="chips">
          {others.map((f) => (
            <span key={f.path} className="chip" title={f.path}>
              <FileText size={13} />
              {f.name}
              <button type="button" aria-label={`${f.name} を添付から削除`} title="添付から削除" onClick={() => up.remove(f.path)}>
                <X size={13} />
              </button>
            </span>
          ))}
          {up.sending && (
            <span className="chip" title={up.sending.name}>
              <Loader2 className="spin" size={13} />
              {up.sending.name}
              <span className="chip-progress">{up.sending.percent}%</span>
              <button type="button" aria-label={`${up.sending.name} のアップロードをキャンセル`} title="キャンセル" onClick={up.cancel}>
                <X size={13} />
              </button>
            </span>
          )}
        </div>
      )}
      {up.error && (
        <div className="form-error" role="alert">
          <CircleAlert size={14} />
          {up.error}
        </div>
      )}
    </>
  );
}
