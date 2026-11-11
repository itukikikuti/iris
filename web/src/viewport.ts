// 見えている範囲（visualViewport）に画面を合わせる。ソフトウェアキーボードが出ても、上の見出し・会話・入力欄・ワークスペースが見えたままにする。
// Android Chrome などは index.html の interactive-widget=resizes-content で、キーボードの分だけページの高さ（レイアウトの viewport）が縮むので、ここは何もしない（値が 0 になる）。
// iOS Safari など、見えている範囲だけが縮むブラウザでは、次の CSS 変数で合わせる:
//   --app-h    見えている範囲の高さ（100dvh の代わり）
//   --vv-top   見えている範囲の上端（ページがキーボードの分ずらされたとき、上に固定するものをその分下げる）
//   --kb-inset 下からキーボードに隠れている高さ（下に固定するものをその分上げる）
// ワークスペースのパネルの大きさも、同じ値（useAppViewport）で決める。

import { useSyncExternalStore } from 'react';

export interface AppViewport {
  /** 画面の幅 */
  w: number;
  /** 見えている範囲の高さ */
  h: number;
}

let current: AppViewport = { w: window.innerWidth, h: window.innerHeight };
const listeners = new Set<() => void>();

function measure(): void {
  const vv = window.visualViewport;
  // ピンチで拡大しているときは合わせない（拡大中のずれはキーボードのせいではない）
  const zoomed = vv ? Math.abs(vv.scale - 1) > 0.01 : false;
  const h = Math.round(vv && !zoomed ? vv.height : window.innerHeight);
  const top = vv && !zoomed ? Math.max(0, Math.round(vv.offsetTop)) : 0;
  const inset = vv && !zoomed ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) : 0;
  const root = document.documentElement.style;
  root.setProperty('--app-h', `${h}px`);
  root.setProperty('--vv-top', `${top}px`);
  root.setProperty('--kb-inset', `${inset}px`);
  const next = { w: window.innerWidth, h };
  if (next.w !== current.w || next.h !== current.h) {
    current = next;
    for (const fn of listeners) fn();
  }
}

let frame = 0;
const schedule = () => {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(measure);
};

/** main.tsx が最初に 1 回呼ぶ */
export function trackViewport(): void {
  measure();
  window.addEventListener('resize', schedule);
  window.visualViewport?.addEventListener('resize', schedule);
  window.visualViewport?.addEventListener('scroll', schedule);
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

/** 画面の幅と、見えている範囲の高さ（キーボードが出ると縮む） */
export const useAppViewport = (): AppViewport => useSyncExternalStore(subscribe, () => current);
