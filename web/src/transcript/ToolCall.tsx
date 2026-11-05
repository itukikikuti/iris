import { useState, type ReactNode } from 'react';
import {
  Bot,
  Check,
  ChevronRight,
  Eye,
  FilePen,
  FilePlus,
  FileText,
  FolderOpen,
  FolderSearch,
  Globe,
  ImageIcon,
  Inbox,
  Layers,
  ListChecks,
  ListTodo,
  Loader2,
  MessageSquarePlus,
  Plug,
  Search,
  Send,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { RESULT_LABEL, type ResultKind } from '../../../shared/types.ts';
import type { Item, ToolCall, ToolInput } from './build.ts';
import { Diff } from '../components/Diff.tsx';
import { ContentImages, Output, contentText } from '../components/Output.tsx';
import { Markdown } from '../components/Markdown.tsx';
import { ZoomImage, sessionImageUrl, useImageScope } from '../components/Images.tsx';
import { cx, dateTime, langFromPath, shortPath } from '../util.ts';

interface Desc {
  icon: LucideIcon;
  label: string;
  summary?: string;
  head?: boolean;
  /** コマンドやパスなど、等幅で見せるもの */
  mono?: boolean;
}

type HeadDesc = [LucideIcon, string, (i: ToolInput) => string | undefined];

const firstLine = (s: unknown) => String(s ?? '').split('\n')[0];

/** iris のツール（ユーザーとのやり取りや記憶）は目立たせる */
const HEAD_TOOLS: Record<string, HeadDesc> = {
  submit_result: [Inbox, '結果を送信', (i) => `${RESULT_LABEL[i.kind as ResultKind] ?? i.kind}: ${firstLine(i.body)}`],
  add_user_todo: [ListTodo, 'ToDo を追加', (i) => i.title],
  list_todos: [ListTodo, 'ToDo 一覧', (i) => i.status],
  finish_todo: [ListChecks, 'ToDo を完了', (i) => i.answer ?? i.id],
  update_todo: [ListTodo, 'ToDo を更新', (i) => i.title ?? i.id],
  delete_todo: [Trash2, 'ToDo を削除', (i) => i.id],
  list_results: [Inbox, '結果一覧', () => undefined],
  list_sessions: [Layers, 'セッション一覧', () => undefined],
  start_session: [MessageSquarePlus, 'セッションを作成', (i) => i.title ?? i.prompt],
  send_to_session: [Send, 'セッションへ送信', (i) => i.message],
  list_files: [FolderOpen, 'ワークスペース: 一覧', (i) => i.path],
  read_file: [FileText, 'ワークスペース: 読み取り', (i) => i.path],
  write_file: [FilePlus, 'ワークスペース: 書き込み', (i) => i.path],
  edit_file: [FilePen, 'ワークスペース: 編集', (i) => i.path],
  delete_file: [Trash2, 'ワークスペース: 削除', (i) => i.path],
};

const firstString = (i: ToolInput | null | undefined): string | undefined => {
  if (!i || typeof i !== 'object') return undefined;
  const v = Object.values(i).find((x) => typeof x === 'string');
  return v as string | undefined;
};

const isAgent = (c: ToolCall) => c.name === 'Agent' || c.name === 'Task';

export function describe(call: ToolCall): Desc {
  const i = call.input ?? {};
  const mcp = call.name.match(/^mcp__(.+?)__(.+)$/);
  if (mcp) {
    // 以前の名前（allama）の頃の記録にも、同じ道具が allama の名前で残っている
    const h = mcp[1] === 'iris' || mcp[1] === 'allama' ? HEAD_TOOLS[mcp[2]] : undefined;
    if (h) return { icon: h[0], label: h[1], summary: h[2](i), head: true };
    return { icon: Plug, label: `${mcp[1]}: ${mcp[2]}`, summary: firstString(i) };
  }
  const inPath = i.path ? `  ${shortPath(i.path, 2)}` : '';
  switch (call.name) {
    case 'Bash':
    case 'PowerShell':
      return {
        icon: Terminal,
        label: call.name === 'Bash' ? 'コマンド実行' : 'PowerShell',
        summary: i.description || i.command,
        mono: !i.description,
      };
    case 'Read':
      return { icon: FileText, label: '読み取り', summary: shortPath(i.file_path) + (i.offset ? `（${i.offset} 行目から）` : ''), mono: true };
    case 'Write':
      return { icon: FilePlus, label: '書き込み', summary: shortPath(i.file_path), mono: true };
    case 'Edit':
    case 'MultiEdit':
      return { icon: FilePen, label: '編集', summary: shortPath(i.file_path), mono: true };
    case 'NotebookEdit':
      return { icon: FilePen, label: 'ノートブック編集', summary: shortPath(i.notebook_path), mono: true };
    case 'Glob':
      return { icon: FolderSearch, label: 'ファイル検索', summary: `${i.pattern ?? ''}${inPath}`, mono: true };
    case 'Grep':
      return { icon: Search, label: '検索', summary: `${i.pattern ?? ''}${inPath}`, mono: true };
    case 'WebFetch':
      return { icon: Globe, label: 'Web ページ取得', summary: i.url, mono: true };
    case 'WebSearch':
      return { icon: Globe, label: 'Web 検索', summary: i.query };
    case 'Agent':
    case 'Task':
      return { icon: Bot, label: 'サブエージェント', summary: i.description };
    case 'TaskOutput':
      return { icon: Bot, label: 'サブエージェント待機' };
    case 'TaskCreate':
      return { icon: ListTodo, label: 'タスク作成', summary: i.subject };
    case 'TaskUpdate':
      return { icon: ListTodo, label: 'タスク更新', summary: i.subject ?? i.status };
    case 'TaskList':
    case 'TaskGet':
      return { icon: ListTodo, label: 'タスク確認' };
    case 'Skill':
      return { icon: Sparkles, label: 'スキル', summary: i.skill };
    case 'ToolSearch':
      return { icon: Wrench, label: 'ツール検索', summary: i.query };
    case 'SendMessage':
      return { icon: Send, label: 'メッセージ送信', summary: i.summary ?? i.to };
    case 'Monitor':
      return { icon: Eye, label: '監視', summary: i.description };
    case 'image_gen':
      return { icon: ImageIcon, label: '画像生成', summary: i.prompt };
    default:
      return { icon: Wrench, label: call.name, summary: firstString(i) };
  }
}

function resultState(call: ToolCall): 'running' | 'done' | 'error' {
  if (call.result?.isError) return 'error';
  if (isAgent(call)) {
    if (call.agent?.status) return call.agent.status === 'completed' ? 'done' : 'error';
    const t = call.result ? contentText(call.result.content) : '';
    return call.result && !/^Async agent launched/i.test(t) ? 'done' : 'running';
  }
  return call.result ? 'done' : 'running';
}

export function ToolCallView({ call, live, renderItems }: { call: ToolCall; live: boolean; renderItems: (items: Item[], live: boolean) => ReactNode }) {
  const [open, setOpen] = useState(false);
  if (call.name === 'TodoWrite' && Array.isArray(call.input?.todos)) return <TodoCard todos={call.input.todos} />;

  const d = describe(call);
  const state = resultState(call);
  const spinning = state === 'running' && live;
  const Icon = d.icon;
  const agentSteps = isAgent(call) ? call.children.filter((c) => c.kind === 'tool').length : 0;

  return (
    <div className={cx('tool', d.head && 'tool-head', state === 'error' && 'is-error', open && 'open')}>
      <button type="button" className="tool-row" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon className="tool-icon" size={15} aria-hidden="true" />
        <span className="tool-label">{d.label}</span>
        {d.summary && <span className={cx('tool-summary', d.mono && 'mono')}>{d.summary}</span>}
        {agentSteps > 0 && <span className="tool-count">{agentSteps} ステップ</span>}
        {spinning && <Loader2 className="spin tool-state" size={14} aria-label="実行中" />}
        {state === 'error' && <span className="tool-error-tag">エラー</span>}
        <ChevronRight className="chev" size={14} aria-hidden="true" />
      </button>
      {spinning && isAgent(call) && call.agent?.progress && !open && <div className="tool-progress">{call.agent.progress}</div>}
      <InlineImages call={call} />
      {open && (
        <div className="tool-detail">
          <Detail call={call} live={live} renderItems={renderItems} />
        </div>
      )}
    </div>
  );
}

/** 画像を作った・読んだ道具は、開かなくても画像を見せる */
function InlineImages({ call }: { call: ToolCall }) {
  const scope = useImageScope();
  let srcs: string[] = [];
  if (call.name === 'image_gen' && typeof call.input?.path === 'string' && scope) srcs = [sessionImageUrl(scope, call.input.path)];
  else if (call.name === 'Read' && call.result && !call.result.isError) srcs = base64Images(call.result.content);
  if (!srcs.length) return null;
  const alt = call.name === 'image_gen' ? String(call.input?.prompt ?? '生成した画像') : String(call.input?.file_path ?? '').split('/').pop() ?? '';
  return (
    <div className="tool-images">
      {srcs.map((src, k) => (
        <ZoomImage key={k} className="tool-image" src={src} alt={alt} />
      ))}
    </div>
  );
}

/** 道具の結果に入っている画像（base64） */
function base64Images(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content
    .filter((c) => c?.type === 'image' && c.source?.type === 'base64' && typeof c.source.data === 'string')
    .map((c) => `data:${c.source.media_type};base64,${c.source.data}`);
}

function Detail({ call, live, renderItems }: { call: ToolCall; live: boolean; renderItems: (items: Item[], live: boolean) => ReactNode }) {
  const i = call.input ?? {};
  const r = call.result;
  const text = r ? contentText(r.content) : '';
  const error = r?.isError ? (
    <div className="tool-error">
      <Output text={text || 'エラーが発生しました'} />
    </div>
  ) : null;
  const mcp = call.name.match(/^mcp__(?:iris|allama)__(.+)$/);

  if (mcp) return <HeadDetail name={mcp[1]} input={i} resultText={text} isError={!!r?.isError} />;

  switch (call.name) {
    case 'Bash':
    case 'PowerShell':
      return (
        <>
          <pre className="cmd">
            <span className="prompt">{call.name === 'Bash' ? '$' : 'PS>'}</span> {i.command}
          </pre>
          {r && (r.isError ? error : text ? <Output text={text} /> : <p className="tool-empty">出力はありません</p>)}
        </>
      );
    case 'Read': {
      if (!r) return <div className="path">{i.file_path}</div>;
      if (r.isError) return error;
      const file = r.meta?.file;
      return (
        <>
          <div className="path">{i.file_path}</div>
          {typeof file?.content === 'string' ? (
            <Output text={file.content} lang={langFromPath(i.file_path)} maxLines={30} />
          ) : (
            // 画像は行の下にいつも出している
            text && <Output text={text} />
          )}
        </>
      );
    }
    case 'Write':
      return (
        <>
          <div className="path">{i.file_path}</div>
          <Output text={String(i.content ?? '')} lang={langFromPath(i.file_path)} maxLines={30} />
          {error}
        </>
      );
    case 'Edit':
      return (
        <>
          <div className="path">{i.file_path}</div>
          {r?.isError ? error : <Diff hunks={r?.meta?.structuredPatch} oldText={i.old_string} newText={i.new_string} />}
        </>
      );
    case 'MultiEdit':
      return (
        <>
          <div className="path">{i.file_path}</div>
          {r?.isError ? (
            error
          ) : r?.meta?.structuredPatch?.length ? (
            <Diff hunks={r.meta.structuredPatch} />
          ) : (
            (i.edits ?? []).map((e: { old_string?: string; new_string?: string }, k: number) => <Diff key={k} oldText={e.old_string} newText={e.new_string} />)
          )}
        </>
      );
    case 'Agent':
    case 'Task': {
      const final = call.agent?.summary ?? (resultState(call) === 'done' ? text : '');
      return (
        <>
          <details className="agent-prompt">
            <summary>
              <ChevronRight className="chev" size={13} aria-hidden="true" />
              依頼内容{i.subagent_type ? <span className="agent-type">{i.subagent_type}</span> : null}
            </summary>
            <Markdown text={String(i.prompt ?? '')} />
          </details>
          {call.children.length > 0 && <div className="nested">{renderItems(call.children, live)}</div>}
          {final && (
            <div className="agent-final">
              <div className="label">結果</div>
              <Markdown text={final} />
            </div>
          )}
          {r?.isError && !final && error}
        </>
      );
    }
    case 'WebFetch':
      return (
        <>
          <a className="path" href={i.url} target="_blank" rel="noopener noreferrer">
            {i.url}
          </a>
          {i.prompt && <p className="tool-note">{i.prompt}</p>}
          {r && (r.isError ? error : <Output text={text} />)}
        </>
      );
    default:
      return (
        <>
          <div className="tool-section-label">入力</div>
          <pre className="plain json">{JSON.stringify(i, null, 2)}</pre>
          {r && <div className="tool-section-label">{r.isError ? 'エラー' : '結果'}</div>}
          {r && (r.isError ? error : text ? <Output text={text} /> : <p className="tool-empty">結果はありません</p>)}
          {r && <ContentImages content={r.content} />}
        </>
      );
  }
}

function HeadDetail({ name, input, resultText, isError }: { name: string; input: ToolInput; resultText: string; isError: boolean }) {
  const title = input.question ?? input.title ?? input.text ?? input.query ?? input.message ?? input.prompt ?? (name === 'submit_result' ? undefined : input.path);
  const body = input.detail ?? input.body;
  return (
    <div className="head-detail">
      {name === 'submit_result' && input.kind && <span className={cx('badge', resultBadge(input.kind))}>{RESULT_LABEL[input.kind as ResultKind] ?? input.kind}</span>}
      {title && <div className="head-title">{String(title)}</div>}
      {body && <Markdown text={String(body)} />}
      {name === 'start_session' && input.prompt && input.title && <Markdown text={String(input.prompt)} />}
      {Array.isArray(input.options) && input.options.length > 0 && (
        <div className="chips">
          {input.options.map((o: string, k: number) => (
            <span key={k} className="chip">
              {o}
            </span>
          ))}
        </div>
      )}
      {input.due && <div className="head-meta">期限: {dateTime(input.due)}</div>}
      {resultText && <div className={cx('head-result', isError && 'is-error')}>{resultText}</div>}
    </div>
  );
}

export function resultBadge(kind: string): string {
  return kind === 'question' ? 'badge-accent' : kind === 'done' ? 'badge-ok' : 'badge-info';
}

function TodoCard({ todos }: { todos: { content: string; status: string; activeForm?: string }[] }) {
  const done = todos.filter((t) => t.status === 'completed').length;
  return (
    <div className="todo-card">
      <div className="todo-head">
        <ListChecks size={15} aria-hidden="true" />
        <span>ToDo</span>
        <span className="todo-progress num">
          {done}/{todos.length}
        </span>
        <span className="todo-bar" aria-hidden="true">
          <span style={{ width: `${todos.length ? (done / todos.length) * 100 : 0}%` }} />
        </span>
      </div>
      <ul>
        {todos.map((t, k) => (
          <li key={k} className={`todo-${t.status}`}>
            <span className="box" aria-hidden="true">
              {t.status === 'completed' ? <Check size={11} strokeWidth={3} /> : t.status === 'in_progress' ? <span className="box-dot" /> : null}
            </span>
            <span className="sr-only">{t.status === 'completed' ? '完了: ' : t.status === 'in_progress' ? '実行中: ' : '未着手: '}</span>
            <span>{t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

