import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { Approval, Device, SessionMeta, SessionResult, Todo, UsageSnapshot } from '../shared/types.ts';
import { readJsonFile, writeJsonFile } from '../shared/jsonfile.ts';
import { nowIso } from './util.ts';

/** この版の保存の形。作り直す前（記憶の仕組みがあった頃）のセッション・タスク・目覚ましは、脇へ退けて使わない */
const STATE_VERSION = 2;

/** 今の形（v2）のセッション一覧か。v2 のセッションは必ず role と queue を持つ */
function isCurrentSessions(file: string): boolean {
  const list = readJsonFile<unknown>(file, undefined);
  return Array.isArray(list) && list.every((s) => s && typeof s === 'object' && ['main', 'work'].includes((s as SessionMeta).role) && Array.isArray((s as SessionMeta).queue));
}

/**
 * 以前の形の状態を legacy-*.json に退ける。セッションごとの記録（sessions/<ID>/）は履歴としてそのまま残る。
 * 目印（version.json）が無くても、中身が今の形なら退けない（目印だけが消えたときに、今のデータを失わないように）。
 * 退け先がもうあれば、時刻を付けた名前にして前のものも残す。
 */
function retireLegacy(dir: string): void {
  const marker = path.join(dir, 'version.json');
  if (readJsonFile<{ version?: number }>(marker, {}).version === STATE_VERSION) return;
  const has = (name: string) => fs.existsSync(path.join(dir, `${name}.json`));
  const sessions = path.join(dir, 'sessions.json');
  const legacy = has('tasks') || has('wakeups') || (has('sessions') && !isCurrentSessions(sessions));
  if (legacy) {
    for (const name of ['sessions', 'tasks', 'wakeups']) {
      const file = path.join(dir, `${name}.json`);
      if (!fs.existsSync(file)) continue;
      let to = path.join(dir, `legacy-${name}.json`);
      if (fs.existsSync(to)) to = path.join(dir, `legacy-${name}-${Date.now()}.json`);
      fs.renameSync(file, to);
    }
  }
  writeJsonFile(marker, { version: STATE_VERSION });
}

/** セッション・結果・ToDo の保存場所。変更があると 'change' を出す */
export class Store extends EventEmitter {
  dir: string;
  sessions: SessionMeta[];
  /** セッションごとに最新の1件 */
  results: SessionResult[];
  todos: Todo[];
  /** start_session の許可待ち（決着したものも残す） */
  approvals: Approval[];
  /** 登録した機器 */
  devices: Device[];
  /** 頭（プラグイン）ごとの利用枠。覗けたものだけ入る */
  usage: Record<string, UsageSnapshot>;

  constructor(dataDir: string) {
    super();
    this.dir = path.join(dataDir, 'state');
    fs.mkdirSync(this.dir, { recursive: true });
    retireLegacy(this.dir);
    this.sessions = readJsonFile(path.join(this.dir, 'sessions.json'), []);
    this.results = readJsonFile(path.join(this.dir, 'results.json'), []);
    this.todos = readJsonFile(path.join(this.dir, 'todos.json'), []);
    this.approvals = readJsonFile(path.join(this.dir, 'approvals.json'), []);
    this.devices = readJsonFile(path.join(this.dir, 'devices.json'), []);
    const saved = readJsonFile<Record<string, UsageSnapshot> | UsageSnapshot | null>(path.join(this.dir, 'usage.json'), {});
    // 古い形（Claude だけの1件）は claude の分として引き継ぐ
    this.usage = typeof saved?.at === 'string' ? { claude: saved as UsageSnapshot } : ((saved as Record<string, UsageSnapshot> | null) ?? {});
  }

  private save(name: 'sessions' | 'results' | 'todos' | 'approvals' | 'devices'): void {
    writeJsonFile(path.join(this.dir, `${name}.json`), this[name]);
    this.emit('change');
  }

  /** その頭の利用枠を、覗けた最新のものに置き換える */
  setUsage(head: string, u: UsageSnapshot): void {
    this.usage = { ...this.usage, [head]: u };
    writeJsonFile(path.join(this.dir, 'usage.json'), this.usage);
    this.emit('change');
  }

  /** その頭の利用枠の表示を消す */
  clearUsage(head: string): void {
    if (!(head in this.usage)) return;
    const { [head]: _, ...rest } = this.usage;
    this.usage = rest;
    writeJsonFile(path.join(this.dir, 'usage.json'), this.usage);
    this.emit('change');
  }

  /** ID で探す。ID の頭だけでも、当てはまるのが1つだけなら見つける（空や、いくつにも当てはまるものは見つからない扱い） */
  session(id: string): SessionMeta | undefined {
    if (!id) return undefined;
    const exact = this.sessions.find((s) => s.id === id);
    if (exact) return exact;
    const hits = this.sessions.filter((s) => s.id.startsWith(id));
    return hits.length === 1 ? hits[0] : undefined;
  }

  addSession(s: SessionMeta): SessionMeta {
    this.sessions.push(s);
    this.save('sessions');
    return s;
  }

  /** touch=false なら「最後に動いた時刻」を変えない */
  updateSession(id: string, patch: Partial<SessionMeta>, touch = true): SessionMeta {
    const s = this.session(id);
    if (!s) throw new Error(`セッションが見つかりません: ${id}`);
    Object.assign(s, patch, touch ? { updatedAt: nowIso() } : {});
    this.save('sessions');
    return s;
  }

  /** そのセッションを一覧から外す（記録 sessions/<ID>/ は残る） */
  removeSession(id: string): boolean {
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((s) => s.id !== id);
    if (this.sessions.length === before) return false;
    this.save('sessions');
    return true;
  }

  /** メインセッション（まだ無ければ undefined） */
  main(): SessionMeta | undefined {
    return this.sessions.find((s) => s.role === 'main' && !s.team);
  }

  /** 記憶役のセッションすべて（メインとエージェント） */
  leads(): SessionMeta[] {
    return this.sessions.filter((s) => s.role === 'main');
  }

  /** そのセッションを作ったメインかエージェント（画面や外から作られたもの・作ったエージェントを消したものは無し） */
  creator(s: SessionMeta): SessionMeta | undefined {
    const p = s.parentId ? this.session(s.parentId) : undefined;
    return p && p.id === s.parentId && p.role === 'main' ? p : undefined;
  }

  /** その名前のエージェント */
  team(name: string): SessionMeta | undefined {
    return this.sessions.find((s) => s.role === 'main' && s.team === name);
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
    if (!t) throw new Error(`ToDo が見つかりません: ${id}`);
    Object.assign(t, patch, { updatedAt: nowIso() });
    this.save('todos');
    return t;
  }

  removeTodo(id: string): boolean {
    const before = this.todos.length;
    this.todos = this.todos.filter((t) => t.id !== id);
    if (this.todos.length === before) return false;
    this.save('todos');
    return true;
  }

  approval(id: string): Approval | undefined {
    return this.approvals.find((a) => a.id === id);
  }

  addApproval(a: Approval): Approval {
    this.approvals.push(a);
    this.save('approvals');
    return a;
  }

  updateApproval(id: string, patch: Partial<Approval>): Approval {
    const a = this.approval(id);
    if (!a) throw new Error(`許可待ちが見つかりません: ${id}`);
    Object.assign(a, patch);
    this.save('approvals');
    return a;
  }

  device(id: string): Device | undefined {
    return this.devices.find((d) => d.id === id);
  }

  addDevice(d: Device): Device {
    if (this.device(d.id)) throw new Error(`同じ名前のデバイスがあります: ${d.id}`);
    this.devices.push(d);
    this.save('devices');
    return d;
  }

  updateDevice(id: string, patch: Partial<Device>): Device {
    const d = this.device(id);
    if (!d) throw new Error(`デバイスが見つかりません: ${id}`);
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
