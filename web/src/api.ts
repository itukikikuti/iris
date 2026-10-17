import type {
  AppState,
  CheckResult,
  Device,
  EffortLevel,
  HeadId,
  FolderEntry,
  ModelSetting,
  RelayEntry,
  RelaySummary,
  ServerEvent,
  SessionMeta,
  SessionResult,
  Settings,
  Todo,
  TurnData,
  UploadedFile,
} from '../../shared/types.ts';
import { loadPref, savePref } from './util.ts';

export class UnauthorizedError extends Error {}

/** 画面からの Claude のログインの様子 */
export interface LoginState {
  status: 'idle' | 'starting' | 'waiting' | 'checking' | 'done' | 'error';
  url?: string;
  /** URL の先で入れるコード（Codex） */
  code?: string;
  message?: string;
}

export const getToken = () => loadPref('token');
export const setToken = (t: string) => savePref('token', t);

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const token = getToken();
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { 'x-iris-token': token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) throw new UnauthorizedError('合言葉が必要');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data as T;
}

/** ファイルは JSON ではなく、そのままの形で送る */
export async function uploadFile(file: File): Promise<UploadedFile> {
  const token = getToken();
  const body = new FormData();
  body.append('file', file, file.name);
  const res = await fetch('/api/uploads', {
    method: 'POST',
    headers: token ? { 'x-iris-token': token } : {},
    body,
  });
  if (res.status === 401) throw new UnauthorizedError('合言葉が必要');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data as UploadedFile;
}

export const api = {
  state: () => req<AppState>('GET', '/api/state'),
  transcript: (id: string) => req<{ session: SessionMeta; turns: TurnData[] }>('GET', `/api/sessions/${id}/transcript`),
  sendMain: (text: string, files?: string[]) =>
    req<{ result: 'started' | 'queued' }>('POST', '/api/main/message', { text, files }),
  setMainModel: (modelId: string) => req<SessionMeta>('POST', '/api/main/model', { modelId }),
  setEffort: (id: string, effort: EffortLevel | null) => req<SessionMeta>('POST', `/api/sessions/${id}/effort`, { effort }),
  stop: (id: string) => req<{ ok: boolean }>('POST', `/api/sessions/${id}/stop`),
  sendMessage: (id: string, text: string, files?: string[]) =>
    req<{ result: 'started' | 'queued' }>('POST', `/api/sessions/${id}/message`, { text, files }),
  answerResult: (sessionId: string, text: string, files?: string[]) =>
    req<SessionResult>('POST', `/api/results/${sessionId}/answer`, { text, files }),
  seenResult: (sessionId: string) => req<{ ok: boolean }>('POST', `/api/results/${sessionId}/seen`),
  finishTodo: (id: string, text: string, files?: string[]) => req<Todo>('POST', `/api/todos/${id}/done`, { text, files }),
  upload: uploadFile,
  relayLatest: () => req<RelayEntry | null>('GET', '/api/relay/latest'),
  relayRecent: () => req<RelaySummary[]>('GET', '/api/relay/recent'),
  relayEntry: (id: string) => req<RelayEntry>('GET', `/api/relay/entry/${id}`),
  mainFiles: () => req<FolderEntry[]>('GET', '/api/main/files'),
  mainFile: (path: string) =>
    req<{ path: string; size: number; mtime: string; text: string }>('GET', `/api/main/file?path=${encodeURIComponent(path)}`),
  deviceKey: () => req<{ publicKey: string; claudeVersion: string }>('GET', '/api/devices/key'),
  addDevice: (d: Partial<Device>) => req<Device>('POST', '/api/devices', d),
  updateDevice: (id: string, d: Partial<Device>) => req<Device>('PUT', `/api/devices/${id}`, d),
  removeDevice: (id: string) => req<{ ok: boolean }>('DELETE', `/api/devices/${id}`),
  checkDevice: (id: string) => req<Device>('POST', `/api/devices/${id}/check`),
  pushToken: (id: string) => req<Device>('POST', `/api/devices/${id}/token`),
  installClaude: (id: string) => req<{ device: Device; log: string }>('POST', `/api/devices/${id}/install`),
  secrets: () => req<{ claudeToken: boolean }>('GET', '/api/secrets'),
  setClaudeToken: (claudeToken: string) => req<{ claudeToken: boolean }>('PUT', '/api/secrets', { claudeToken }),
  heads: () => req<{ id: HeadId; label: string; loggedIn: boolean }[]>('GET', '/api/heads'),
  loginState: (head: HeadId) => req<LoginState>('GET', `/api/login/${head}`),
  loginStart: (head: HeadId) => req<LoginState>('POST', `/api/login/${head}/start`),
  loginCode: (code: string) => req<LoginState>('POST', '/api/login/claude/code', { code }),
  loginCancel: (head: HeadId) => req<LoginState>('POST', `/api/login/${head}/cancel`),
  settings: () => req<Settings>('GET', '/api/settings'),
  saveSettings: (s: Settings) => req<Settings>('PUT', '/api/settings', s),
  checkOllama: (host: string) => req<CheckResult>('POST', '/api/settings/check-ollama', { host }),
  checkModel: (model: ModelSetting, host: string) => req<CheckResult>('POST', '/api/settings/check-model', { model, host }),
};

type Listener = (ev: ServerEvent) => void;
const listeners = new Set<Listener>();

export function onServerEvent(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

let source: EventSource | null = null;

/** サーバーからの知らせを受け取り続ける（切れたら自動で繋ぎ直す） */
export function connectEvents(onStatus: (online: boolean) => void): () => void {
  const token = getToken();
  source?.close();
  const es = new EventSource(`/api/events${token ? `?token=${encodeURIComponent(token)}` : ''}`);
  source = es;
  es.onopen = () => onStatus(true);
  es.onerror = () => onStatus(false);
  es.onmessage = (m) => {
    let ev: ServerEvent;
    try {
      ev = JSON.parse(m.data);
    } catch {
      return;
    }
    for (const l of listeners) l(ev);
  };
  return () => es.close();
}
