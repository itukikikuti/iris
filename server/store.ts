import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { Device, RateLimits, SessionMeta, SessionResult, Todo, UsageWindow } from '../shared/types.ts';
import { nowIso, readJson, writeJsonAtomic } from './util.ts';

/** Claude のサブスクで届く、使用制限のお知らせ（SDKRateLimitInfo の一部） */
export interface RateLimitInfo {
  status?: string;
  resetsAt?: number;
  rateLimitType?: string;
  utilization?: number | null;
}

/** 0〜1 と 0〜100 のどちらで来ても、%にそろえる */
function toPercent(v: number | null | undefined): number | null {
  if (v === null || v === undefined || Number.isNaN(v)) return null;
  return Math.round(v <= 1 ? v * 100 : v);
}

/** 秒とミリ秒のどちらで来ても、時刻にそろえる */
function toIso(at: number | undefined): string | undefined {
  if (at === undefined || Number.isNaN(at)) return undefined;
  return new Date(at > 1e12 ? at : at * 1000).toISOString();
}

const sameWindow = (a: UsageWindow | undefined, b: UsageWindow): boolean =>
  a?.utilization === b.utilization && a?.resetsAt === b.resetsAt;

/** この版の保存の形。作り直す前（記憶の仕組みがあった頃）のセッション・タスク・目覚ましは、脇へ退けて使わない */
const STATE_VERSION = 2;

/** 以前の形の状態を legacy-*.json に退ける。セッションごとの記録（sessions/<ID>/）は履歴としてそのまま残る */
function retireLegacy(dir: string): void {
  const marker = path.join(dir, 'version.json');
  if (readJson<{ version?: number }>(marker, {}).version === STATE_VERSION) return;
  for (const name of ['sessions', 'tasks', 'wakeups']) {
    const file = path.join(dir, `${name}.json`);
    if (fs.existsSync(file)) fs.renameSync(file, path.join(dir, `legacy-${name}.json`));
  }
  writeJsonAtomic(marker, { version: STATE_VERSION });
}

/** セッション・結果・ToDo の保存場所。変更があると 'change' を出す */
export class Store extends EventEmitter {
  dir: string;
  sessions: SessionMeta[];
  /** セッションごとに最新の1件 */
  results: SessionResult[];
  todos: Todo[];
  /** 登録した機器 */
  devices: Device[];
  /** Claude の使用制限。分かったときだけ入る */
  rateLimits: RateLimits | undefined;

  constructor(dataDir: string) {
    super();
    this.dir = path.join(dataDir, 'state');
    fs.mkdirSync(this.dir, { recursive: true });
    retireLegacy(this.dir);
    this.sessions = readJson(path.join(this.dir, 'sessions.json'), []);
    this.results = readJson(path.join(this.dir, 'results.json'), []);
    this.todos = readJson(path.join(this.dir, 'todos.json'), []);
    this.devices = readJson(path.join(this.dir, 'devices.json'), []);
    this.rateLimits = readJson<RateLimits | undefined>(path.join(this.dir, 'usage.json'), undefined);
  }

  private save(name: 'sessions' | 'results' | 'todos' | 'devices'): void {
    writeJsonAtomic(path.join(this.dir, `${name}.json`), this[name]);
    this.emit('change');
  }

  /** ターン中に届いた使用制限のお知らせを、いま分かっている値に重ねる */
  setRateLimit(info: RateLimitInfo): void {
    const now = nowIso();
    const cur: RateLimits = this.rateLimits ?? { updatedAt: now };
    const win: UsageWindow = { utilization: toPercent(info.utilization), resetsAt: toIso(info.resetsAt) };
    let changed = false;
    if (info.rateLimitType === 'five_hour' && !sameWindow(cur.fiveHour, win)) {
      cur.fiveHour = win;
      changed = true;
    } else if (info.rateLimitType === 'seven_day' && !sameWindow(cur.sevenDay, win)) {
      cur.sevenDay = win;
      changed = true;
    }
    if (info.status && cur.status !== info.status) {
      cur.status = info.status;
      changed = true;
    }
    // 同じ値なら、書き込まずに画面にも知らせない
    if (!changed) return;
    cur.updatedAt = now;
    this.rateLimits = cur;
    writeJsonAtomic(path.join(this.dir, 'usage.json'), cur);
    this.emit('change');
  }

  session(id: string): SessionMeta | undefined {
    return this.sessions.find((s) => s.id === id || s.id.startsWith(id));
  }

  addSession(s: SessionMeta): SessionMeta {
    this.sessions.push(s);
    this.save('sessions');
    return s;
  }

  /** touch=false なら「最後に動いた時刻」を変えない */
  updateSession(id: string, patch: Partial<SessionMeta>, touch = true): SessionMeta {
    const s = this.session(id);
    if (!s) throw new Error(`セッションが見つからない: ${id}`);
    Object.assign(s, patch, touch ? { updatedAt: nowIso() } : {});
    this.save('sessions');
    return s;
  }

  /** メインセッション（まだ無ければ undefined） */
  main(): SessionMeta | undefined {
    return this.sessions.find((s) => s.role === 'main');
  }

  /** そのセッションの最新の結果を置き換える */
  setResult(r: SessionResult): SessionResult {
    this.results = [...this.results.filter((x) => x.sessionId !== r.sessionId), r];
    this.save('results');
    return r;
  }

  result(sessionId: string): SessionResult | undefined {
    return this.results.find((r) => r.sessionId === sessionId);
  }

  updateResult(sessionId: string, patch: Partial<SessionResult>): void {
    const r = this.result(sessionId);
    if (!r) return;
    Object.assign(r, patch);
    this.save('results');
  }

  todo(id: string): Todo | undefined {
    return this.todos.find((t) => t.id === id);
  }

  addTodo(t: Todo): Todo {
    this.todos.push(t);
    this.save('todos');
    return t;
  }

  updateTodo(id: string, patch: Partial<Todo>): Todo {
    const t = this.todo(id);
    if (!t) throw new Error(`ToDoが見つからない: ${id}`);
    Object.assign(t, patch, { updatedAt: nowIso() });
    this.save('todos');
    return t;
  }

  device(id: string): Device | undefined {
    return this.devices.find((d) => d.id === id);
  }

  addDevice(d: Device): Device {
    if (this.device(d.id)) throw new Error(`同じ名前の機器がある: ${d.id}`);
    this.devices.push(d);
    this.save('devices');
    return d;
  }

  updateDevice(id: string, patch: Partial<Device>): Device {
    const d = this.device(id);
    if (!d) throw new Error(`機器が見つからない: ${id}`);
    Object.assign(d, patch);
    this.save('devices');
    return d;
  }

  removeDevice(id: string): boolean {
    const before = this.devices.length;
    this.devices = this.devices.filter((d) => d.id !== id);
    if (this.devices.length === before) return false;
    this.save('devices');
    return true;
  }
}
