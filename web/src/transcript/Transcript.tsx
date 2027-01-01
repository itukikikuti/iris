import { createContext, useContext, useMemo, useState } from 'react';
import { Brain, ChevronRight, CircleAlert, FileText, Folder, Inbox, Layers, Loader2, MessageSquarePlus, MessageSquareReply, Monitor, RotateCw, Send, Sparkles } from 'lucide-react';
import { APPROVAL_REQUEST_MAX, type Approval, type ApprovalStatus, type TurnData, type TurnInput } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { contentText } from '../components/Output.tsx';
import { buildItems, type Item, type StreamEvent, type ToolCall } from './build.ts';
import { ToolCallView } from './ToolCall.tsx';
import { Markdown } from '../components/Markdown.tsx';
import { ImageScope, ZoomImage, isImagePath, markdownImages, scopedImageSrc, withoutMarkdownImages, sessionImageUrl, useImageScope } from '../components/Images.tsx';
import { cx, dateTime, duration } from '../util.ts';

/** セッション ID からタイトルを引く（入力の出どころを見せるため）。main はメインかエージェント（href はその会話。メインは /） */
export type SessionLookup = (id: string) => { title: string; main?: boolean; href?: string } | undefined;

/** start_session の許可待ちを ID から引く（デバイスとモデルは画面に出す名前にして） */
export type ApprovalLookup = (id: string) => { approval: Omit<Approval, 'prompt'>; device: string; model: string } | undefined;

const Approvals = createContext<ApprovalLookup | undefined>(undefined);

/** 書いている途中の文字（まだ記録に無い。かたまりが完成したら記録の返答に置き換わる） */
export interface Streaming {
  text: string;
  thinking: string;
}

/** sessionId はこのやり取りのセッション（Markdown の画像のパスを、このセッションの画像として読む）。streaming は最後のターンの後ろに出す */
export function Transcript({
  turns,
  running,
  lookup,
  approvals,
  sessionId,
  streaming,
}: {
  turns: TurnData[];
  streaming?: Streaming;
  running: boolean;
  lookup?: SessionLookup;
  approvals?: ApprovalLookup;
  sessionId?: string;
}) {
  const items = useMemo(() => {
    const last = turns[turns.length - 1];
    if (!streaming || !last) return buildItems(turns);
    const content = [{ type: 'thinking', thinking: streaming.thinking }, { type: 'text', text: streaming.text }];
    return buildItems([...turns.slice(0, -1), { ...last, events: [...last.events, { type: 'assistant', message: { content } }] }]);
  }, [turns, streaming]);
  // 動いているのは最後のターンだけ。それより前の「結果待ち」は中断されたもの
  const lastInput = items.map((it) => it.kind).lastIndexOf('input');
  // key は「ターンの番号-そのターンの中の番号」。そのターンの項目は後ろに足されるだけなので変わらず、
  // 古いターンを前に読み足しても変わらない（全体の中の番号にすると、読み足したときに開いていたツールなどの開閉が別の項目に移る）
  const keys = useMemo(() => {
    let turn = 0;
    let n = 0;
    return items.map((it) => {
      if (it.kind === 'input') {
        turn = it.turn;
        n = 0;
      }
      return `${turn}-${n++}`;
    });
  }, [items]);
  return (
    <ImageScope.Provider value={sessionId}>
      <Approvals.Provider value={approvals}>
        <div className="transcript">
          {items.map((it, k) => (
            <ItemView key={keys[k]} item={it} prev={items[k - 1]} live={running && k >= lastInput} lookup={lookup} />
          ))}
        </div>
      </Approvals.Provider>
    </ImageScope.Provider>
  );
}

function ItemList({ items, live, lookup }: { items: Item[]; live: boolean; lookup?: SessionLookup }) {
  return (
    <>
      {items.map((it, k) => (
        <ItemView key={k} item={it} prev={items[k - 1]} live={live} lookup={lookup} />
      ))}
    </>
  );
}

const renderItems = (items: Item[], live: boolean) => <ItemList items={items} live={live} />;

function ItemView({ item, prev, live, lookup }: { item: Item; prev?: Item; live: boolean; lookup?: SessionLookup }) {
  const approvals = useContext(Approvals);
  switch (item.kind) {
    case 'input':
    case 'interjected':
      return <InputView input={item.input} lookup={lookup} />;
    case 'text':
      return <Markdown className="assistant-text" text={item.text} />;
    case 'thinking':
      return <Thinking text={item.text} />;
    case 'tool': {
      const found = approvals && approvalId(item.call);
      const ap = found ? approvals(found) : undefined;
      if (ap) return <ApprovalCard {...ap} prompt={String(item.call.input.prompt ?? item.call.input.message ?? '')} />;
      return <ToolCallView call={item.call} live={live} renderItems={renderItems} />;
    }
    case 'error':
      return (
        <div className="callout callout-err transcript-error" role="alert">
          <CircleAlert size={16} aria-hidden="true" />
          <div className="callout-body">{item.text}</div>
        </div>
      );
    case 'note':
      if (item.tone === 'divider') return <div className="note-divider">{item.text}</div>;
      if (item.tone === 'warn')
        return (
          <div className="note-warn">
            <RotateCw size={13} aria-hidden="true" />
            <span>{item.text}</span>
          </div>
        );
      return <div className="note">{item.text}</div>;
    case 'result':
      return <TurnFooter ev={item.ev} model={item.model} shownError={prev?.kind === 'error' ? prev.text : undefined} />;
  }
}

function Collapsible({ text, lines = 14 }: { text: string; lines?: number }) {
  const [all, setAll] = useState(false);
  const rows = text.split('\n');
  const long = rows.length > lines || text.length > 1200;
  return (
    <>
      <div className={cx('input-text', long && !all && 'clamped')}>{text}</div>
      {long && (
        <button type="button" className="btn-link input-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? '折りたたむ' : 'すべて表示'}
        </button>
      )}
    </>
  );
}

function InputView({ input, lookup }: { input: TurnInput; lookup?: SessionLookup }) {
  const time = input.at ? <time dateTime={input.at}>{dateTime(input.at)}</time> : null;
  const from = input.fromSessionId ? lookup?.(input.fromSessionId) : undefined;
  // エージェントから（メインと違い、どのエージェントかを添える）。送り手が引けない（削除したエージェントなど）ときは、メインとは呼ばない
  const agent = !!from?.main && !!from.href && from.href !== '/';
  if (input.source === 'result' || input.source === 'session' || input.source === 'approval' || input.source === 'system') {
    const [Icon, label] =
      input.source === 'result'
        ? [Inbox, 'セッションの結果']
        : input.source === 'approval'
          ? [MessageSquarePlus, 'セッション作成・送信の依頼']
          : input.source === 'session'
            ? [Send, (from && !from.main) || (!from && input.fromSessionId) ? 'セッションからのメッセージ' : agent ? 'エージェントからの依頼' : 'メインからの依頼']
            : [Layers, '待機中だったメッセージ'];
    return (
      <div className={cx('input-event', `from-${input.source}`)}>
        <div className="event-label">
          <Icon size={14} aria-hidden="true" />
          <span className="event-label-text">{label}</span>
          {from && (!from.main || agent) && input.fromSessionId && (
            <a className="event-source" href={from.href ?? `/sessions/${input.fromSessionId}`}>
              {from.title}
            </a>
          )}
          {time}
        </div>
        <Collapsible text={withoutMarkdownImages(input.text)} lines={8} />
        <TextImages text={input.text} scope={input.fromSessionId} />
      </div>
    );
  }
  return (
    <div className="bubble-wrap">
      {input.source === 'answer' && (
        <div className="bubble-label">
          <MessageSquareReply size={13} aria-hidden="true" />
          タスクからの返信
        </div>
      )}
      <UserMessage text={input.text} answer={input.source === 'answer'} />
      {time}
    </div>
  );
}

/** start_session・send_to_session の答えに書かれた許可待ちの ID（許可の仕組みより前の記録や、すぐ届けた分には無い） */
function approvalId(call: ToolCall): string | undefined {
  if (!['mcp__iris__start_session', 'mcp__iris__send_to_session'].includes(call.name) || !call.result) return undefined;
  return contentText(call.result.content).match(/approval_id=([0-9a-f]+)/)?.[1];
}

const APPROVAL_BADGE: Record<ApprovalStatus, [string, string]> = {
  pending: ['badge-warn', '許可待ち'],
  approved: ['badge-ok', '許可済み'],
  rejected: ['badge-neutral', '拒否'],
  'auto-rejected': ['badge-err', '自動拒否'],
  failed: ['badge-err', 'エラー'],
};

/** 許可待ちのカード（セッションの作成・作業セッションへの送信）。決着したあとも、どうなったかを残す */
function ApprovalCard({ approval: a, device, model, prompt }: { approval: Omit<Approval, 'prompt'>; device: string; model: string; prompt: string }) {
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null);
  const [err, setErr] = useState('');
  // 本文は開いたときだけ出す。許可を求める文が無い前の分は、何を頼むか分かるよう最初から出す
  const [open, setOpen] = useState(false);
  const [badge, label] = APPROVAL_BADGE[a.status];
  const send = a.kind === 'send';
  // 自動拒否の字数。許可を求める文が無い前の分は、指示・メッセージの字数で拒否していた
  const rejectedLen = [...(a.request ?? prompt).trim()].length;
  const settle = async (approve: boolean) => {
    setBusy(approve ? 'approve' : 'reject');
    setErr('');
    try {
      await api.settleApproval(a.id, approve);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className={cx('approval-card', a.status === 'pending' && 'is-pending')}>
      <div className="approval-head">
        {send ? <Send size={15} aria-hidden="true" /> : <MessageSquarePlus size={15} aria-hidden="true" />}
        <span>{send ? 'セッションへの送信' : 'セッションの作成'}</span>
        <span className={cx('badge', badge)}>{label}</span>
      </div>
      {a.request && <p className="approval-request">{a.request}</p>}
      <div className="approval-title">{send ? <a href={`/sessions/${a.targetId}`}>{a.title}</a> : a.title}</div>
      {!send && (
        <div className="approval-meta">
          <span title="作業するデバイス">
            <Monitor size={13} aria-hidden="true" />
            {device}
          </span>
          <span title="モデル">
            <Sparkles size={13} aria-hidden="true" />
            {model}
          </span>
          <span className="mono" title="作業ディレクトリ">
            <Folder size={13} aria-hidden="true" />
            {a.cwd || 'ホーム'}
          </span>
        </div>
      )}
      {a.request !== undefined && (
        <button type="button" className="btn-link approval-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? '折りたたむ' : `${send ? 'メッセージ' : 'プロンプト'}を表示`}
        </button>
      )}
      {(open || a.request === undefined) && (
        <div className="approval-prompt">
          {a.request === undefined ? <Collapsible text={prompt} lines={8} /> : <div className="input-text">{prompt}</div>}
        </div>
      )}
      {a.status === 'auto-rejected' && (
        <p className="hint">
          {rejectedLen
            ? `${a.request !== undefined ? '許可を求める文' : send ? 'メッセージ' : 'プロンプト'}が長すぎるため、自動で拒否しました（${rejectedLen}字。上限${APPROVAL_REQUEST_MAX}字）。`
            : '許可を求める文が空のため、自動で拒否しました。'}
        </p>
      )}
      {a.status === 'failed' && (
        <p className="form-error">
          <CircleAlert size={14} aria-hidden="true" />
          {send ? '送信' : '作成'}できませんでした: {a.error}
        </p>
      )}
      {a.createdSessionId && (
        <a className="btn-link approval-link" href={`/sessions/${a.createdSessionId}`}>
          作成したセッションを開く
        </a>
      )}
      {a.status === 'pending' && (
        <div className="btn-row end">
          <button type="button" className="btn btn-secondary" disabled={!!busy} onClick={() => settle(false)}>
            {busy === 'reject' && <Loader2 className="spin" size={16} aria-hidden="true" />}
            拒否
          </button>
          <button type="button" className="btn btn-primary" disabled={!!busy} onClick={() => settle(true)}>
            {busy === 'approve' && <Loader2 className="spin" size={16} aria-hidden="true" />}
            許可
          </button>
        </div>
      )}
      {err && (
        <p className="form-error" role="alert">
          <CircleAlert size={14} aria-hidden="true" />
          {err}
        </p>
      )}
    </div>
  );
}

/** 本文のうしろに付く添付ファイルの一覧（サーバーの withAttachments が書く形） */
const ATTACH_HEAD = '【添付ファイル】\n';

/** 本文と添付ファイルに分ける */
function splitAttachments(text: string): { body: string; files: string[] } {
  const at = text.lastIndexOf(ATTACH_HEAD);
  if (at < 0 || (at > 0 && !text.slice(0, at).endsWith('\n\n'))) return { body: text, files: [] };
  const lines = text.slice(at + ATTACH_HEAD.length).split('\n');
  if (!lines.length || !lines.every((l) => l.startsWith('- '))) return { body: text, files: [] };
  return { body: text.slice(0, at).trimEnd(), files: lines.map((l) => l.slice(2)) };
}

/** アップロードしたときに付く、名前の前の印（8桁の16進数と -）を外す */
const fileName = (p: string) => (p.split('/').pop() ?? p).replace(/^[0-9a-f]{8}-/, '');

/** ユーザーの発言。添付した画像はサムネイルで、ほかのファイルは名前で見せる */
function UserMessage({ text, answer }: { text: string; answer: boolean }) {
  const scope = useImageScope();
  const { body, files } = splitAttachments(text);
  const images = scope ? files.filter(isImagePath) : [];
  const others = files.filter((f) => !images.includes(f));
  return (
    <>
      {images.length > 0 && (
        <div className="sent-images">
          {images.map((f) => (
            <ZoomImage key={f} className="sent-thumb" src={sessionImageUrl(scope!, f)} alt={fileName(f)} />
          ))}
        </div>
      )}
      {(body || others.length > 0) && (
        <div className={cx('bubble', answer && 'answer')}>
          {body && <Collapsible text={body} />}
          {others.length > 0 && (
            <div className="bubble-files">
              {others.map((f) => (
                <span key={f} className="bubble-file" title={f}>
                  <FileText size={13} aria-hidden="true" />
                  {fileName(f)}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
}

/** Markdown で表示しない文（セッションの結果など）に書かれた画像を、文の下に並べる。相対パスは、書いたセッション（scope）から数える */
function TextImages({ text, scope }: { text: string; scope?: string }) {
  const ctx = useImageScope();
  const sid = scope ?? ctx;
  const refs = useMemo(() => markdownImages(text), [text]);
  if (!refs.length) return null;
  return (
    <div className="event-images">
      {refs.map((r, k) => (
        <ZoomImage key={k} className="tool-image" src={scopedImageSrc(r.src, sid)} alt={r.alt} />
      ))}
    </div>
  );
}

function Thinking({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const preview = text.trim().split('\n')[0];
  return (
    <div className={cx('thinking', open && 'open')}>
      <button type="button" className="tool-row" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Brain className="tool-icon" size={15} aria-hidden="true" />
        <span className="tool-label">思考</span>
        {!open && <span className="tool-summary thinking-preview">{preview}</span>}
        <ChevronRight className="chev" size={14} aria-hidden="true" />
      </button>
      {open && <div className="thinking-body">{text}</div>}
    </div>
  );
}

function TurnFooter({ ev, model, shownError }: { ev: StreamEvent; model?: string; shownError?: string }) {
  if (ev.is_error) {
    const detail = String(ev.result ?? ev.subtype ?? '');
    return (
      <div className="turn-footer is-error">
        <CircleAlert size={13} aria-hidden="true" />
        <span>{detail && detail !== shownError?.trim() ? `エラーで停止しました: ${detail}` : 'エラーで停止しました'}</span>
      </div>
    );
  }
  const parts = [duration(ev.duration_ms), ev.num_turns ? `${ev.num_turns} ステップ` : '', model].filter(Boolean);
  return <div className="turn-footer">{parts.join(' · ')}</div>;
}
