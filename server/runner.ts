// セッションを動かす。1ターンごとに、そのセッションの頭（Claude Code か Codex）を1回動かす。
//   メイン … 記憶役。1つだけで、同じ会話をずっと続ける。頭を替えたら、これまでの会話の写しを流し込んで続ける
//   作ったセッション … メインが作る。制限はかけない。1ターンの終わりに必ず1件の結果を出し、それがメインに届く
// 頭ごとの違い（起こし方・道具の渡し方・hook）は heads/ が受け持つ。

import fs from 'node:fs';
import path from 'node:path';
import { IRIS_DEVICE_ID, type EffortLevel, type InputSource, type ResultKind, type SessionMeta, type SessionResult, type SessionStatus, type TurnInput } from '../shared/types.ts';
import type { App } from './app.ts';
import { mainDir, resolveInside } from './folder.ts';
import { mainToolReason, stopReason } from './hooks.ts';
import { mainAppend, workAppend } from './prompts.ts';
import { createMainTools, createWorkTools } from './tools.ts';
import { carrySessionRecord } from './migrate.ts';
import { projection } from './mirror.ts';
import { resultMessage } from './tools.ts';
import { readTurns, sessionDir, turnFile, turnsToText } from './transcript.ts';
import { firstLine, newId, nowIso, truncate } from './util.ts';

export interface CreateSessionOptions {
  message: string;
  /** 作ったセッション（メイン） */
  parentId: string;
  source?: InputSource;
  modelId?: string;
  /** 動かす機器（無ければ iris 自身） */
  deviceId?: string;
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

/** 結果が出なかったターンで、仕組みが代わりに作る結果の中身 */
function fallbackBody(result: any, error: string | undefined): string {
  const said = typeof result?.result === 'string' ? result.result.trim() : '';
  if (error) return `エラーで止まった: ${error}${said ? `\n\n最後の返答:\n${said}` : ''}`;
  if (result?.is_error) return `エラーで止まった: ${String(result.result ?? result.subtype ?? '')}`;
  return said || '（結果も返答も無いまま、ターンが終わった）';
}

export class Runner {
  app: App;
  private active = new Map<string, AbortController>();
  /** 動いているターンの頭への窓口。エフォートの切り替えなど、途中で指示を送るのに使う */
  private live = new Map<string, { setEffort: (e: EffortLevel | null) => void }>();
  /** このターンに submit_result で出された結果（最後の1件） */
  private submitted = new Map<string, { kind: ResultKind; body: string }>();
  private restartReason: string | null = null;

  constructor(app: App) {
    this.app = app;
  }

  start(): void {
    const { store, config } = this.app;
    // データの置き場所が移っていたら（~/.allama → ~/.iris）、メインの作業フォルダも移った先に合わせる。
    // Claude Code の記録は作業フォルダごとに分かれているので、新しい側へ写してから切り替える（写せないと続きから再開できない）
    // 頭の欄が無い（頭を分ける前の）セッションは、Claude Code で、セッションと同じ ID の会話を続けていた
    for (const s of store.sessions) {
      if (!s.head && s.turns > 0) store.updateSession(s.id, { head: 'claude', headSessionId: s.headSessionId ?? s.id }, false);
    }
    const main = store.main();
    const dir = mainDir(config);
    if (main && path.resolve(main.cwd) !== path.resolve(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      if (main.turns === 0 || (main.head ?? 'claude') !== 'claude' || carrySessionRecord(main.headSessionId ?? main.id, dir)) store.updateSession(main.id, { cwd: dir }, false);
      else console.error(`[iris] メインの記録が見つからないので、作業フォルダは ${main.cwd} のままにする`);
    }
    for (const s of store.sessions) {
      // 読みやすい記録が無い分を作っておく
      const file = path.join(sessionDir(config.dataDir, s.id), 'transcript.md');
      if (s.turns > 0 && !fs.existsSync(file)) this.writeTranscript(s);
      // サーバーが止まったときに動いていたターンは、そこで途切れている
      if (s.status === 'running') store.updateSession(s.id, { status: 'error', lastError: 'サーバーの再起動で中断された' });
    }
    // 再起動を待つ間に届いたメッセージを、ここで渡す
    for (const s of store.sessions) {
      const queued = s.queue;
      if (!queued.length) continue;
      store.updateSession(s.id, { queue: [] });
      this.startTurn(s, mergeInputs(queued));
    }
  }

  private pickModel(modelId: string | undefined): string {
    const { config } = this.app;
    return config.models.some((m) => m.id === modelId) ? modelId! : config.defaultModelId;
  }

  /** そのモデルを動かすプラグイン（頭）と、考える量を選べるか。プラグインが無ければ投げる */
  private headOf(modelId: string): { head: string; effort: boolean } {
    const model = this.app.config.models.find((m) => m.id === modelId);
    if (!model) throw new Error(`知らないモデル: ${modelId}`);
    const plugin = this.app.plugins.forModel(model);
    return { head: plugin.id, effort: !!plugin.kinds.find((k) => k.key === model.kind)?.effort };
  }

  /** メインセッション。無ければ作る（まだターンは始めない） */
  ensureMain(): SessionMeta {
    const { store, config } = this.app;
    const existing = store.main();
    if (existing) return existing;
    const dir = mainDir(config);
    fs.mkdirSync(dir, { recursive: true });
    const now = nowIso();
    return store.addSession({
      id: newId(),
      role: 'main',
      title: 'メイン',
      modelId: config.defaultModelId,
      cwd: dir,
      createdAt: now,
      updatedAt: now,
      status: 'idle',
      turns: 0,
      queue: [],
    });
  }

  /**
   * メインのモデルを変える。次のターンから効く。
   * 頭が変わるとき（Claude ⇔ Codex）は、頭の側の会話を新しく始め、最初のターンにこれまでの会話の写しを流し込む。
   * 同じ頭の中でモデルを変えるだけなら、会話はそのまま続く
   */
  setMainModel(modelId: string): SessionMeta {
    const main = this.ensureMain();
    const { head, effort } = this.headOf(modelId);
    const switched = main.turns > 0 && head !== (main.head ?? 'claude');
    return this.app.store.updateSession(
      main.id,
      {
        modelId,
        effort: effort ? main.effort : undefined,
        ...(switched ? { head, headSessionId: undefined, projectNext: true } : main.turns === 0 ? { head } : {}),
      },
      false,
    );
  }

  /** メインが新しいセッションを作る */
  createSession(opts: CreateSessionOptions): SessionMeta {
    const { config, store } = this.app;
    const modelId = this.pickModel(opts.modelId);
    const { head, effort } = this.headOf(modelId);
    // iris 自身（既定）は、機器を指さないのと同じ
    const wanted = opts.deviceId && opts.deviceId !== IRIS_DEVICE_ID ? opts.deviceId : undefined;
    const device = wanted ? store.device(wanted) : undefined;
    if (wanted && !device) throw new Error(`機器が見つからない: ${opts.deviceId}（使える機器: ${[IRIS_DEVICE_ID, ...store.devices.map((d) => d.id)].join('、')}）`);
    // 機器の上のフォルダは、ここからは確かめられない（無ければ機器の上で起こすときに分かる）
    const cwd = device ? opts.cwd?.trim() || device.defaultCwd || '' : opts.cwd?.trim() ? path.resolve(opts.cwd.trim()) : config.defaultCwd;
    if (!device && !fs.existsSync(cwd)) throw new Error(`作業フォルダが存在しない: ${cwd}`);
    if (device && !this.app.plugins.get(head)?.device) throw new Error(`頭「${head}」は、まだ機器の上では動かせない（機器を指さないで）`);
    const now = nowIso();
    const meta = store.addSession({
      id: newId(),
      role: 'work',
      title: opts.title?.trim() || firstLine(opts.message, 40) || '（無題）',
      modelId,
      head,
      cwd,
      deviceId: device?.id,
      // 考える量は、選べるモデルのときだけ持たせる（Ollama には無い）
      effort: effort ? opts.effort : undefined,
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

  /** セッションにメッセージを届ける。作業中なら、ターンが終わってから渡す */
  send(sessionId: string, input: TurnInput): 'started' | 'queued' {
    const { store } = this.app;
    const s = store.session(sessionId);
    if (!s) throw new Error(`セッションが見つからない: ${sessionId}`);
    if (s.status === 'running' || this.restartReason !== null) {
      store.updateSession(s.id, { queue: [...s.queue, input] });
      return 'queued';
    }
    this.startTurn(s, input);
    return 'started';
  }

  stop(sessionId: string): void {
    this.app.store.updateSession(sessionId, { queue: [] });
    this.active.get(sessionId)?.abort();
  }

  /** 考える量を変える。動いている最中なら、そのターンの途中から切り替える（次のターンにも持ち越す） */
  setEffort(sessionId: string, effort: EffortLevel | null): SessionMeta {
    const { store } = this.app;
    const s = store.session(sessionId);
    if (!s) throw new Error(`セッションが見つからない: ${sessionId}`);
    const updated = store.updateSession(s.id, { effort: effort ?? undefined }, false);
    this.live.get(s.id)?.setEffort(effort);
    return updated;
  }

  /** 作ったセッションが submit_result を呼んだ。このターンの結果として覚えておく（最後の1件が残る） */
  submitResult(sessionId: string, kind: ResultKind, body: string): void {
    this.submitted.set(sessionId, { kind, body: body.trim() });
  }

  /** 動いているセッションが全部区切りに来たら再起動する（systemd や窓が起こし直す） */
  restartWhenIdle(reason: string): void {
    this.restartReason = reason;
    this.maybeRestart();
  }

  private maybeRestart(): void {
    if (this.restartReason === null || this.active.size) return;
    console.log(`[iris] 再起動する: ${this.restartReason}`);
    setTimeout(() => process.exit(0), 500);
  }

  private startTurn(meta: SessionMeta, input: TurnInput): void {
    const { config, store } = this.app;
    // 再起動が決まったあとは新しいターンを始めない（途中で切れてしまう）。待たせて、起き直してから渡す
    if (this.restartReason !== null) {
      store.updateSession(meta.id, { queue: [...(store.session(meta.id)?.queue ?? []), input] });
      return;
    }
    const turn = meta.turns + 1;
    fs.mkdirSync(sessionDir(config.dataDir, meta.id), { recursive: true });
    fs.writeFileSync(turnFile(config.dataDir, meta.id, turn, 'in.json'), JSON.stringify(input, null, 2));
    const abort = new AbortController();
    this.active.set(meta.id, abort);
    this.submitted.delete(meta.id);
    store.updateSession(meta.id, { turns: turn, status: 'running', lastError: undefined });
    this.app.emit({ type: 'turn-start', sessionId: meta.id, turn, input });
    void this.runTurn(meta, input, turn, abort);
  }

  private async runTurn(meta: SessionMeta, input: TurnInput, turn: number, abort: AbortController): Promise<void> {
    const { config, store } = this.app;
    const f = (kind: Parameters<typeof turnFile>[3]) => turnFile(config.dataDir, meta.id, turn, kind);
    let result: any;
    let lastRetry: any;
    let error: string | undefined;
    const out = fs.openSync(f('out.jsonl'), 'a');
    // そのターンの iris の道具と hook の入り口（URL で受け取る頭のため。ターンが終わったら捨てる）
    let close = () => {};
    try {
      const cur = store.session(meta.id)!;
      const model = config.models.find((m) => m.id === cur.modelId) ?? config.models[0];
      const plugin = this.app.plugins.forModel(model);
      const host = this.app.plugins.host(plugin.id);
      const device = cur.deviceId ? store.device(cur.deviceId) : undefined;
      if (cur.deviceId && !device) throw new Error(`機器「${cur.deviceId}」の登録が消えている`);
      const isMain = cur.role === 'main';
      const hasResult = () => this.submitted.has(meta.id);
      const inside = (p: string) => {
        try {
          resolveInside(cur.cwd, p);
          return true;
        } catch {
          return false;
        }
      };
      const tools = () => (isMain ? createMainTools(this.app, meta.id, plugin.mainFileTools) : createWorkTools(this.app, meta.id));
      const hooks = {
        stop: (active: boolean) => stopReason(cur.role, hasResult(), active),
        toolUse: (tool: string, args: unknown) => (isMain ? mainToolReason(cur.cwd, inside, tool, args) : undefined),
      };
      const ends = this.app.mcpHttp.open({
        tools,
        hooks: {
          stop: (b) => ({ reason: hooks.stop(!!b?.stopHookActive) }),
          toolUse: (b) => ({ reason: hooks.toolUse(String(b?.tool ?? ''), b?.input) }),
        },
      });
      close = ends.close;
      // 頭を替えた直後は、これまでの会話の写しを前に付けて渡す（何を渡したかは記憶画面に出る）
      const prompt = cur.projectNext ? projection(config.dataDir, cur, turn, input) : input.text;
      if (cur.projectNext) fs.writeFileSync(f('in.txt'), prompt);
      if (isMain) fs.mkdirSync(cur.cwd, { recursive: true });
      const events = plugin.run(
        {
          session: { id: cur.id, role: cur.role, cwd: cur.cwd, effort: cur.effort, device },
          model: { id: model.id, kind: model.kind, name: model.name },
          prompt,
          instructions: isMain ? mainAppend(this.app) : workAppend(this.app, device),
          tools: { server: tools, url: ends.mcpUrl },
          hooks: { ...hooks, url: (name) => ends.hookUrl(name) },
          // メインの送信は中継を通す（送った中身を記憶画面で見せる）
          relayUrl: isMain && plugin.relay ? this.app.relay.baseUrl(plugin.id) : undefined,
          abort,
          log: (text) => fs.appendFileSync(f('err.txt'), text),
          resumeId: cur.headSessionId,
          newSessionId: turn === 1 ? cur.id : newId(),
          onSessionId: (id) => store.updateSession(meta.id, { head: plugin.id, headSessionId: id }, false),
          onLive: (ctl) => this.live.set(meta.id, ctl),
        },
        host,
      );
      for await (const msg of events) {
        const ev = msg as any;
        // 「考え中のトークン数」は大量に出るので、画面に流すだけで残さない
        if (!(ev.type === 'system' && ev.subtype === 'thinking_tokens')) fs.writeSync(out, `${JSON.stringify(ev)}\n`);
        if (ev.type === 'result') result = ev;
        // Claude の契約で使える量の残りが届いたら、覚えておく
        if (ev.type === 'rate_limit_event') store.setRateLimit(ev.rate_limit_info ?? {});
        if (ev.type === 'system' && ev.subtype === 'api_retry') lastRetry = ev;
        if (ev.type === 'system' && ev.subtype === 'post_turn_summary' && ev.status_detail) {
          store.updateSession(meta.id, { summary: String(ev.status_detail) }, false);
        }
        this.app.emit({ type: 'session-event', sessionId: meta.id, turn, event: ev });
      }
    } catch (e) {
      error = abort.signal.aborted ? '止めた' : (e as Error).message;
    } finally {
      close();
      fs.closeSync(out);
      this.active.delete(meta.id);
      this.live.delete(meta.id);
    }

    let status: SessionStatus = 'idle';
    let lastError: string | undefined;
    if (result?.is_error) {
      status = 'error';
      lastError = String(result.result ?? result.subtype ?? 'エラー');
    } else if (!result) {
      status = 'error';
      lastError = error ?? (lastRetry ? `APIエラーで止まった（${lastRetry.error_status ?? ''} ${lastRetry.error ?? ''}）` : '結果を返さずに終わった');
    }
    // 写しを流し込んだターンが無事に終わったら、もう流し込まない（失敗したら次のターンでもう一度）
    const projected = status === 'idle' && store.session(meta.id)?.projectNext ? { projectNext: false } : {};
    store.updateSession(meta.id, { status, lastError, lastCostUsd: result?.total_cost_usd, ...projected });

    const s = store.session(meta.id)!;
    this.writeTranscript(s);
    if (s.role === 'work') this.deliverResult(s, turn, result, lastError);

    if (s.queue.length) {
      const queued = s.queue;
      store.updateSession(s.id, { queue: [] });
      this.startTurn(s, mergeInputs(queued));
    }
    this.maybeRestart();
  }

  /** このターンの結果を1件だけ残し、メインに届ける。出ていなければ、仕組みが「途中」として作る */
  private deliverResult(s: SessionMeta, turn: number, result: any, error: string | undefined): void {
    const { store } = this.app;
    const sub = this.submitted.get(s.id);
    this.submitted.delete(s.id);
    const r: SessionResult = sub
      ? { sessionId: s.id, turn, kind: sub.kind, body: sub.body, at: nowIso() }
      : { sessionId: s.id, turn, kind: 'progress', body: truncate(fallbackBody(result, error), 4000), at: nowIso(), auto: true };
    store.setResult(r);
    const main = store.main();
    if (main && s.parentId === main.id) {
      this.send(main.id, { text: resultMessage(this.app, r), source: 'result', at: nowIso(), fromSessionId: s.id });
    }
  }

  /** Grep や Read で読み返せる、読みやすい形の記録 */
  private writeTranscript(s: SessionMeta): void {
    const { dataDir } = this.app.config;
    fs.writeFileSync(path.join(sessionDir(dataDir, s.id), 'transcript.md'), `# ${s.title}\n${turnsToText(readTurns(dataDir, s))}\n`);
  }
}

