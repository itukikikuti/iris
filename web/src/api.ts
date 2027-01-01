import type {
  Approval,
  AppState,
  CallSettings,
  CheckResult,
  Device,
  EffortLevel,
  FileContent,
  FileListing,
  LoginState,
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
import { EVENTS_PING_MS } from '../../shared/types.ts';
import { loadPref, savePref } from './util.ts';

export class UnauthorizedError extends Error {}

export const getToken = () => loadPref('token');
export const setToken = (t: string) => savePref('token', t);

/** 合言葉のヘッダー（無ければ空） */
export function authHeaders(): Record<string, string> {
  const token = getToken();
  return token ? { 'x-iris-token': token } : {};
}

async function parse<T>(res: Response): Promise<T> {
  if (res.status === 401) throw new UnauthorizedError('アクセストークンが必要です');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `サーバーエラーが発生しました（${res.status}）`);
  return data as T;
}

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return parse<T>(res);
}

/** 1回に送る大きさ（Cloudflare Tunnel の1回の本文の上限 100MB より十分小さく） */
export const UPLOAD_CHUNK = 8 * 1024 * 1024;
/** かけらごとの送り直しの回数 */
const UPLOAD_RETRIES = 3;

/**
 * ファイルは小分けにして、そのままの形で送る。失敗したかけらは少し待って送り直す。
 * 中止（signal）や失敗で終わったら、サーバーの途中のファイルを捨てさせる
 */
export async function uploadFile(file: File, opts: { signal?: AbortSignal; onProgress?: (sent: number) => void } = {}): Promise<UploadedFile> {
  const { signal, onProgress } = opts;
  const { id } = await parse<{ id: string }>(
    await fetch('/api/uploads', { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders() }, body: JSON.stringify({ name: file.name, size: file.size }), signal }),
  );
  try {
    let offset = 0;
    for (;;) {
      const chunk = file.slice(offset, offset + UPLOAD_CHUNK);
      let res: { received: number; file?: UploadedFile };
      for (let attempt = 1; ; attempt++) {
        try {
          res = await parse(await fetch(`/api/uploads/${id}?offset=${offset}`, { method: 'PUT', headers: authHeaders(), body: chunk, signal }));
          break;
        } catch (e) {
          if (signal?.aborted || e instanceof UnauthorizedError || attempt > UPLOAD_RETRIES) throw e;
          await new Promise((r) => setTimeout(r, attempt * 1000));
        }
      }
      if (res.file) return res.file;
      offset = res.received;
      onProgress?.(offset);
    }
  } catch (e) {
    void fetch(`/api/uploads/${id}`, { method: 'DELETE', headers: authHeaders() }).catch(() => {});
    throw e;
  }
}

export const api = {
  state: () => req<AppState>('GET', '/api/state'),
  fsRead: (path: string) => req<FileContent>('GET', `/api/fs/read?path=${encodeURIComponent(path)}`),
  fsList: (path: string) => req<FileListing>('GET', `/api/fs/list?path=${encodeURIComponent(path)}`),
  /** limit: before（無ければ最後）より前を新しい方から最大 limit ターン。from: そのターンから最後まで */
  transcript: (id: string, q: { limit?: number; before?: number; from?: number } = {}) => {
    const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v).map(([k, v]) => [k, String(v)])).toString();
    return req<{ session: SessionMeta; turns: TurnData[] }>('GET', `/api/sessions/${id}/transcript${qs ? `?${qs}` : ''}`);
  },
  sendMain: (text: string, files?: string[]) =>
    req<{ result: 'started' | 'queued' | 'interjected' }>('POST', '/api/main/message', { text, files }),
  setMainClaudeModel: (m: { kind: string; name: string; label: string }) => req<SessionMeta>('POST', '/api/main/claude-model', m),
  setSessionClaudeModel: (id: string, m: { kind: string; name: string; label: string }) => req<SessionMeta>('POST', `/api/sessions/${id}/claude-model`, m),
  createTeam: (t: { name: string; description: string; model?: { kind: string; name: string; label: string }; effort?: EffortLevel }) =>
    req<SessionMeta>('POST', '/api/teams', t),
  updateTeam: (id: string, t: { description: string }) => req<SessionMeta>('PATCH', `/api/teams/${id}`, t),
  deleteTeam: (id: string) => req<{ ok: boolean }>('DELETE', `/api/teams/${id}`),
  setEffort: (id: string, effort: EffortLevel | null) => req<SessionMeta>('POST', `/api/sessions/${id}/effort`, { effort }),
  stop: (id: string) => req<{ ok: boolean }>('POST', `/api/sessions/${id}/stop`),
  sendMessage: (id: string, text: string, files?: string[]) =>
    req<{ result: 'started' | 'queued' | 'interjected' }>('POST', `/api/sessions/${id}/message`, { text, files }),
  answerResult: (sessionId: string, text: string, files?: string[]) =>
    req<SessionResult>('POST', `/api/results/${sessionId}/answer`, { text, files }),
  seenResult: (sessionId: string) => req<{ ok: boolean }>('POST', `/api/results/${sessionId}/seen`),
  finishTodo: (id: string, text: string, files?: string[]) => req<Todo>('POST', `/api/todos/${id}/done`, { text, files }),
  settleApproval: (id: string, approve: boolean) => req<Approval>('POST', `/api/approvals/${id}/${approve ? 'approve' : 'reject'}`),
  deviceKey: () => req<{ publicKey: string }>('GET', '/api/devices/key'),
  addDevice: (d: Partial<Device>) => req<Device>('POST', '/api/devices', d),
  updateDevice: (id: string, d: Partial<Device>) => req<Device>('PUT', `/api/devices/${id}`, d),
  removeDevice: (id: string) => req<{ ok: boolean }>('DELETE', `/api/devices/${id}`),
  checkDevice: (id: string) => req<Device>('POST', `/api/devices/${id}/check`),
  plugins: () => req<PluginInfo[]>('GET', '/api/plugins'),
  setPlugin: (id: string, on: boolean) => req<PluginInfo[]>('POST', `/api/plugins/${id}/${on ? 'enable' : 'disable'}`),
  loginState: (plugin: string) => req<LoginState>('GET', `/api/plugins/${plugin}/login`),
  loginStart: (plugin: string, account?: string) => req<LoginState>('POST', `/api/plugins/${plugin}/login/start`, account ? { account } : {}),
  activateAccount: (plugin: string, account: string) => req<PluginInfo[]>('POST', `/api/plugins/${plugin}/accounts/${account}/activate`),
  renameAccount: (plugin: string, account: string, label: string) => req<PluginInfo[]>('POST', `/api/plugins/${plugin}/accounts/${account}/rename`, { label }),
  refreshAccountUsage: (plugin: string, account: string) => req<PluginInfo[]>('POST', `/api/plugins/${plugin}/accounts/${account}/usage`),
  removeAccount: (plugin: string, account: string) => req<PluginInfo[]>('DELETE', `/api/plugins/${plugin}/accounts/${account}`),
  loginCode: (plugin: string, code: string) => req<LoginState>('POST', `/api/plugins/${plugin}/login/code`, { code }),
  loginCancel: (plugin: string) => req<LoginState>('POST', `/api/plugins/${plugin}/login/cancel`),
  setSecret: (plugin: string, value: string) => req<PluginInfo[]>('PUT', `/api/plugins/${plugin}/secret`, { value }),
  savePluginSettings: (plugin: string, values: Record<string, string>) => req<PluginInfo[]>('PUT', `/api/plugins/${plugin}/settings`, values),
  settings: () => req<Settings>('GET', '/api/settings'),
  // workDefault はここでは変えない（saveWorkDefault で変える）
  saveSettings: (s: Pick<Settings, 'models' | 'defaultModelId'>) => req<Settings>('PUT', '/api/settings', s),
  saveWorkDefault: (w: NonNullable<Settings['workDefault']> & { kind?: string; name?: string; label?: string }) => req<Settings>('PUT', '/api/settings/work-default', w),
  checkModel: (model: ModelSetting) => req<CheckResult>('POST', '/api/settings/check-model', { model }),
  listModels: (kind: string) => req<{ ok: boolean; models: ModelChoice[]; message?: string }>('GET', `/api/settings/models/${encodeURIComponent(kind)}`),
  restart: () => req<{ ok: boolean; log: string }>('POST', '/api/restart', {}),
};

type Listener = (ev: ServerEvent) => void;
const listeners = new Set<Listener>();

export function onServerEvent(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const reconnectListeners = new Set<() => void>();

/** 切れていたのが繋ぎ直されたときに呼ぶ（切れていた間の動きを取り直すため）。最初に繋がったときは呼ばない */
export function onReconnect(fn: () => void): () => void {
  reconnectListeners.add(fn);
  return () => reconnectListeners.delete(fn);
}

let reopen: (() => void) | null = null;

/** 合言葉を変えたときなどに、新しい合言葉で繋ぎ直す */
export function reconnectEvents(): void {
  reopen?.();
}

/**
 * サーバーからの知らせを受け取り続ける（切れたら繋ぎ直す）。
 * EventSource は、200 以外が返る（Cloudflare の 502、合言葉違いの 401 など）と自分では繋ぎ直さずに止まるので、
 * 止まったら間を空けながらこちらで繋ぎ直す。画面に戻ってきたとき（スマホで裏から戻る）もすぐ繋ぎ直す。
 * スリープや回線の切り替えで接続が黙って死ぬと、エラーにならずに止まったままになるので、
 * 開いているのに ping が来ない・繋ぎ直しが進まないときも、こちらで見切って開き直す
 */
export function connectEvents(onStatus: (online: boolean) => void): () => void {
  let es: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = 1000;
  let opened = false;
  let stopped = false;
  let last = 0; // 最後に何か（ping・エラーを含む）が届いた時刻
  const touch = () => {
    last = Date.now();
  };
  const open = () => {
    clearTimeout(timer);
    es?.close();
    touch();
    const token = getToken();
    const cur = new EventSource(`/api/events${token ? `?token=${encodeURIComponent(token)}` : ''}`);
    es = cur;
    cur.addEventListener('ping', touch);
    cur.onopen = () => {
      touch();
      delay = 1000;
      onStatus(true);
      if (opened) for (const l of reconnectListeners) l();
      opened = true;
    };
    cur.onerror = () => {
      touch();
      onStatus(false);
      if (cur.readyState !== EventSource.CLOSED || stopped || es !== cur) return;
      timer = setTimeout(open, delay);
      delay = Math.min(delay * 2, 30_000);
    };
    cur.onmessage = (m) => {
      touch();
      let ev: ServerEvent;
      try {
        ev = JSON.parse(m.data);
      } catch {
        return;
      }
      for (const l of listeners) l(ev);
    };
  };
  // 開いているのに ping が1.5回分来ない、繋ぎ直しが5秒進まないなら開き直す。
  // 画面に戻ったとき・回線が戻ったときは、繋ぎ直しの途中でも待たずに開き直す
  const check = (back: boolean) => {
    const rs = es?.readyState;
    const limit = rs === EventSource.OPEN ? EVENTS_PING_MS * 1.5 : back ? 0 : 5_000;
    if (rs === EventSource.CLOSED ? !back : Date.now() - last < limit) return;
    if (back) delay = 1000;
    onStatus(false);
    open();
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible') check(true);
  };
  const onOnline = () => check(true);
  const watch = setInterval(() => check(false), 2_500);
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('online', onOnline);
  reopen = open;
  open();
  return () => {
    stopped = true;
    clearTimeout(timer);
    clearInterval(watch);
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('online', onOnline);
    if (reopen === open) reopen = null;
    es?.close();
  };
}

// ---- 通話 ----
export const callApi = {
  warm: () => req<{ ok: boolean }>('POST', '/api/call/warm', {}).catch(() => {}),
  stt: async (pcm: Float32Array, signal: AbortSignal): Promise<string> => {
    const res = await fetch('/api/call/stt', { method: 'POST', headers: authHeaders(), body: pcm as unknown as BodyInit, signal });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `サーバーエラーが発生しました（${res.status}）`);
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
  settings: () => req<CallSettings>('GET', '/api/call/settings'),
  saveSettings: (s: { model: string; voice: string }) => req<CallSettings>('PUT', '/api/call/settings', s),
  setKey: (value: string) => req<CallSettings>('PUT', '/api/call/key', { value }),
  removeKey: () => req<CallSettings>('DELETE', '/api/call/key'),
  realtimeSession: () => req<{ value: string; expiresAt: number; model: string }>('POST', '/api/call/realtime/session', {}),
};
