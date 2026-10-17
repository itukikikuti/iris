// セッション（Claude Code）を動かす。1ターンごとに Agent SDK の query() を1回呼ぶ。
//   メイン … 記憶役。1つだけで、同じセッションをずっと再開し続ける。標準の道具も利用者の設定も渡さず、
//            送信は中継（relay.ts）を通して、送った中身を記憶画面で見られるようにする
//   作ったセッション … メインが作る。制限はかけない。1ターンの終わりに必ず1件の結果を出し、それがメインに届く

import fs from 'node:fs';
import path from 'node:path';
import { query, type Options, type Query } from '@anthropic-ai/claude-agent-sdk';
import { IRIS_DEVICE_ID, type EffortLevel, type InputSource, type ResultKind, type SessionMeta, type SessionResult, type SessionStatus, type TurnInput } from '../shared/types.ts';
import type { App } from './app.ts';
import { ollamaEnv } from './config.ts';
import { mainDir, resolveInside } from './folder.ts';
import { carrySessionRecord } from './migrate.ts';
import { remoteSpawner } from './devices.ts';
import { claudeTokenEnv } from './secrets.ts';
import { MAIN_TOOLS, confineToFolder, requireResult } from './hooks.ts';
import { mainAppend, workAppend } from './prompts.ts';
import { createMainTools, createWorkTools, resultMessage } from './tools.ts';
import { readTurns, sessionDir, turnFile, turnsToText } from './transcript.ts';
import { firstLine, newId, nowIso, truncate } from './util.ts';

/** 画面の無い実行では使えない（またはこの仕組みの道具と役割が重なる）標準の道具 */
const DISALLOWED_TOOLS = [
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
  'CronCreate',
  'CronDelete',
  'CronList',
  'ScheduleWakeup',
  'PushNotification',
  'RemoteTrigger',
];

/** 利用者が自分で設定しうる CLAUDE_* は残す */
const KEEP_ENV = new Set([
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
  'CLAUDE_CODE_GIT_BASH_PATH',
]);

/** サーバー自体が Claude Code の中から起動されたときに漏れてくる環境変数を取り除く */
export function handEnv(base: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    const inherited = k === 'CLAUDECODE' || k === 'AI_AGENT' || (k.startsWith('CLAUDE_') && !KEEP_ENV.has(k));
    if (!inherited && v !== undefined) env[k] = v;
  }
  return env;
}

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
  /** 動いているターンの Claude Code。エフォートの切り替えなど、途中で指示を送るのに使う */
  private live = new Map<string, Query>();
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
    const main = store.main();
    const dir = mainDir(config);
    if (main && path.resolve(main.cwd) !== path.resolve(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      if (main.turns === 0 || carrySessionRecord(main.id, dir)) store.updateSession(main.id, { cwd: dir }, false);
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

  private isClaude(modelId: string): boolean {
    return this.app.config.models.find((m) => m.id === modelId)?.claude !== undefined;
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

  /** メインのモデルを変える。次のターンから効く */
  setMainModel(modelId: string): SessionMeta {
    const main = this.ensureMain();
    if (!this.app.config.models.some((m) => m.id === modelId)) throw new Error(`知らないモデル: ${modelId}`);
    return this.app.store.updateSession(main.id, { modelId, effort: this.isClaude(modelId) ? main.effort : undefined }, false);
  }

  /** メインが新しいセッションを作る */
  createSession(opts: CreateSessionOptions): SessionMeta {
    const { config, store } = this.app;
    const modelId = this.pickModel(opts.modelId);
    // iris 自身（既定）は、機器を指さないのと同じ
    const wanted = opts.deviceId && opts.deviceId !== IRIS_DEVICE_ID ? opts.deviceId : undefined;
    const device = wanted ? store.device(wanted) : undefined;
    if (wanted && !device) throw new Error(`機器が見つからない: ${opts.deviceId}（使える機器: ${[IRIS_DEVICE_ID, ...store.devices.map((d) => d.id)].join('、')}）`);
    // 機器の上のフォルダは、ここからは確かめられない（無ければ機器の上で起こすときに分かる）
    const cwd = device ? opts.cwd?.trim() || device.defaultCwd || '' : opts.cwd?.trim() ? path.resolve(opts.cwd.trim()) : config.defaultCwd;
    if (!device && !fs.existsSync(cwd)) throw new Error(`作業フォルダが存在しない: ${cwd}`);
    const now = nowIso();
    const meta = store.addSession({
      id: newId(),
      role: 'work',
      title: opts.title?.trim() || firstLine(opts.message, 40) || '（無題）',
      modelId,
      cwd,
      deviceId: device?.id,
      // エフォートは Claude のモデルのときだけ持たせる
      effort: this.isClaude(modelId) ? opts.effort : undefined,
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
    void this.live.get(s.id)?.applyFlagSettings({ effortLevel: effort }).catch(() => {});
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

  /** 役割ごとの Claude Code の起動のしかた */
  private options(meta: SessionMeta, turn: number, abort: AbortController, errFile: string): Options {
    const { config, store, relay } = this.app;
    const model = config.models.find((m) => m.id === meta.modelId) ?? config.models[0];
    // ターンの途中で変えられているかもしれないので、いまの値を引き直す
    const effort = store.session(meta.id)?.effort;
    const common: Options = {
      cwd: meta.cwd,
      model: model.ollama ?? (model.claude || undefined),
      // 考える量。Claude のモデルのときだけ渡す（Ollama には意味が無い）
      ...(model.claude !== undefined && effort ? { effort } : {}),
      ...(turn === 1 ? { sessionId: meta.id } : { resume: meta.id }),
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      // Claude Code 自身の自動メモリ（Markdown のメモ）とその整理は使わない
      settings: { autoMemoryEnabled: false, autoDreamEnabled: false },
      forwardSubagentText: true,
      abortController: abort,
      stderr: (d) => fs.appendFileSync(errFile, d),
    };
    const modelEnv = model.ollama ? ollamaEnv(config.ollamaHost, model.ollama) : {};
    // iris が預かっている Claude のトークン（あれば）。iris の中で動く Claude Code に渡す
    const tokenEnv = model.ollama ? {} : claudeTokenEnv(config.dataDir);

    if (meta.role === 'main') {
      fs.mkdirSync(meta.cwd, { recursive: true });
      return {
        ...common,
        systemPrompt: { type: 'preset', preset: 'claude_code', append: mainAppend(this.app) },
        // 標準の道具は、Web の検索・取得とファイルの道具だけ。ファイルの道具は専用フォルダの中だけに絞る（hook）
        tools: MAIN_TOOLS,
        allowedTools: MAIN_TOOLS,
        hooks: confineToFolder(meta.cwd, (p) => {
          try {
            resolveInside(meta.cwd, p);
            return true;
          } catch {
            return false;
          }
        }),
        mcpServers: { iris: createMainTools(this.app, meta.id) },
        strictMcpConfig: true,
        // 利用者の設定（CLAUDE.md・プラグイン・hook）は何も読ませない
        settingSources: [],
        // 送信は中継を通す。本来の送り先（Anthropic か Ollama）へは中継が届ける
        env: { ...handEnv(process.env), ...tokenEnv, ...modelEnv, ANTHROPIC_BASE_URL: relay.baseUrl() },
      };
    }
    const device = meta.deviceId ? store.device(meta.deviceId) : undefined;
    if (meta.deviceId && !device) throw new Error(`機器「${meta.deviceId}」の登録が消えている`);
    const work: Options = {
      ...common,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: workAppend(this.app, device) },
      mcpServers: { iris: createWorkTools(this.app, meta.id) },
      disallowedTools: DISALLOWED_TOOLS,
      // 1ターンに必ず1件、結果を出させる
      hooks: requireResult(meta.id, () => this.submitted.has(meta.id)),
      settingSources: ['user', 'project', 'local'],
      env: { ...handEnv(process.env), ...tokenEnv, ...modelEnv },
    };
    if (!device) return work;
    // 機器の上で動かす。ここ（iris）の作業フォルダは使わないので、確かに在る場所を渡しておく
    return {
      ...work,
      cwd: sessionDir(config.dataDir, meta.id),
      spawnClaudeCodeProcess: remoteSpawner({
        dataDir: config.dataDir,
        device,
        cwd: meta.cwd,
        ollamaHost: model.ollama ? config.ollamaHost : undefined,
        onStderr: (d) => fs.appendFileSync(errFile, d),
      }),
    };
  }

  private async runTurn(meta: SessionMeta, input: TurnInput, turn: number, abort: AbortController): Promise<void> {
    const { config, store } = this.app;
    const f = (kind: Parameters<typeof turnFile>[3]) => turnFile(config.dataDir, meta.id, turn, kind);
    let result: any;
    let lastRetry: any;
    let error: string | undefined;
    const out = fs.openSync(f('out.jsonl'), 'a');
    try {
      const q = query({ prompt: input.text, options: this.options(meta, turn, abort, f('err.txt')) });
      this.live.set(meta.id, q);
      for await (const msg of q) {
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
    store.updateSession(meta.id, { status, lastError, lastCostUsd: result?.total_cost_usd });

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

