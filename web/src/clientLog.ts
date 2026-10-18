// 通話の調査用：画面で起きたことをサーバーの記録（call-debug.log）にも送る

import { getToken } from './api.ts';

type Listener = (line: string) => void;
const listeners = new Set<Listener>();

export function onClientLog(fn: Listener): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

export function clog(msg: string): void {
  const line = `${new Date().toLocaleTimeString('ja-JP')} ${msg}`;
  listeners.forEach((fn) => fn(line));
  const token = getToken();
  void fetch('/api/call/log', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { 'x-iris-token': token } : {}) },
    body: JSON.stringify({ line: `${line} | ${navigator.userAgent}` }),
    keepalive: true,
  }).catch(() => {});
}

export function installGlobalLog(): void {
  window.addEventListener('error', (e) => clog(`window.error: ${e.message} @${e.filename}:${e.lineno}`));
  window.addEventListener('unhandledrejection', (e) => clog(`unhandledrejection: ${String((e.reason as Error)?.stack ?? e.reason)}`));
}
