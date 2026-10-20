// Google フォト（Photos Picker API）から、人が選んだ写真だけを取り込む。
//   認可 … OAuth（ウェブアプリ型）。クライアントのシークレットとトークンは ~/.iris/google-photos.json（権限600）にだけ置き、画面には返さない
//   取り込み … セッションを作る → pickerUri を人が開いて選ぶ → 完了を待つ → 選ばれたものを ~/.iris/photos/<日時>/ に保存
// 本体からはこのファイルの Photos だけを見る（画面の窓口は api.ts、道具は tools.ts）。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { App } from './app.ts';
import { nowIso, readJson, shortId } from './util.ts';

const SCOPE = 'https://www.googleapis.com/auth/photospicker.mediaitems.readonly';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const PICKER = 'https://photospicker.googleapis.com/v1';

/** テスト状態のアプリのリフレッシュトークンは7日で切れる */
const TEST_TOKEN_DAYS = 7;

interface Saved {
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  /** 認可したときに使ったリダイレクト先（トークンの交換と更新で同じものが要る） */
  redirectUri?: string;
  authorizedAt?: string;
  /** 更新で拒まれた（失効・取り消し）ときの印 */
  expired?: boolean;
}

/** 取り込みの進み具合（直近の1件） */
export interface PickJob {
  id: string;
  status: 'waiting' | 'downloading' | 'done' | 'error';
  pickerUri?: string;
  message: string;
  startedAt: string;
  total?: number;
  saved?: number;
  dir?: string;
  files?: string[];
}

export interface PhotosStatus {
  clientIdSet: boolean;
  secretSet: boolean;
  clientId: string;
  authorized: boolean;
  expired: boolean;
  authorizedAt?: string;
  /** テスト状態なら切れるころ */
  testExpiresAt?: string;
  job?: PickJob;
}

export interface ImportedSet {
  dir: string;
  name: string;
  files: string[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** "3.5s" のような期間を、ミリ秒に */
function durationMs(v: unknown, fallback: number): number {
  const m = typeof v === 'string' ? v.match(/^(\d+(?:\.\d+)?)s$/) : null;
  return m ? Number(m[1]) * 1000 : fallback;
}

function safeName(name: string): string {
  const base = path
    .basename(name || 'photo')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f/\\]/g, '_')
    .trim();
  return !base || base === '.' || base === '..' ? 'photo' : base.slice(-120);
}

export class Photos {
  private app: App;
  private file: string;
  private pendingStates = new Map<string, number>();
  private access: { token: string; until: number } | undefined;
  job: PickJob | undefined;

  constructor(app: App) {
    this.app = app;
    this.file = path.join(app.config.dataDir, 'google-photos.json');
  }

  /** 取り込んだ写真の置き場 */
  get dir(): string {
    return path.join(this.app.config.dataDir, 'photos');
  }

  private read(): Saved {
    return readJson<Saved>(this.file, {});
  }

  private write(s: Saved): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    fs.chmodSync(this.file, 0o600);
  }

  status(): PhotosStatus {
    const s = this.read();
    const authorized = !!s.refreshToken && !s.expired;
    return {
      clientIdSet: !!s.clientId,
      secretSet: !!s.clientSecret,
      clientId: s.clientId ?? '',
      authorized,
      expired: !!s.expired,
      authorizedAt: s.authorizedAt,
      testExpiresAt: authorized && s.authorizedAt ? new Date(Date.parse(s.authorizedAt) + TEST_TOKEN_DAYS * 86400_000).toISOString() : undefined,
      job: this.job,
    };
  }

  /** クライアントIDとシークレットを預かる（シークレットが空なら、今のものを残す）。変わったら認可は取り消す */
  setCredentials(clientId: string, clientSecret: string): void {
    const s = this.read();
    const id = clientId.trim();
    const secret = clientSecret.trim() || s.clientSecret;
    if (!id) throw new Error('クライアントIDを入れて');
    if (!secret) throw new Error('クライアントシークレットを入れて');
    const changed = id !== s.clientId || secret !== s.clientSecret;
    this.write(changed ? { clientId: id, clientSecret: secret } : { ...s, clientId: id, clientSecret: secret });
    if (changed) this.access = undefined;
    this.app.touch();
  }

  /** 認可を取り消す（クライアントの情報は残す） */
  disconnect(): void {
    const s = this.read();
    this.write({ clientId: s.clientId, clientSecret: s.clientSecret });
    this.access = undefined;
  }

  /** 認可の URL を作る。origin は人が iris を開いているところ（リダイレクト先もそこ） */
  authUrl(origin: string): string {
    const s = this.read();
    if (!s.clientId || !s.clientSecret) throw new Error('先にクライアントIDとシークレットを保存して');
    const redirectUri = `${origin.replace(/\/+$/, '')}/api/photos/callback`;
    const state = crypto.randomBytes(16).toString('hex');
    const now = Date.now();
    for (const [k, t] of this.pendingStates) if (t < now) this.pendingStates.delete(k);
    this.pendingStates.set(state, now + 10 * 60_000);
    this.write({ ...s, redirectUri });
    const q = new URLSearchParams({
      client_id: s.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
    });
    return `${AUTH_URL}?${q}`;
  }

  /** Google から戻ってきたとき。state が合うものだけ受ける */
  async callback(code: string, state: string): Promise<void> {
    const until = this.pendingStates.get(state);
    this.pendingStates.delete(state);
    if (!until || until < Date.now()) throw new Error('認可の手順が古いか、違う。もう一度「認可する」から');
    const s = this.read();
    const t = await this.tokenRequest(s, { grant_type: 'authorization_code', code, redirect_uri: s.redirectUri ?? '' });
    if (!t.refresh_token) throw new Error('リフレッシュトークンが返らなかった。Google アカウントの「サードパーティのアクセス」で iris を外してから、もう一度');
    this.write({ ...s, refreshToken: t.refresh_token, authorizedAt: nowIso(), expired: false });
    this.access = { token: t.access_token, until: Date.now() + (t.expires_in - 60) * 1000 };
    this.app.touch();
  }

  private async tokenRequest(s: Saved, params: Record<string, string>): Promise<any> {
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: s.clientId ?? '', client_secret: s.clientSecret ?? '', ...params }),
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(`Google の認可に失敗: ${data.error ?? res.status}${data.error_description ? `（${data.error_description}）` : ''}`);
      (err as any).code = data.error;
      throw err;
    }
    return data;
  }

  /** アクセストークン（切れていたら更新する）。更新を拒まれたら、再認可が要る印を付ける */
  private async accessToken(): Promise<string> {
    if (this.access && this.access.until > Date.now()) return this.access.token;
    const s = this.read();
    if (!s.refreshToken || s.expired) throw new Error('Google フォトの認可が要る（設定画面の「認可する」）');
    try {
      const t = await this.tokenRequest(s, { grant_type: 'refresh_token', refresh_token: s.refreshToken });
      this.access = { token: t.access_token, until: Date.now() + (t.expires_in - 60) * 1000 };
      return t.access_token;
    } catch (e) {
      if ((e as any).code === 'invalid_grant') {
        this.write({ ...s, expired: true });
        this.access = undefined;
        this.app.touch();
        throw new Error('Google フォトの認可が切れた（テスト状態のアプリは7日で切れる）。設定画面で「認可する」をやり直して');
      }
      throw e;
    }
  }

  private async call(method: string, url: string): Promise<any> {
    const res = await fetch(url, { method, headers: { authorization: `Bearer ${await this.accessToken()}` } });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Google フォトの呼び出しに失敗（${res.status}）: ${data.error?.message ?? ''}`);
    return data;
  }

  /** 選ぶ操作を始める。pickerUri を返す（人が開いて選ぶ）。選び終わったら裏で取り込む */
  async startPick(maxItems?: number): Promise<PickJob> {
    if (this.job && (this.job.status === 'waiting' || this.job.status === 'downloading')) return this.job;
    const token = await this.accessToken();
    const res = await fetch(`${PICKER}/sessions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(maxItems ? { pickingConfig: { maxItemCount: String(maxItems) } } : {}),
    });
    const session: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`セッションを作れなかった（${res.status}）: ${session.error?.message ?? ''}`);
    const job: PickJob = {
      id: session.id,
      status: 'waiting',
      // 選び終わったらタブを閉じる
      pickerUri: `${String(session.pickerUri).replace(/\/+$/, '')}/autoclose`,
      message: 'Google フォトで写真を選んで「完了」を押すのを待っている',
      startedAt: nowIso(),
    };
    this.job = job;
    void this.run(job, session).catch((e: Error) => this.update(job, { status: 'error', message: e.message }));
    return job;
  }

  private update(job: PickJob, patch: Partial<PickJob>): void {
    Object.assign(job, patch);
    this.app.touch();
  }

  private async run(job: PickJob, first: any): Promise<void> {
    let interval = durationMs(first.pollingConfig?.pollInterval, 5000);
    const deadline = Date.now() + Math.min(durationMs(first.pollingConfig?.timeoutIn, 15 * 60_000), 30 * 60_000);
    for (;;) {
      await sleep(Math.min(Math.max(interval, 2000), 30_000));
      if (Date.now() > deadline) return this.update(job, { status: 'error', message: '選ぶのを待ちきれなかった（時間切れ）。もう一度「写真を選ぶ」から' });
      const s = await this.call('GET', `${PICKER}/sessions/${job.id}`);
      if (s.mediaItemsSet) break;
      interval = durationMs(s.pollingConfig?.pollInterval, interval);
    }

    this.update(job, { status: 'downloading', message: '選ばれた写真を取り込んでいる' });
    const items: any[] = [];
    let pageToken = '';
    do {
      const q = new URLSearchParams({ sessionId: job.id, pageSize: '100', ...(pageToken ? { pageToken } : {}) });
      const page = await this.call('GET', `${PICKER}/mediaItems?${q}`);
      items.push(...(page.mediaItems ?? []));
      pageToken = page.nextPageToken ?? '';
    } while (pageToken);

    const stamp = new Date().toLocaleString('sv-SE', { timeZone: this.app.config.timezone }).replace(/[-:]/g, '').replace(' ', '-');
    const dir = path.join(this.dir, stamp);
    fs.mkdirSync(dir, { recursive: true });
    this.update(job, { total: items.length, saved: 0, dir, files: [] });

    const files: string[] = [];
    for (const [i, item] of items.entries()) {
      const mf = item.mediaFile ?? {};
      const video = item.type === 'VIDEO';
      // baseUrl は60分で切れる。ダウンロード用の指定（=d / =dv）を付け、アクセストークンを添えて取る
      const res = await fetch(`${mf.baseUrl}=${video ? 'dv' : 'd'}`, { headers: { authorization: `Bearer ${await this.accessToken()}` } });
      if (!res.ok) throw new Error(`${i + 1}枚目を取れなかった（${res.status}）`);
      const name = `${String(i + 1).padStart(3, '0')}-${safeName(mf.filename ?? `${shortId()}.jpg`)}`;
      fs.writeFileSync(path.join(dir, name), Buffer.from(await res.arrayBuffer()));
      files.push(path.join(dir, name));
      this.update(job, { saved: i + 1, files: [...files], message: `取り込み中 ${i + 1}/${items.length}` });
    }
    // 使い終わったセッションは消す
    await this.call('DELETE', `${PICKER}/sessions/${job.id}`).catch(() => {});
    this.update(job, { status: 'done', message: `${files.length}件を取り込んだ`, pickerUri: undefined });
  }

  /** 取り込み済みの一覧（新しい順） */
  list(): ImportedSet[] {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir).filter((n) => fs.statSync(path.join(this.dir, n)).isDirectory());
    } catch {
      return [];
    }
    return names
      .sort()
      .reverse()
      .map((name) => {
        const dir = path.join(this.dir, name);
        return { dir, name, files: fs.readdirSync(dir).sort().map((f) => path.join(dir, f)) };
      });
  }
}
