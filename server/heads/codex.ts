// 頭：Codex（Codex SDK。中で `codex exec` を動かす）。
//   - iris の道具は MCP の設定（HTTP の URL）で渡す（mcp-http.ts）
//   - この仕組みの約束は developer_instructions で渡す
//   - hook（Stop・PreToolUse）は「外のコマンド」なので、codex-hook.mjs を挟んで iris に問い合わせる。
//     iris が書いた hook を信頼させるため、codex に --dangerously-bypass-hook-trust を付けて起こす（入口のスクリプト）
//   - Codex のログインは iris 専用の置き場所（<データ>/.codex）に持つ
//   - 出来事は Claude Code の stream-json の形に直して返す（画面と記録はその形を読む）
// メイン：シェルとファイルの書き換え（apply_patch）は hook で断り、ファイルは iris の道具（専用フォルダの中だけ）で扱う。
//         Web 検索は使える（Codex の外で動く道具なので hook は効かない）
// 作ったセッション：制限なし（サンドボックスなし・確認なし）。Stop hook で結果を必ず1件出させる

import fs from 'node:fs';
import path from 'node:path';
import { Codex, type ThreadEvent, type ThreadItem, type ThreadOptions } from '@openai/codex-sdk';
import { APP_DIR } from '../config.ts';
import { RESULT_NUDGE } from '../hooks.ts';
import { mainAppend, workAppend } from '../prompts.ts';
import { createMainTools, createWorkTools } from '../tools.ts';
import { handEnv } from '../util.ts';
import type { Head, HeadTurn } from './types.ts';

/** iris の Codex の置き場所（ログイン・スレッドの記録） */
export const codexHome = (dataDir: string) => path.join(dataDir, '.codex');

/** codex を起こす入口。hook を信頼させる指定を足す（Windows では入口が作れないので hook なしで動かす） */
function launcher(dataDir: string): string | undefined {
  if (process.platform === 'win32') return undefined;
  const file = path.join(dataDir, 'bin', 'codex-iris');
  const codexJs = path.join(APP_DIR, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const body = `#!/bin/sh\n# iris が codex を起こす入口（iris が書いた hook を信頼させる）\nsub="$1"; shift\nexec '${process.execPath}' '${codexJs}' "$sub" --dangerously-bypass-hook-trust "$@"\n`;
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== body) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, { mode: 0o755 });
  }
  return file;
}

const hookCommand = (url: string) => `'${process.execPath}' '${path.join(APP_DIR, 'server', 'codex-hook.mjs')}' '${url}'`;

/** メインに使わせてよい道具（iris の道具だけ）。Codex の MCP の道具の名前は版によって形が違うので、iris の名前を含むかで見る */
const isIrisTool = (name: string) => /(^|__|\.)iris(__|\.)/.test(name);

/** Codex の項目を、Claude Code の stream-json の形（assistant の tool_use と user の tool_result）に直す */
function* toEvents(item: ThreadItem, phase: 'started' | 'completed'): Generator<any> {
  const use = (name: string, input: unknown) => ({
    type: 'assistant',
    uuid: `${item.id}-use`,
    message: { content: [{ type: 'tool_use', id: item.id, name, input }] },
  });
  const result = (content: string, isError = false) => ({
    type: 'user',
    uuid: `${item.id}-result`,
    message: { content: [{ type: 'tool_result', tool_use_id: item.id, content, is_error: isError }] },
  });
  switch (item.type) {
    case 'agent_message':
      if (phase === 'completed') yield { type: 'assistant', uuid: item.id, message: { content: [{ type: 'text', text: item.text }] } };
      return;
    case 'reasoning':
      if (phase === 'completed') yield { type: 'assistant', uuid: item.id, message: { content: [{ type: 'thinking', thinking: item.text }] } };
      return;
    case 'command_execution':
      if (phase === 'started') yield use('Bash', { command: item.command });
      else yield result(item.aggregated_output || `（終了コード ${item.exit_code ?? '?'}）`, item.status === 'failed' || (item.exit_code ?? 0) !== 0);
      return;
    case 'file_change':
      if (phase === 'started') yield use('apply_patch', { changes: item.changes });
      else yield result(item.changes.map((c) => `${c.kind}: ${c.path}`).join('\n'), item.status === 'failed');
      return;
    case 'mcp_tool_call':
      if (phase === 'started') yield use(`mcp__${item.server}__${item.tool}`, item.arguments ?? {});
      else {
        const text = item.error?.message ?? (item.result?.content ?? []).map((c: any) => (c?.type === 'text' ? c.text : '')).join('\n');
        yield result(text, item.status === 'failed');
      }
      return;
    case 'web_search':
      if (phase === 'started') yield use('WebSearch', { query: item.query });
      else yield result('');
      return;
    case 'todo_list':
      if (phase === 'completed')
        yield use('TodoWrite', { todos: item.items.map((i) => ({ content: i.text, status: i.completed ? 'completed' : 'pending' })) });
      return;
    case 'error':
      // hook の信頼を飛ばしたことの知らせは、iris が自分で付けた指定なので出さない
      if (phase === 'completed' && !item.message.includes('--dangerously-bypass-hook-trust')) yield { type: 'system', subtype: 'notice', uuid: item.id, text: item.message };
      return;
  }
}

export const codexHead: Head = {
  id: 'codex',
  async *run(t) {
    const { app, meta, model } = t;
    const { config, store } = app;
    const isMain = meta.role === 'main';
    const hooksOn = !!launcher(config.dataDir);
    const started = Date.now();
    let lastText = '';
    let usage: any;

    // そのターンの iris の道具と hook の入口
    const ends = app.mcpHttp.open({
      tools: () => (isMain ? createMainTools(app, meta.id, 'codex') : createWorkTools(app, meta.id)).instance,
      hooks: {
        // 結果を出さずに終えようとしたら、一度だけ止めて出させる（作ったセッション）
        Stop: (i) => (isMain || t.hasResult() || i?.stop_hook_active ? {} : { decision: 'block', reason: RESULT_NUDGE }),
        // メインは iris の道具だけ（シェル・apply_patch などは断る）
        PreToolUse: (i) =>
          !isMain || isIrisTool(String(i?.tool_name ?? ''))
            ? {}
            : {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'deny',
                  permissionDecisionReason: 'メインでは iris の道具（専用フォルダ・セッション）と Web 検索だけを使う',
                },
              },
      },
    });

    try {
      const hooks = hooksOn
        ? {
            Stop: [{ hooks: [{ type: 'command', command: hookCommand(ends.hookUrl('Stop')), timeout: 30 }] }],
            ...(isMain ? { PreToolUse: [{ hooks: [{ type: 'command', command: hookCommand(ends.hookUrl('PreToolUse')), timeout: 30 }] }] } : {}),
          }
        : undefined;
      const codex = new Codex({
        codexPathOverride: launcher(config.dataDir),
        env: { ...handEnv(process.env), CODEX_HOME: codexHome(config.dataDir) },
        config: {
          developer_instructions: isMain ? mainAppend(app) : workAppend(app, t.device),
          // iris の道具は確認なしで使わせる（確認なし（approval never）のままだと、MCP の道具は呼ぶたびに断られる）
          mcp_servers: { iris: { url: ends.mcpUrl, default_tools_approval_mode: process.env.IRIS_CODEX_MCP_APPROVAL ?? 'approve' } },
          ...(hooks ? { hooks } : {}),
          // メインには作業フォルダの AGENTS.md などを読ませない（利用者の設定を読ませないのと同じ）。
          // メインの送信は中継を通し、送った中身を記憶画面で見られるようにする（WebSocket を使わせず、普通の HTTP で送らせる）
          ...(isMain
            ? {
                project_doc_max_bytes: 0,
                openai_base_url: app.relay.baseUrl('codex'),
                features: { responses_websockets: false, responses_websockets_v2: false },
              }
            : {}),
        },
      });
      fs.mkdirSync(codexHome(config.dataDir), { recursive: true });
      const effort = store.session(meta.id)?.effort;
      const opts: ThreadOptions = {
        model: model.codex || undefined,
        workingDirectory: meta.cwd,
        skipGitRepoCheck: true,
        approvalPolicy: 'never',
        // メインは書ける場所を専用フォルダだけにし、Web 検索だけ外に出す。作ったセッションは制限なし
        sandboxMode: isMain ? 'workspace-write' : 'danger-full-access',
        networkAccessEnabled: !isMain,
        webSearchMode: 'live',
        ...(effort ? { modelReasoningEffort: effort } : {}),
      };
      const thread = t.resumeId ? codex.resumeThread(t.resumeId, opts) : codex.startThread(opts);

      const runOnce = async function* (prompt: string): AsyncGenerator<any> {
        const { events } = await thread.runStreamed(prompt, { signal: t.abort.signal });
        for await (const ev of events as AsyncGenerator<ThreadEvent>) {
          if (ev.type === 'thread.started') {
            t.onSessionId(ev.thread_id);
            yield { type: 'system', subtype: 'init', session_id: ev.thread_id, model: model.codex || 'codex', tools: [] };
          } else if (ev.type === 'item.started') {
            yield* toEvents(ev.item, 'started');
          } else if (ev.type === 'item.completed') {
            if (ev.item.type === 'agent_message') lastText = ev.item.text;
            yield* toEvents(ev.item, 'completed');
          } else if (ev.type === 'turn.completed') {
            usage = ev.usage;
          } else if (ev.type === 'turn.failed') {
            // 理由が空のこともあるので、そのときは出来事を丸ごと出す
            throw new Error(ev.error?.message || `ターンが失敗した: ${JSON.stringify(ev)}`);
          } else if (ev.type === 'error') {
            // 「つなぎ直している」などの途中の知らせ。これだけでは失敗ではない（失敗なら turn.failed か、codex が終わる）
            fs.appendFileSync(t.errFile, `${ev.message}\n`);
            yield { type: 'system', subtype: 'notice', text: ev.message };
          }
        }
      };

      yield* runOnce(t.prompt);
      // hook が使えないとき（Windows など）は、結果が出ていなければ一度だけ頼み直す
      if (!hooksOn && !isMain && !t.hasResult()) yield* runOnce(RESULT_NUDGE);
      yield { type: 'result', subtype: 'success', is_error: false, result: lastText, num_turns: 1, duration_ms: Date.now() - started, usage };
    } catch (e) {
      if (t.abort.signal.aborted) throw e;
      const msg = (e as Error).message || String(e) || '（理由が分からない）';
      fs.appendFileSync(t.errFile, `${(e as Error).stack ?? msg}\n`);
      yield { type: 'result', subtype: 'error', is_error: true, result: msg, duration_ms: Date.now() - started };
    } finally {
      ends.close();
    }
  },
};
