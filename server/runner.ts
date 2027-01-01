// セッションを動かす。1ターンごとに、そのセッションの頭（プラグイン）を1回動かす。
//   メイン・エージェント … 記憶役。メインは1つ、エージェントは分野ごとにいくつでも（同じ種類のセッションで、違うのは専用フォルダだけ）。
//                          同じ会話をずっと続ける。頭はいつも Claude（モデルは Claude の中で選べる）
//   作ったセッション … メインかエージェントが作る。制限はかけない。1ターンに必ず1件の結果を出し、出したときにすぐ作ったセッションに届く
// 頭ごとの違い（起こし方・道具の渡し方・hook）はプラグイン（plugins/）が受け持つ。

import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import { RESULT_LABEL, type EffortLevel, type HeadEvent, type InputSource, type ResultKind, type SessionMeta, type SessionResult, type SessionStatus, type TurnInput } from '../shared/types.ts';
import type { App } from './app.ts';
import type { PluginTurn } from '../shared/plugin.ts';
import { checkTeamName, isUploadFile, leadDir, resolveInside } from './folder.ts';
import { mainToolReason, stopReason } from './hooks.ts';
import { mainAppend, mainCompactInstructions, workAppend } from './prompts.ts';
import { mediaDir } from './images.ts';
import { createMainTools, createWorkTools, resultMessage } from './tools.ts';
import { contentOf, readTurn, readTurns, sessionDir, turnFile, turnPieces, turnsToText, type TurnFileKind } from './transcript.ts';
import { firstLine, newId, nowIso, truncate } from './util.ts';

/** メインとエージェントを受け持つ頭（プラグイン） */
const MAIN_HEAD = 'claude';

const INTERRUPTED = 'サーバーの再起動により中断されました';
/** 人が停止ボタンで止めたターンの、作ったセッションに渡す結果（と、前の形で lastError に残っている文） */
const STOPPED = 'ユーザーが停止しました';
const OLD_STOPPED = '停止しました';

export interface CreateSessionOptions {
  message: string;
  /** 作ったセッション（メインかエージェント）。通話など、メインやエージェントが作ったのではないときは無い */
  parentId?: string;
  source?: InputSource;
  modelId?: string;
  /** 作業するデバイス（無ければデバイスには入らない） */
  deviceId?: string;
  /** 作業フォルダ（デバイスを指したときは、そのデバイスの上のフォルダ） */
  cwd?: string;
  title?: string;
  /** Claude のモデルのときだけ効く */
  effort?: EffortLevel;
}

function mergeInputs(inputs: TurnInput[]): TurnInput {
  if (inputs.length === 1) return inputs[0];
  const same = inputs.every((i) => i.source === inputs[0].source);
  return { text: inputs.map((i) => i.text).join('\n\n---\n\n'), source: same ? inputs[0].source : 'system', at: nowIso() };
}

/** 頭が起きた知らせ（区切りの始まり）。これが来ていれば、渡したものは頭に届いている */
const isInit = (ev: HeadEvent) => ev.type === 'system' && ev.subtype === 'init';

/** 結果が出なかったターンで、仕組みが代わりに作る結果の中身 */
function fallbackBody(result: HeadEvent | undefined, error: string | undefined, stopped: boolean): string {
  const said = typeof result?.result === 'string' ? result.result.trim() : '';
  if (stopped) return `${STOPPED}${said ? `\n\n最後の返答:\n${said}` : ''}`;
  if (error) return `エラーで停止しました: ${error}${said ? `\n\n最後の返答:\n${said}` : ''}`;
  if (result?.is_error) return `エラーで停止しました: ${String(result.result ?? result.subtype ?? '')}`;
  return said || '（結果も返答も無いまま、ターンが終わった）';
}

/** 読みやすい記録の最後のターンが、そのターンか（終わりのほうだけ読んで確かめる） */
function endsWithTurn(file: string, turn: number): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const tail = buf.toString('utf8');
    const last = tail.lastIndexOf('\n===== ターン');
    return last >= 0 && tail.startsWith(`\n===== ターン${turn}（`, last);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** 名前がどれも引けるまで待つ（最長 timeoutMs）。引けない名前があっても、時間が来たら戻る */
async function waitForDns(hosts: string[], timeoutMs = 30_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  const pending = new Set(hosts);
  while (pending.size && Date.now() < until) {
    for (const h of [...pending]) {
      try {
        await dns.lookup(h);
        pending.delete(h);
      } catch {
        // まだ引けない
      }
    }
    if (pending.size) await new Promise((r) => setTimeout(r, 1000));
  }
  if (pending.size) console.error(`[iris] 名前が引けないまま、待たせていたメッセージを始める: ${[...pending].join(', ')}`);
}

/**
 * 頭の出来事を順に渡す。止めたのに頭が終わらなければ、graceMs 待ってから「停止しました」で終える
 * （止めたターンも必ず終わらせて、結果を作ったセッションに届けるため）
 */
async function* untilStopped<T>(events: AsyncIterable<T>, signal: AbortSignal, graceMs = 10_000): AsyncGenerator<T> {
  const it = events[Symbol.asyncIterator]();
  let timer: NodeJS.Timeout | undefined;
  let finished = false;
  const gaveUp = new Promise<'gave-up'>((resolve) => {
    const arm = () => (timer = setTimeout(() => resolve('gave-up'), graceMs));
    if (signal.aborted) arm();
    else signal.addEventListener('abort', arm, { once: true });
  });
  try {
    while (true) {
      const next = it.next();
      const r = await Promise.race([next, gaveUp]);
      if (r === 'gave-up') {
        // 置いていく頭の、あとからの失敗は拾って捨てる
        next.catch(() => {});
        throw new Error('停止しました');
      }
      if (r.done) {
        finished = true;
        return;
      }
      yield r.value;
    }
  } finally {
    // 途中で抜けたら、頭に片づけを頼む（for await と同じ）。止めたあとは、片づけも待ちすぎない
    if (!finished) await Promise.race([Promise.resolve(it.return?.()).catch(() => {}), gaveUp]);
    clearTimeout(timer);
  }
}

export class Runner {
  app: App;
  private active = new Map<string, AbortController>();
  /** このターンに submit_result で出された結果（最後の1件。出したときに届けてある）と、それを出した区切り */
  private submitted = new Map<string, { kind: ResultKind; round: number }>();
  /**
   * 動いているターンの、いまの区切りの番号（頭が system/init を出すたびと、差し込んだメッセージを頭が読むたびに進む）。
   * 頭は1ターンの中で何度も区切りを出すことがある。最後の区切りで結果を出していなければ、ターンの終わりに仕組みが作って届ける
   * （区切りの result はまとめて後から届くことがあるので、result ではなく区切りの始まりで数える）
   */
  private rounds = new Map<string, number>();
  /** 動いているターンにメッセージを差し込む口（差し込める頭のときだけ） */
  private inboxes = new Map<string, (input: TurnInput) => boolean>();
  private restartReason: string | null = null;

  constructor(app: App) {
    this.app = app;
  }

  start(): void {
    const { store, config } = this.app;
    // データの置き場所が移っていたら（~/.allama → ~/.iris）、メインとエージェントの作業フォルダも移った先に合わせる。
    // （Claude Code は作業フォルダが変わっても、同じ ID の会話を探して続きから再開できる）
    // 頭の欄が無い（頭を分ける前の）セッションは、Claude Code で、セッションと同じ ID の会話を続けていた
    for (const s of store.sessions) {
      if (!s.head && s.turns > 0) store.updateSession(s.id, { head: 'claude', headSessionId: s.headSessionId ?? s.id }, false);
    }
    for (const lead of store.leads()) {
      // メインとエージェントは Claude だけで動く。以前ほかの頭に替えていたら、Claude のモデルに戻す（Claude の側の会話は、最後に Claude で続けていたもの）
      if (!this.isMainModel(lead.modelId)) {
        const claude = this.mainModels()[0];
        if (claude) store.updateSession(lead.id, { modelId: claude.id, head: MAIN_HEAD, headSessionId: lead.head === MAIN_HEAD ? lead.headSessionId : undefined }, false);
      }
      const dir = leadDir(config, lead);
      if (path.resolve(lead.cwd) !== path.resolve(dir)) {
        fs.mkdirSync(dir, { recursive: true });
        store.updateSession(lead.id, { cwd: dir }, false);
      }
    }
    for (const s of store.sessions) {
      // 読みやすい記録が無い分を作っておく（作れなくても起動は続ける）
      const file = path.join(sessionDir(config.dataDir, s.id), 'transcript.md');
      if (s.turns > 0 && !fs.existsSync(file)) {
        try {
          this.writeTranscript(s);
        } catch (e) {
          console.error(`[iris] ${s.id} の読みやすい記録を作れなかった: ${(e as Error).message}`);
        }
      }
      // 前の形では、止めたターンもエラー（「停止しました」）にしていた
      if (s.status === 'error' && s.lastError === OLD_STOPPED) store.updateSession(s.id, { status: 'stopped', lastError: undefined }, false);
      // 前の形では、デバイスを指したセッションはデバイスの上で動き、作業フォルダもデバイスの上のパスだった。
      // いまはいつも iris の側で動くので、そのパスはデバイスの作業フォルダに移す。頭の側の会話はデバイスの上にあって続けられないので、次は新しく始める
      if (s.deviceId && s.deviceCwd === undefined) store.updateSession(s.id, { cwd: config.defaultCwd, deviceCwd: s.cwd, headSessionId: undefined }, false);
      // サーバーが止まったときに動いていたターンは、そこで途切れている
      const interrupted = s.status === 'running';
      if (interrupted) {
        const last = s.role === 'main' ? readTurn(config.dataDir, s.id, s.turns) : undefined;
        if (last && !last.events.some(isInit)) this.requeueUnread(s, last.input, false);
        // 印の無い作ったセッションは、このターンの結果をもう渡してある（submit_result は出したときに渡す）
        store.updateSession(s.id, { status: 'error', lastError: INTERRUPTED });
      }
      // 結果を作ったセッションに渡さないまま止まったターン（動いている途中・終わったあと渡す前）は、ここで渡す。
      // 作ったセッションの待ち行列に積むだけで、流すのは名前が引けるのを待ってから（resumeQueued）
      if (s.undelivered) {
        const reason = interrupted ? INTERRUPTED : s.status === 'stopped' ? STOPPED : s.lastError ? `エラーで停止しました: ${s.lastError}` : '結果を渡す前にサーバーが止まりました';
        this.deliverResult(s, this.leftoverResult(s, reason), false);
      }
    }
  }

  /**
   * 再起動を待つ間に届いたメッセージを渡す（起動のとき、start のあとに1回）。
   * 起き直した直後は名前解決がまだ通らないことがある（docker の中の ollama や API の名前が EAI_AGAIN になる）ので、
   * 渡すものがあるときだけ、少し待ってから始める。待っても通らなければ、そのまま始める
   */
  async resumeQueued(): Promise<void> {
    const waiting = this.app.store.sessions.filter((s) => s.queue.length);
    if (!waiting.length) return;
    await waitForDns(['api.anthropic.com', ...this.app.plugins.hostsToWaitFor()]);
    for (const s of this.app.store.sessions) this.flushQueue(s.id);
  }

  /** 待たせているメッセージを1ターンにまとめて始める。始められなかったら、待たせたまま戻す（メッセージを失わないように） */
  private flushQueue(sessionId: string): void {
    const { store } = this.app;
    const s = store.session(sessionId);
    // 動いている最中なら、そのターンが終わったときに渡る。再起動が決まっていたら、起き直してから渡る
    if (!s?.queue.length || this.active.has(s.id) || this.restartReason !== null) return;
    const queued = s.queue;
    try {
      // 待ち行列を空にするのは、ターンを始めた印と同じ1回の保存で（間で落ちても、メッセージを失わないように）
      this.startTurn(s, mergeInputs(queued), { queue: [] });
    } catch (e) {
      console.error(`[iris] ${s.id} の待たせていたメッセージを始められなかった: ${(e as Error).message}`);
      const now = store.session(s.id)?.queue ?? [];
      store.updateSession(s.id, { queue: now === queued ? queued : [...queued, ...now], status: 'error', lastError: (e as Error).message });
    }
  }

  private pickModel(modelId: string | undefined): string {
    const { config } = this.app;
    return config.models.some((m) => m.id === modelId) ? modelId! : config.defaultModelId;
  }

  /** そのモデルを動かすプラグイン（頭）と、考える量を選べるか。プラグインが無ければ投げる */
  private headOf(modelId: string): { head: string; effort: boolean } {
    const model = this.app.config.models.find((m) => m.id === modelId);
    if (!model) throw new Error(`不明なモデル: ${modelId}`);
    const plugin = this.app.plugins.forModel(model);
    return { head: plugin.id, effort: !!plugin.kinds.find((k) => k.key === model.kind)?.effort };
  }

  /** メインとエージェントに使えるモデル（Claude の頭で動くもの） */
  mainModels() {
    return this.app.config.models.filter((m) => this.app.plugins.forKind(m.kind)?.plugin.id === MAIN_HEAD);
  }

  private isMainModel(modelId: string): boolean {
    return this.mainModels().some((m) => m.id === modelId);
  }

  /**
   * 記憶役のセッション（メインかエージェント）を作る（まだターンは始めない）。
   * モデルを指さなければ、既定のモデル（Claude でなければ最初の Claude のモデル）。考える量は、選べるモデルのときだけ持たせる
   */
  private addLead(opts: { title: string; team?: string; description?: string; modelId?: string; effort?: EffortLevel }): SessionMeta {
    const { store, config } = this.app;
    const modelId = opts.modelId ?? (this.isMainModel(config.defaultModelId) ? config.defaultModelId : this.mainModels()[0]?.id);
    if (!modelId) throw new Error('メインとエージェントに使える Claude のモデルがありません（設定画面で Claude のモデルを追加してください）');
    if (!this.isMainModel(modelId)) throw new Error('メインとエージェントは Claude のモデルのみ使用できます');
    const dir = leadDir(config, opts);
    fs.mkdirSync(dir, { recursive: true });
    const now = nowIso();
    return store.addSession({
      id: newId(),
      role: 'main',
      title: opts.title,
      ...(opts.team ? { team: opts.team, description: opts.description?.trim() || undefined } : {}),
      modelId,
      head: MAIN_HEAD,
      effort: this.headOf(modelId).effort ? opts.effort : undefined,
      cwd: dir,
      createdAt: now,
      updatedAt: now,
      status: 'idle',
      turns: 0,
      queue: [],
    });
  }

  /** メインセッション。無ければ作る（まだターンは始めない） */
  ensureMain(): SessionMeta {
    return this.app.store.main() ?? this.addLead({ title: 'メイン' });
  }

  /** メインのモデルを変える（Claude のモデルの中だけ）。次のターンから効き、会話はそのまま続く */
  setMainModel(modelId: string): SessionMeta {
    const main = this.ensureMain();
    if (!this.isMainModel(modelId)) throw new Error('メインは Claude のモデルのみ使用できます');
    return this.app.store.updateSession(main.id, { modelId }, false);
  }

  /** エージェントを作る。名前がそのまま題名と専用フォルダ（<データ>/teams/<名前>）の名前になる。最初のメッセージが届くまでターンは始めない */
  createTeam(opts: { name: unknown; description?: string; modelId?: string; effort?: EffortLevel }): SessionMeta {
    const name = checkTeamName(opts.name);
    // メインと見分けがつかなくなる名前は断る
    if (name === 'メイン') throw new Error('「メイン」は名前に使えません');
    if (this.app.store.team(name)) throw new Error(`同じ名前のエージェントがあります: ${name}`);
    return this.addLead({ title: name, team: name, description: opts.description, modelId: opts.modelId, effort: opts.effort });
  }

  private teamOf(id: string): SessionMeta {
    const s = this.app.store.session(id);
    if (!s?.team) throw new Error('エージェントが見つかりません');
    return s;
  }

  /** エージェントの役割を変える（指したものだけ）。次のターンから、ほかのセッションにも見える */
  updateTeam(id: string, patch: { description?: string }): SessionMeta {
    const s = this.teamOf(id);
    if (patch.description === undefined) return s;
    return this.app.store.updateSession(s.id, { description: patch.description?.trim() || undefined }, false);
  }

  /**
   * エージェントを一覧から外す。専用フォルダと記録（sessions/<ID>/）は残す。
   * 作ったセッションはそのまま残り、そのあとの結果はタスク画面にだけ載る。動いている最中は外さない（ターンの後始末が迷子になる）
   */
  removeTeam(id: string): void {
    const s = this.teamOf(id);
    if (this.active.has(s.id) || s.status === 'running') throw new Error('実行中のエージェントは削除できません。停止してから削除してください');
    // 頼んだ許可待ちは、決める画面が無くなるので拒否にしておく
    for (const a of this.app.store.approvals) {
      if (a.sessionId === s.id && a.status === 'pending') this.app.store.updateApproval(a.id, { status: 'rejected', closedAt: nowIso() });
    }
    this.app.store.removeSession(s.id);
  }

  /** 作業セッションのモデルを変える（頭が Claude のものだけ）。次のターンから効く */
  setSessionModel(sessionId: string, modelId: string): SessionMeta {
    const s = this.app.store.session(sessionId);
    if (!s) throw new Error('セッションが見つかりません');
    if (s.head !== MAIN_HEAD || !this.isMainModel(modelId)) throw new Error('Claude のセッションは Claude のモデル間でのみ切り替えられます');
    return this.app.store.updateSession(s.id, { modelId }, false);
  }

  /**
   * 新しいセッションの中身を確かめて決める（モデル・頭・機器・作業フォルダ・題名）。誤りがあれば投げる。
   * start_session の許可待ちも、作る前にここで確かめる
   */
  checkSession(opts: CreateSessionOptions) {
    const { config, store } = this.app;
    const modelId = this.pickModel(opts.modelId);
    const { head, effort } = this.headOf(modelId);
    const device = opts.deviceId ? store.device(opts.deviceId) : undefined;
    if (opts.deviceId && !device) {
      const ids = store.devices.map((d) => d.id).join('、') || 'なし';
      throw new Error(`デバイスが見つかりません: ${opts.deviceId}（登録されたデバイス: ${ids}。デバイスに入らないなら指定しない）`);
    }
    // デバイスを指したときの作業フォルダは、デバイスの上のもの（ここからは確かめられない。セッションに伝えるだけ）。
    // セッションそのものは iris の側の既定のフォルダで動く
    const cwd = device ? config.defaultCwd : opts.cwd?.trim() ? path.resolve(opts.cwd.trim()) : config.defaultCwd;
    if (!fs.existsSync(cwd)) throw new Error(`作業ディレクトリが存在しません: ${cwd}`);
    return {
      title: opts.title?.trim() || firstLine(opts.message, 40) || '無題',
      modelId,
      head,
      cwd,
      deviceId: device?.id,
      deviceCwd: device ? opts.cwd?.trim() || device.defaultCwd || '' : undefined,
      // 考える量は、選べるモデルのときだけ持たせる（Ollama には無い）
      effort: effort ? opts.effort : undefined,
    };
  }

  /** メインかエージェントが新しいセッションを作る */
  createSession(opts: CreateSessionOptions): SessionMeta {
    const { store } = this.app;
    const checked = this.checkSession(opts);
    const now = nowIso();
    const meta = store.addSession({
      id: newId(),
      role: 'work',
      ...checked,
      parentId: opts.parentId,
      createdAt: now,
      updatedAt: now,
      status: 'idle',
      turns: 0,
      queue: [],
    });
    this.startTurn(meta, { text: opts.message, source: opts.source ?? 'session', at: now, fromSessionId: opts.parentId });
    return meta;
  }

  /**
   * セッションにメッセージを届ける。作業中なら、ターンが終わってから渡す。
   * 待たせているもの（止めたあとや、メイン・エージェントの頭が起きられなかったときに残ったもの）があれば、一緒に1ターンで渡す。
   * interject なら、作業中でも動いているターンに差し込む（頭が差し込めないとき・再起動が決まっているときは待たせる）。
   * 差し込むのは人が画面から送るものだけ。ほかのセッションからのもの・結果・許可待ちの決着は、待ち行列で確かに届ける
   */
  send(sessionId: string, input: TurnInput, interject = input.source === 'user' || input.source === 'answer'): 'started' | 'queued' | 'interjected' {
    const { store } = this.app;
    const s = store.session(sessionId);
    if (!s) throw new Error(`セッションが見つかりません: ${sessionId}`);
    if (interject && this.restartReason === null && this.inboxes.get(s.id)?.(input)) return 'interjected';
    store.updateSession(s.id, { queue: [...s.queue, input] });
    this.flushQueue(s.id);
    return s.queue.length ? 'queued' : 'started';
  }

  stop(sessionId: string): void {
    const { store } = this.app;
    // 待たせていたメッセージは捨てる。ただし、メインやエージェントに届いた作ったセッションの結果と許可待ちの決着は捨てない（次に動くときに一緒に渡す）。
    // 止めるだけでは「最後に動いた時刻」を変えない（一覧の並びが変わらないように）
    store.updateSession(sessionId, { queue: (store.session(sessionId)?.queue ?? []).filter((q) => q.source === 'result' || q.source === 'approval') }, false);
    this.active.get(sessionId)?.abort();
  }

  /** 考える量を変える。次のターンから効く */
  setEffort(sessionId: string, effort: EffortLevel | null): SessionMeta {
    const { store } = this.app;
    const s = store.session(sessionId);
    if (!s) throw new Error(`セッションが見つかりません: ${sessionId}`);
    return store.updateSession(s.id, { effort: effort ?? undefined }, false);
  }

  /** 作ったセッションが submit_result を呼んだ。ターンの終わりを待たずに、その場で届ける（呼ぶたびに1回ずつ。タスク画面には最後の1件が残る） */
  submitResult(sessionId: string, kind: ResultKind, body: string): void {
    const s = this.app.store.session(sessionId);
    if (!s || !this.active.has(sessionId)) throw new Error('このセッションのターンは終わっています');
    this.submitted.set(sessionId, { kind, round: this.rounds.get(sessionId) ?? 0 });
    this.deliverResult(s, { sessionId, turn: s.turns, kind, body: body.trim(), at: nowIso() });
  }

  /** いまの区切りで出された結果（前の区切りで出したものは、そのあとも作業が続いたので数えない） */
  private freshResult(sessionId: string): { kind: ResultKind } | undefined {
    const sub = this.submitted.get(sessionId);
    return sub && sub.round === (this.rounds.get(sessionId) ?? 0) ? sub : undefined;
  }

  /** 動いているセッションが全部区切りに来たら再起動する（systemd や窓が起こし直す） */
  restartWhenIdle(reason: string): void {
    this.restartReason = reason;
    this.maybeRestart();
  }

  /** 画面に出す、再起動が決まっていることと、その区切りを待つ数。決まっていなければ無し */
  restartInfo(): { reason: string; active: number; queued: number } | undefined {
    if (this.restartReason === null) return undefined;
    return {
      reason: this.restartReason,
      active: this.active.size,
      queued: this.app.store.sessions.reduce((n, s) => n + s.queue.length, 0),
    };
  }

  private maybeRestart(): void {
    if (this.restartReason === null || this.active.size) return;
    console.log(`[iris] 再起動する: ${this.restartReason}`);
    setTimeout(() => process.exit(0), 500);
  }

  /** ターンを始める。patch は、ターンを始めた印と一緒に保存するもの */
  private startTurn(meta: SessionMeta, input: TurnInput, patch: Partial<SessionMeta> = {}): void {
    const { config, store } = this.app;
    // 再起動が決まったあとは新しいターンを始めない（途中で切れてしまう）。待たせて、起き直してから渡す
    if (this.restartReason !== null) {
      store.updateSession(meta.id, { queue: [...(store.session(meta.id)?.queue ?? []), input] });
      return;
    }
    // 前のターンの結果をまだ渡していなければ（ふつうは無い）、先に渡す。印を上書きして、前のターンの分を失わないように
    if (meta.undelivered) this.deliverResult(meta, this.leftoverResult(meta, '結果を渡す前に、次のターンが始まりました'));
    const turn = meta.turns + 1;
    // 渡されたものは、ターンを始めた印より先に残す（間で落ちても、起き直したときに読み返せるように）。
    // 残せなくてもターンとして始めて、その失敗をターンの結果にする（作ったセッションなら、それが作ったセッションに届く）
    let early: Error | undefined;
    try {
      fs.mkdirSync(sessionDir(config.dataDir, meta.id), { recursive: true });
      fs.writeFileSync(turnFile(config.dataDir, meta.id, turn, 'in.json'), JSON.stringify(input, null, 2));
    } catch (e) {
      early = e as Error;
    }
    // 作ったセッションは、結果を作ったセッションに渡すまで印を付けておく（落ちても、起き直したときに渡せるように）
    store.updateSession(meta.id, { ...patch, turns: turn, status: 'running', lastError: undefined, ...(meta.role === 'work' ? { undelivered: turn } : {}) });
    const abort = new AbortController();
    this.active.set(meta.id, abort);
    this.submitted.delete(meta.id);
    this.rounds.delete(meta.id);
    this.app.emit({ type: 'turn-start', sessionId: meta.id, turn, input });
    this.runTurn(meta, input, turn, abort, early).catch((e: Error) => {
      // ここに来るのは、ターンの後始末（記録・結果・次のターン）で投げたとき。プロセスごと落とさず、記録して区切りにする
      console.error(`[iris] ${meta.id} のターン ${turn} の後始末で失敗した: ${e.stack ?? e.message}`);
      this.active.delete(meta.id);
      try {
        const s = store.session(meta.id);
        if (s?.status === 'running') store.updateSession(meta.id, { status: 'error', lastError: e.message });
        // 結果をまだ渡していなければ、ここで渡す
        if (s?.undelivered === turn) this.deliverResult(s, this.leftoverResult(s, `ターンの後始末で失敗しました: ${e.message}`));
      } catch (e2) {
        // 保存もできないときは、記録に残すだけ（印が残っていれば、起き直したときに渡す）
        console.error(`[iris] ${meta.id} のターン ${turn} の結果を渡せなかった: ${(e2 as Error).message}`);
      }
      this.maybeRestart();
    });
  }

  private async runTurn(meta: SessionMeta, input: TurnInput, turn: number, abort: AbortController, early?: Error): Promise<void> {
    const { config, store } = this.app;
    const f = (kind: TurnFileKind) => turnFile(config.dataDir, meta.id, turn, kind);
    let result: HeadEvent | undefined;
    let lastRetry: HeadEvent | undefined;
    let error: string | undefined;
    let out: number | undefined;
    // そのターンの iris の道具と hook の入り口（URL で受け取る頭のため。ターンが終わったら捨てる）
    let close = () => {};
    /** 差し込んだが、まだ頭が読んでいないメッセージ */
    const unread: TurnInput[] = [];
    const record = (ev: HeadEvent) => {
      // 「考え中のトークン数」と書いている途中の文字（stream_event）は大量に出るので、画面に流すだけで残さない（かたまりが完成したら assistant が届く）
      if (!(ev.type === 'stream_event' || (ev.type === 'system' && ev.subtype === 'thinking_tokens'))) fs.writeSync(out!, `${JSON.stringify(ev)}\n`);
      this.app.emit({ type: 'session-event', sessionId: meta.id, turn, event: ev });
    };
    try {
      if (early) throw early;
      out = fs.openSync(f('out.jsonl'), 'a');
      const cur = store.session(meta.id)!;
      const model = config.models.find((m) => m.id === cur.modelId) ?? config.models[0];
      const plugin = this.app.plugins.forModel(model);
      const host = this.app.plugins.host(plugin.id);
      const device = cur.deviceId ? store.device(cur.deviceId) : undefined;
      if (cur.deviceId && !device) throw new Error(`作業するデバイス「${cur.deviceId}」の登録が見つかりません`);
      const isMain = cur.role === 'main';
      const hasResult = () => !!this.freshResult(meta.id);
      const inside = (p: string) => {
        try {
          resolveInside(cur.cwd, p);
          return true;
        } catch {
          return false;
        }
      };
      if (isMain && plugin.id !== MAIN_HEAD) throw new Error('メインとエージェントは Claude のモデルのみ使用できます');
      const hooks = {
        stop: (active: boolean) => stopReason(cur.role, hasResult(), active),
        // 添付（uploads の中のファイル）は、Read で見ることだけできる
        toolUse: (tool: string, args: unknown) =>
          isMain ? mainToolReason(cur.cwd, (p) => inside(p) || (tool === 'Read' && isUploadFile(config, cur.cwd, p)), tool, args) : undefined,
      };
      const ends = this.app.mcpHttp.open({
        tools: () => (isMain ? createMainTools(this.app, meta.id) : createWorkTools(this.app, meta.id)),
        hooks: {
          stop: (b) => ({ reason: hooks.stop(!!b?.stopHookActive) }),
          toolUse: (b) => ({ reason: hooks.toolUse(String(b?.tool ?? ''), b?.input) }),
        },
      });
      close = ends.close;
      if (isMain) fs.mkdirSync(cur.cwd, { recursive: true });
      const pt: PluginTurn = {
        session: { id: cur.id, role: cur.role, cwd: cur.cwd, effort: cur.effort },
        model: { id: model.id, kind: model.kind, name: model.name },
        prompt: input.text,
        instructions: isMain ? mainAppend(this.app, cur) : workAppend(this.app, cur, device, store.creator(cur)),
        mediaDir: mediaDir(config.dataDir, cur.id),
        ...(isMain ? { compactInstructions: mainCompactInstructions(this.app) } : {}),
        tools: { url: ends.mcpUrl },
        hooks: { ...hooks, url: (name) => ends.hookUrl(name) },
        abort,
        log: (text) => fs.appendFileSync(f('err.txt'), text),
        resumeId: cur.headSessionId,
        newSessionId: turn === 1 ? cur.id : newId(),
        onSessionId: (id) => store.updateSession(meta.id, { head: plugin.id, headSessionId: id }, false),
      };
      const events = plugin.run(pt, host);
      // 差し込んだメッセージは、送った位置に記録する（読まれた位置は頭の replay で分かる）
      if (plugin.inject) {
        this.inboxes.set(meta.id, (input) => {
          if (!plugin.inject?.(pt, input.text)) return false;
          unread.push(input);
          record({ type: 'iris_input', input });
          return true;
        });
      }
      const nextRound = () => this.rounds.set(meta.id, (this.rounds.get(meta.id) ?? 0) + 1);
      for await (const ev of untilStopped(events, abort.signal)) {
        record(ev);
        if (isInit(ev)) {
          nextRound();
          // 前の区切りの result は、ターンの終わりではなくなった
          result = undefined;
        }
        if (ev.type === 'user' && ev.isReplay) {
          // 差し込んだメッセージを頭が読んだ。そのあとの作業は次の区切りとして数える（作ったセッションは、読んだあとの結果を出し直す）
          const i = unread.findIndex((u) => u.text === contentOf(ev));
          if (i >= 0) {
            unread.splice(i, 1);
            nextRound();
          }
        }
        if (ev.type === 'result') result = ev;
        if (ev.type === 'system' && ev.subtype === 'api_retry') lastRetry = ev;
        if (ev.type === 'system' && ev.subtype === 'post_turn_summary' && ev.status_detail) {
          store.updateSession(meta.id, { summary: String(ev.status_detail) }, false);
        }
      }
    } catch (e) {
      error = abort.signal.aborted ? '停止しました' : (e as Error).message;
    } finally {
      this.inboxes.delete(meta.id);
      try {
        close();
        if (out !== undefined) fs.closeSync(out);
      } catch (e) {
        console.error(`[iris] ${meta.id} のターンの片づけで失敗した: ${(e as Error).message}`);
      }
      this.active.delete(meta.id);
    }

    let status: SessionStatus = 'idle';
    let lastError: string | undefined;
    if (abort.signal.aborted && (!result || result.is_error)) {
      status = 'stopped';
    } else if (result?.is_error) {
      status = 'error';
      lastError = String(result.result ?? result.subtype ?? 'エラー');
    } else if (!result) {
      status = 'error';
      lastError = error ?? (lastRetry ? `API エラーで停止しました（${lastRetry.error_status ?? ''} ${lastRetry.error ?? ''}）` : '結果が返されないまま終了しました');
    }
    // 費用が分からないまま終わったターン（止めた・エラー）では、前の値を消さない
    store.updateSession(meta.id, { status, lastError, ...(result?.total_cost_usd !== undefined ? { lastCostUsd: result.total_cost_usd } : {}) });
    // 差し込んだが頭が読まないまま終わったメッセージは、止めたときは捨て（待たせていた人のメッセージと同じ）、それ以外は待ち行列の先頭に戻す
    if (unread.length && !abort.signal.aborted) store.updateSession(meta.id, { queue: [...unread, ...store.session(meta.id)!.queue] }, false);

    const s = store.session(meta.id)!;
    try {
      this.writeTranscript(s, turn);
    } catch (e) {
      console.error(`[iris] ${s.id} の読みやすい記録を書けなかった: ${(e as Error).message}`);
    }
    try {
      let held = false;
      if (s.role === 'work') {
        // 最後の区切りで出した結果は、出したときに渡してある。出していなければ、仕組みが作って渡す
        const r = this.endResult(s, turn, result, lastError, status === 'stopped');
        if (r) this.deliverResult(s, r);
        // 答えを出し終えたあと、そのセッションの頭の利用枠を覗く（返事そのものは待たせない）
        void this.app.plugins.refreshUsage(s.head ?? MAIN_HEAD);
      } else if (status !== 'idle' && !this.rounds.get(s.id)) {
        held = this.requeueUnread(s, input, abort.signal.aborted);
      }
      // 止めたあとと、メイン・エージェントの頭が起きられなかったあとは、待たせているものをすぐには流さない（次にメッセージが届いたときか、起き直したときに渡す）
      if (!held && !abort.signal.aborted) this.flushQueue(s.id);
    } finally {
      this.maybeRestart();
    }
  }

  /**
   * メイン・エージェントの頭が起きる前（init の前）に止まったターンでは、渡したもの（作ったセッションの結果など）は頭に届いていない。
   * 待ち行列の先頭に戻す（止めたときは、作ったセッションの結果だけ）。戻したら true
   */
  private requeueUnread(s: SessionMeta, input: TurnInput, stopped: boolean): boolean {
    if (!input.text || (stopped && input.source !== 'result')) return false;
    this.app.store.updateSession(s.id, { queue: [input, ...s.queue] }, false);
    return true;
  }

  /**
   * 終わったターンで、仕組みが代わりに届ける結果。最後の区切りで出ていれば（出したときに届けてあるので）無し。
   * 出ていなければ、最後の返答から「途中」として作る（前の区切りで出した結果は届けてあるが、そのあとの作業の結果ではない）
   */
  private endResult(s: SessionMeta, turn: number, result: HeadEvent | undefined, error: string | undefined, stopped: boolean): SessionResult | undefined {
    const sub = this.freshResult(s.id);
    // 前の区切りで出した結果があれば、そのあとも作業が続いたことを添える
    const stale = sub ? undefined : this.submitted.get(s.id)?.kind;
    const note = stale ? `\n\n（このターンの前のほうで出した結果（${RESULT_LABEL[stale]}）は届けてあるが、そのあとも作業が続いた）` : '';
    this.submitted.delete(s.id);
    this.rounds.delete(s.id);
    if (sub) return undefined;
    return { sessionId: s.id, turn, kind: 'progress', body: truncate(fallbackBody(result, error, stopped), 4000) + note, at: nowIso(), auto: true };
  }

  /**
   * 終わり方が分からないまま残ったターン（再起動・落ちた・後始末の失敗）で、まだ何も渡していないときの結果。最後の返答から「途中」として作る
   */
  private leftoverResult(s: SessionMeta, reason: string): SessionResult {
    const { config } = this.app;
    const turn = s.undelivered ?? s.turns;
    const said = turnPieces(readTurn(config.dataDir, s.id, turn)).findLast((p) => p.role === 'あなた' && !p.depth)?.text.trim();
    return { sessionId: s.id, turn, kind: 'progress', body: truncate(`${reason}${said ? `\n\n最後の返答:\n${said}` : ''}`, 4000), at: nowIso(), auto: true };
  }

  /**
   * 結果をタスク画面に残し（セッションごとに最後の1件）、作ったセッション（メインかエージェント。もう無ければタスク画面だけ）に渡す。
   * submit_result で出したものは出したときに、最後の区切りで出さずに終わったターンは終わったときに、ここを通る。
   * 渡したら、そのターンの印（undelivered。まだ何も渡していない）を消す。印は、ターンの終わりを見届けられなかったとき（再起動・落ちた・
   * 後始末の失敗）に、仕組みが作った結果を渡すかどうかにだけ使う。
   * flush=false なら、作ったセッションの待ち行列に積むだけで流さない
   */
  private deliverResult(s: SessionMeta, r: SessionResult, flush = true): void {
    const { store } = this.app;
    const parent = store.creator(s);
    // 印を消すのは、作ったセッションの待ち行列に積むのと同じ1回の保存で（間で落ちても、届かない・2回届くが起きないように）。
    // タスク画面に残すのはそのあと（間で落ちたら、タスク画面に載らないだけで、2回は届かない）
    s.undelivered = undefined;
    if (parent) {
      store.updateSession(parent.id, { queue: [...parent.queue, { text: resultMessage(this.app, r), source: 'result', at: nowIso(), fromSessionId: s.id }] });
    } else {
      store.updateSession(s.id, {}, false);
    }
    try {
      store.setResult(r);
    } catch (e) {
      // 保存できなくても、作ったセッションには渡してある（タスク画面の分は、次に保存できたときに残る）
      console.error(`[iris] ${s.id} の結果を保存できなかった: ${(e as Error).message}`);
    }
    if (parent && flush) this.flushQueue(parent.id);
  }

  /**
   * Grep や Read で読み返せる、読みやすい形の記録。
   * ふだんは終わったターンの分だけ書き足す（メインとエージェントは記録が伸び続けるので、毎ターン全部を読み直さない）。
   * 書き足せる形でなければ（前のターンで終わっていない・ファイルが無い）、全部から作り直す
   */
  private writeTranscript(s: SessionMeta, turn?: number): void {
    const { dataDir } = this.app.config;
    const file = path.join(sessionDir(dataDir, s.id), 'transcript.md');
    if (turn && turn > 1 && turn === s.turns && endsWithTurn(file, turn - 1)) {
      fs.appendFileSync(file, `${turnsToText(readTurns(dataDir, s, turn))}\n`);
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `# ${s.title}\n${turnsToText(readTurns(dataDir, s))}\n`);
  }
}

