import { useRef, type KeyboardEvent } from 'react';

/** compositionend の直後に来る、変換確定の Enter（Safari）を無視する猶予 */
const COMPOSE_GRACE_MS = 50;

/**
 * 送信用テキスト欄のキー操作。Enter（と ⌘/Ctrl + Enter）で送信、Shift + Enter で改行。
 * IME の変換中・変換確定の Enter では送信しない。
 * `send` は送信できない状態（空・アップロード中など）なら何もしないこと。
 */
export function useSendKey(send: () => void) {
  const endedAt = useRef(0);
  return {
    onCompositionStart: () => {
      endedAt.current = 0;
    },
    onCompositionEnd: () => {
      endedAt.current = Date.now();
    },
    onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key !== 'Enter' || e.shiftKey || e.altKey) return;
      // 変換中（keyCode 229 は isComposing が立たないブラウザ向け）
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      // Safari: 変換確定の Enter は compositionend の後、isComposing=false で届く
      if (Date.now() - endedAt.current < COMPOSE_GRACE_MS) return;
      e.preventDefault();
      send();
    },
  };
}
