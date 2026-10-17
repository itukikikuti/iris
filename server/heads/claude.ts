// 頭：Claude Code（Claude Agent SDK）。Claude と Ollama のモデルはこれで動く。
//   メイン … 標準の道具は Web とファイル（専用フォルダの中だけ）。利用者の設定は読ませない。送信は中継を通す
//   作ったセッション … 制限なし。Stop hook で結果を必ず1件出させる。機器の上でも動かせる

import fs from 'node:fs';
import { query, type Options } from '@anthropic-ai/claude-agent-sdk';
import { ollamaEnv } from '../config.ts';
import { remoteSpawner } from '../devices.ts';
import { resolveInside } from '../folder.ts';
import { MAIN_TOOLS, confineToFolder, requireResult } from '../hooks.ts';
import { mainAppend, workAppend } from '../prompts.ts';
import { claudeTokenEnv } from '../secrets.ts';
import { createMainTools, createWorkTools } from '../tools.ts';
import { sessionDir } from '../transcript.ts';
import { handEnv } from '../util.ts';
import type { Head, HeadTurn } from './types.ts';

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

function options(t: HeadTurn): Options {
  const { app, meta, model, abort, errFile, device } = t;
  const { config, store, relay } = app;
  // ターンの途中で変えられているかもしれないので、いまの値を引き直す
  const effort = store.session(meta.id)?.effort;
  const common: Options = {
    cwd: meta.cwd,
    model: model.ollama ?? (model.claude || undefined),
    // 考える量。Claude のモデルのときだけ渡す（Ollama には意味が無い）
    ...(model.claude !== undefined && effort ? { effort } : {}),
    ...(t.resumeId ? { resume: t.resumeId } : { sessionId: t.newSessionId }),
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
      systemPrompt: { type: 'preset', preset: 'claude_code', append: mainAppend(app) },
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
      mcpServers: { iris: createMainTools(app, meta.id, 'claude') },
      strictMcpConfig: true,
      // 利用者の設定（CLAUDE.md・プラグイン・hook）は何も読ませない
      settingSources: [],
      // 送信は中継を通す。本来の送り先（Anthropic か Ollama）へは中継が届ける
      env: { ...handEnv(process.env), ...tokenEnv, ...modelEnv, ANTHROPIC_BASE_URL: relay.baseUrl() },
    };
  }
  const work: Options = {
    ...common,
    systemPrompt: { type: 'preset', preset: 'claude_code', append: workAppend(app, device) },
    mcpServers: { iris: createWorkTools(app, meta.id) },
    disallowedTools: DISALLOWED_TOOLS,
    // 1ターンに必ず1件、結果を出させる
    hooks: requireResult(meta.id, t.hasResult),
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

export const claudeHead: Head = {
  id: 'claude',
  async *run(t) {
    const q = query({ prompt: t.prompt, options: options(t) });
    t.onLive?.({ setEffort: (e) => void q.applyFlagSettings({ effortLevel: e }).catch(() => {}) });
    // 新しく始めたときは、渡した ID がそのまま会話の ID になる
    if (!t.resumeId) t.onSessionId(t.newSessionId);
    for await (const msg of q) yield msg;
  },
};
