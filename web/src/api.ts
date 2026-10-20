import type {
  AppState,
  CheckResult,
  Device,
  EffortLevel,
  ModelChoice,
  ModelSetting,
  PluginInfo,
  ServerEvent,
  SessionMeta,
  SessionResult,
  Settings,
  Todo,
  TurnData,
  UploadedFile,
} from '../../shared/types.ts';
import { loadPref, savePref } from './util.ts';

/** Google フォトの取り込みの進み具合 */
export interface PhotosJob {
  id: string;
  status: 'waiting' | 'downloading' | 'done' | 'error';
  pickerUri?: string;
  message: string;
  total?: number;
  saved?: number;
  dir?: string;
}

export interface PhotosState {
  clientIdSet: boolean;
  secretSet: boolean;
  clientId: string;
  authorized: boolean;
  expired: boolean;
  authorizedAt?: string;
  testExpiresAt?: string;
  job?: PhotosJob;
  imported?: { dir: string; name: string; files: string[] }[];
}

export class UnauthorizedError extends Error {}

/** 画面からの Claude のログインの様子 */
export interface LoginState {
  status: 'idle' | 'starting' | 'waiting' | 'checking' | 'done' | 'error';
  url?: string;
  /** URL の先で入れるコード（Codex のように、iris が出したコードを URL の先で入れる頭） */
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
  setMainClaudeModel: (m: { kind: string; name: string; label: string }) => req<SessionMeta>('POST', '/api/main/claude-model', m),
  setSessionClaudeModel: (id: string, m: { kind: string; name: string; label: string }) => req<SessionMeta>('POST', `/api/sessions/${id}/claude-model`, m),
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
  deviceKey: () => req<{ publicKey: string }>('GET', '/api/devices/key'),
  addDevice: (d: Partial<Device>) => req<Device>('POST', '/api/devices', d),
  updateDevice: (id: string, d: Partial<Device>) => req<Device>('PUT', `/api/devices/${id}`, d),
  removeDevice: (id: string) => req<{ ok: boolean }>('DELETE', `/api/devices/${id}`),
  checkDevice: (id: string) => req<Device>('POST', `/api/devices/${id}/check`),
  installHead: (id: string, plugin: string) => req<{ device: Device; log: string }>('POST', `/api/devices/${id}/install/${plugin}`),
  prepareHead: (id: string, plugin: string) => req<Device>('POST', `/api/devices/${id}/prepare/${plugin}`),
  plugins: () => req<PluginInfo[]>('GET', '/api/plugins'),
  setPlugin: (id: string, on: boolean) => req<PluginInfo[]>('POST', `/api/plugins/${id}/${on ? 'enable' : 'disable'}`),
  loginState: (plugin: string) => req<LoginState>('GET', `/api/plugins/${plugin}/login`),
  loginStart: (plugin: string) => req<LoginState>('POST', `/api/plugins/${plugin}/login/start`),
  loginCode: (plugin: string, code: string) => req<LoginState>('POST', `/api/plugins/${plugin}/login/code`, { code }),
  loginCancel: (plugin: string) => req<LoginState>('POST', `/api/plugins/${plugin}/login/cancel`),
  setSecret: (plugin: string, value: string) => req<PluginInfo[]>('PUT', `/api/plugins/${plugin}/secret`, { value }),
  prepareDevices: (plugin: string) => req<Record<string, string>>('POST', `/api/plugins/${plugin}/prepare-devices`),
  savePluginSettings: (plugin: string, values: Record<string, string>) => req<PluginInfo[]>('PUT', `/api/plugins/${plugin}/settings`, values),
  photos: () => req<PhotosState>('GET', '/api/photos'),
  photosCredentials: (clientId: string, clientSecret: string) => req<PhotosState>('PUT', '/api/photos/credentials', { clientId, clientSecret }),
  photosAuthUrl: (origin: string) => req<{ url: string }>('POST', '/api/photos/auth-url', { origin }),
  photosDisconnect: () => req<PhotosState>('POST', '/api/photos/disconnect', {}),
  photosPick: () => req<PhotosJob>('POST', '/api/photos/pick', {}),
  settings: () => req<Settings>('GET', '/api/settings'),
  saveSettings: (s: Settings) => req<Settings>('PUT', '/api/settings', s),
  saveWorkDefault: (w: NonNullable<Settings['workDefault']> & { kind?: string; name?: string; label?: string }) => req<Settings>('PUT', '/api/settings/work-default', w),
  checkModel: (model: ModelSetting) => req<CheckResult>('POST', '/api/settings/check-model', { model }),
  listModels: (kind: string) => req<{ ok: boolean; models: ModelChoice[]; message?: string }>('GET', `/api/settings/models/${encodeURIComponent(kind)}`),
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

// ---- 通話 ----
function authHeaders(): Record<string, string> {
  const token = getToken();
  return token ? { 'x-iris-token': token } : {};
}

export const callApi = {
  warm: () => req<{ ok: boolean }>('POST', '/api/call/warm', {}).catch(() => {}),
  stt: async (pcm: Float32Array, signal: AbortSignal): Promise<string> => {
    const res = await fetch('/api/call/stt', { method: 'POST', headers: authHeaders(), body: pcm as unknown as BodyInit, signal });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return data.text as string;
  },
  tts: async (text: string, signal: AbortSignal): Promise<ArrayBuffer> => {
    const res = await fetch('/api/call/tts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ text }),
      signal,
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
    return res.arrayBuffer();
  },
  say: (text: string, sessionId?: string) => req<{ id: string; from: number }>('POST', '/api/call/say', { text, sessionId }),
  reply: (id: string, from: number) => req<{ done: boolean; text: string }>('GET', `/api/call/reply?id=${id}&from=${from}`),
};
