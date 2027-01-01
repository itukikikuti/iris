import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useLocation } from "wouter";
import { ModelSelect } from "../components/ModelSelect.tsx";
import { AgentDialog } from "../components/AgentDialog.tsx";
import { MoreMenu, type MenuItem } from "../components/Menu.tsx";
import { WorkspacePanel, WorkspaceToggle, useWorkspacePanel } from "../components/WorkspacePanel.tsx";
import {
  ArrowLeft,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  Clock,
  Folder,
  Loader2,
  MessageCircleQuestion,
  MessageSquare,
  Monitor,
  Pencil,
  Plus,
  RotateCw,
  SearchX,
  Sparkles,
  Square,
  Trash2,
} from "lucide-react";
import {
  type AppState,
  type HeadEvent,
  type SessionMeta,
  type ServerEvent,
  type TurnData,
} from "../../../shared/types.ts";
import { api, onReconnect, onServerEvent } from "../api.ts";
import {
  AttachButton,
  AttachChips,
  useAttachments,
} from "../components/Attachments.tsx";
import { alertDialog, confirmDialog } from "../components/Dialog.tsx";
import { EffortPicker } from "../components/EffortPicker.tsx";
import { useSendKey } from "../components/sendKey.ts";
import { StatusBadge, sessionState } from "./SessionsPage.tsx";
import { Transcript, type ApprovalLookup, type SessionLookup, type Streaming } from "../transcript/Transcript.tsx";
import { cx, dateTime, leadOf, plainFirstLine, shortPath, useScrolledPast } from "../util.ts";

type LiveEvent = Extract<ServerEvent, { type: "turn-start" | "session-event" }>;

/** 1回に読むターンの数（開いたときは新しい方から。上へスクロールしたら、古い方を同じ数ずつ読み足す） */
const PAGE_TURNS = 20;
/** 上端からこの距離（px）より近づいたら、古いやり取りを読み足す */
const OLDER_MARGIN = 1200;

function applyEvent(list: TurnData[], ev: LiveEvent): TurnData[] {
  if (ev.type === "turn-start") {
    if (list.some((t) => t.turn === ev.turn)) return list;
    return [...list, { turn: ev.turn, input: ev.input, events: [] }];
  }
  const idx = list.findIndex((t) => t.turn === ev.turn);
  if (idx < 0)
    return [
      ...list,
      {
        turn: ev.turn,
        input: { text: "", source: "system", at: "" },
        events: [ev.event],
      },
    ];
  const t = list[idx];
  const uuid = ev.event?.uuid;
  if (uuid && t.events.some((e) => e.uuid === uuid)) return list;
  const copy = list.slice();
  copy[idx] = { ...t, events: [...t.events, ev.event] };
  return copy;
}

/** 書いている途中の文字（stream_event）を足す */
function addDelta(cur: Streaming | null, ev: HeadEvent): Streaming | null {
  const d = (ev.event as { delta?: { type?: string; text?: string; thinking?: string } } | undefined)?.delta;
  const s = cur ?? { text: "", thinking: "" };
  if (d?.type === "text_delta") return { ...s, text: s.text + (d.text ?? "") };
  if (d?.type === "thinking_delta") return { ...s, thinking: s.thinking + (d.thinking ?? "") };
  return cur;
}

/** メイン画面。メインがまだ無ければ、最初のメッセージで作る */
export function MainPage({ state }: { state: AppState }) {
  if (state.main)
    return (
      <SessionView key={state.main.id} id={state.main.id} state={state} lead />
    );
  return (
    <div className="page session-page">
      <header className="session-bar">
        <div className="sh-title-row">
          <LeadSwitcher state={state} title="メイン" />
        </div>
      </header>
      <ConversationEmpty lead="メイン" />
      <ReplyBar sessionId={null} queued={false} />
    </div>
  );
}

/**
 * メインとエージェントの切り替え（会話の見出し）。メイン・エージェントの一覧と「エージェントを追加」を出す。
 * currentId が無ければメイン（まだ作っていないときも）
 */
function LeadSwitcher({
  state,
  currentId,
  title,
}: {
  state: AppState;
  currentId?: string;
  title: string;
}) {
  const [, navigate] = useLocation();
  const [adding, setAdding] = useState(false);
  const icon = (s?: SessionMeta) =>
    s?.status === "running" ? (
      <span className="lead-running" role="img" aria-label="実行中" title="実行中">
        <span className="pulse-dot" />
      </span>
    ) : (
      <MessageSquare size={16} aria-hidden="true" />
    );
  const isMain = !currentId || currentId === state.main?.id;
  const items: MenuItem[] = [
    { label: "メイン", icon: icon(state.main), current: isMain, onSelect: () => navigate("/") },
    ...(state.teams ?? []).map((t) => ({
      label: t.title,
      desc: t.description,
      icon: icon(t),
      current: t.id === currentId,
      onSelect: () => navigate(`/agents/${t.id}`),
    })),
    "separator",
    { label: "エージェントを追加", icon: <Plus size={16} aria-hidden="true" />, onSelect: () => setAdding(true) },
  ];
  return (
    <>
      <h1 className="sh-title">
        <MoreMenu
          label="メインとエージェント"
          items={items}
          align="start"
          buttonClassName="lead-switch"
          button={
            <>
              <span className="truncate">{title}</span>
              <ChevronDown size={16} aria-hidden="true" />
            </>
          }
        />
      </h1>
      {adding && (
        <AgentDialog
          state={state}
          onClose={() => setAdding(false)}
          onSaved={(s) => navigate(`/agents/${s.id}`)}
        />
      )}
    </>
  );
}

function ConversationEmpty({ lead }: { lead?: string }) {
  return (
    <div className="empty-state session-empty">
      <div className="empty-state-icon">
        <MessageSquare size={22} aria-hidden="true" />
      </div>
      <p className="empty-state-title">メッセージはまだありません</p>
      <p className="empty-state-desc">
        {lead
          ? `${lead}に依頼したいことを入力してください。`
          : "メッセージを送信すると、ここにやり取りが表示されます。"}
      </p>
    </div>
  );
}

/** セッションの会話。lead ならメインかエージェント（/ と /agents/:id）、そうでなければ作ったセッション（/sessions/:id） */
export function SessionView({
  id,
  state,
  lead = false,
}: {
  id: string;
  state: AppState;
  lead?: boolean;
}) {
  const meta = lead
    ? [state.main, ...(state.teams ?? [])].find((s) => s?.id === id)
    : state.sessions.find((s) => s.id === id);
  const isMain = lead && !meta?.team;
  const [, navigate] = useLocation();
  const [editing, setEditing] = useState(false);
  const stuck = useScrolledPast(16);
  // エージェントのワークスペースのパネル（メイン・作業セッションには出さない）
  const wsPanel = useWorkspacePanel();
  const [turns, setTurns] = useState<TurnData[] | null>(null);
  const [err, setErr] = useState("");
  const [thinking, setThinking] = useState<number | null>(null);
  const [streaming, setStreaming] = useState<Streaming | null>(null);
  const nearBottom = useRef(true);
  const firstPaint = useRef(true);
  // 古いやり取りの読み足し（読み込み中・失敗・もう無い）
  const [older, setOlder] = useState<"idle" | "busy" | "error" | "done">("idle");
  const [olderErr, setOlderErr] = useState("");
  const olderBusy = useRef(false);
  const olderRef = useRef(older);
  olderRef.current = older;
  // 読み足す前に見えていた項目と、その画面上の位置（読み足した後、同じ位置に戻す）
  const anchor = useRef<{ el: Element; top: number } | null>(null);
  const turnsRef = useRef<TurnData[] | null>(null);
  turnsRef.current = turns;

  // 知らせの流れが切れていた間の動きは届かないので、繋ぎ直したら記録を取り直す
  const [epoch, setEpoch] = useState(0);
  useEffect(() => onReconnect(() => setEpoch((n) => n + 1)), []);
  const loadedId = useRef<string | null>(null);

  useEffect(() => {
    // 読み込み中に届いた知らせは貯めておき、読み込み後に重ねる
    let buffer: LiveEvent[] | null = [];
    // 前の読み込み（別のセッション・取り直し前）の返事が後から来ても使わない
    let cancelled = false;
    // 取り直しのときは、読み込み終わるまで今の記録を出したままにし、最後に読んだターンから後ろだけを読み直す
    const refetchFrom =
      loadedId.current === id ? turnsRef.current?.[turnsRef.current.length - 1]?.turn : undefined;
    if (loadedId.current !== id) {
      setTurns(null);
      setOlder("idle");
      setOlderErr("");
      olderBusy.current = false;
      anchor.current = null;
      document.documentElement.style.overflowAnchor = "";
      firstPaint.current = true;
    }
    loadedId.current = id;
    setErr("");
    setStreaming(null);
    const off = onServerEvent((ev) => {
      if (
        (ev.type !== "turn-start" && ev.type !== "session-event") ||
        ev.sessionId !== id
      )
        return;
      if (
        ev.type === "session-event" &&
        ev.event?.type === "system" &&
        ev.event.subtype === "thinking_tokens"
      ) {
        setThinking((ev.event.estimated_tokens as number | undefined) ?? null);
        return;
      }
      // 書いている途中の文字は流すだけ（サブエージェントの中のものは、完成してから出す）
      if (ev.type === "session-event" && ev.event?.type === "stream_event") {
        if (!ev.event.parent_tool_use_id) setStreaming((s) => addDelta(s, ev.event));
        return;
      }
      if (ev.type === "session-event" && ev.event?.type === "assistant")
        setThinking(null);
      // かたまりが完成した（記録の返答に置き換わる）・区切りやターンが変わった
      if (ev.type === "turn-start" || (!ev.event?.parent_tool_use_id && (ev.event?.type === "assistant" || ev.event?.type === "result")))
        setStreaming(null);
      if (buffer) buffer.push(ev);
      else setTurns((prev) => (prev ? applyEvent(prev, ev) : prev));
    });
    api
      .transcript(id, refetchFrom ? { from: refetchFrom } : { limit: PAGE_TURNS })
      .then((d) => {
        if (cancelled) return;
        const pending = buffer ?? [];
        buffer = null;
        setTurns((prev) => {
          // 読み直したターンより前（読み足した古い分を含む）はそのまま残す
          let list = refetchFrom && prev ? [...prev.filter((t) => t.turn < refetchFrom), ...d.turns] : d.turns;
          for (const ev of pending) list = applyEvent(list, ev);
          return list;
        });
      })
      .catch((e) => {
        if (cancelled) return;
        buffer = null;
        setErr((e as Error).message);
      });
    return () => {
      cancelled = true;
      off();
    };
  }, [id, epoch]);

  // 古いやり取りを読み足す（いちばん古いターンより前を、新しい方から PAGE_TURNS 件）。
  // 失敗した後や、もう無いときは、ボタンから（retry）だけ読み直す
  const loadOlder = (retry = false) => {
    const cur = turnsRef.current;
    if (!cur?.length || cur[0].turn <= 1 || olderBusy.current) return;
    if (!retry && (olderRef.current === "error" || olderRef.current === "done")) return;
    const forId = id;
    const before = cur[0].turn;
    olderBusy.current = true;
    setOlder("busy");
    setOlderErr("");
    api
      .transcript(forId, { before, limit: PAGE_TURNS })
      .then((d) => {
        if (loadedId.current !== forId) return;
        // 今いちばん上にある項目の位置を覚えておき、読み足した後に同じ位置へ戻す。
        // ブラウザのスクロールの位置合わせと二重にならないよう、戻すまでは止めておく
        const first = document.querySelector(".session-page .transcript > *");
        if (first && d.turns.some((t) => t.turn < before)) {
          anchor.current = { el: first, top: first.getBoundingClientRect().top };
          document.documentElement.style.overflowAnchor = "none";
        }
        setTurns((prev) => {
          if (!prev) return prev;
          const head = prev[0]?.turn ?? Infinity;
          const add = d.turns.filter((t) => t.turn < head);
          return add.length ? [...add, ...prev] : prev;
        });
        olderBusy.current = false;
        // 前が1件も読めなかったときは、それ以上は読まない（同じ読み込みを繰り返さないため）
        setOlder(d.turns.some((t) => t.turn < before) ? "idle" : "done");
      })
      .catch((e) => {
        if (loadedId.current !== forId) return;
        olderBusy.current = false;
        setOlder("error");
        setOlderErr((e as Error).message);
      });
  };
  const loadOlderRef = useRef(loadOlder);
  loadOlderRef.current = loadOlder;
  const hasOlder = !!turns?.length && turns[0].turn > 1 && older !== "done";

  useEffect(() => {
    const onScroll = () => {
      nearBottom.current =
        window.innerHeight + window.scrollY >=
        document.documentElement.scrollHeight - 160;
      if (window.scrollY < OLDER_MARGIN && !firstPaint.current) loadOlderRef.current();
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  // 下の方を見ているときは、新しい動きに合わせて追いかける。古いやり取りを読み足したときは、見ていた位置に戻す
  useLayoutEffect(() => {
    if (!turns) return;
    const a = anchor.current;
    if (a) {
      anchor.current = null;
      const connected = a.el.isConnected;
      if (connected) window.scrollBy(0, a.el.getBoundingClientRect().top - a.top);
      requestAnimationFrame(() => {
        document.documentElement.style.overflowAnchor = "";
      });
      if (connected) return;
    }
    if (firstPaint.current || nearBottom.current) {
      window.scrollTo(0, document.documentElement.scrollHeight);
      firstPaint.current = false;
    }
  }, [turns, thinking, streaming]);

  // 開いた直後や読み足した後も上端の近くにいる（画面が埋まらない）なら、続けて読み足す
  useEffect(() => {
    if (turns && older === "idle" && !firstPaint.current && window.scrollY < OLDER_MARGIN) loadOlderRef.current();
  }, [turns, older]);

  if (!meta) {
    return (
      <div className="page session-page">
        <a className="btn btn-ghost btn-sm session-back-link" href={lead ? "/" : "/sessions"}>
          <ArrowLeft size={16} aria-hidden="true" />
          {lead ? "メイン" : "セッション一覧"}
        </a>
        <div className="empty-state">
          <div className="empty-state-icon">
            <SearchX size={22} aria-hidden="true" />
          </div>
          <p className="empty-state-title">{lead ? "エージェントが見つかりません" : "セッションが見つかりません"}</p>
          <p className="empty-state-desc">
            {err || "削除されたか、URL が間違っている可能性があります。"}
          </p>
        </div>
      </div>
    );
  }

  const running = meta.status === "running";
  const modelInfo = state.models.find((m) => m.id === meta.modelId);
  const model = modelInfo?.label ?? meta.modelId;
  // エフォートを選べるのは、そう決めているプロバイダーのモデル（Claude・Codex）
  const isClaude = modelInfo?.effort ?? false;
  // 作ったメインかエージェント（画面や外から作ったもの・消したエージェントの分は無し）
  const creator = lead ? undefined : leadOf(state, meta.parentId);
  const latest = state.results.find((r) => r.sessionId === meta.id);
  const waiting =
    latest && latest.kind === "question" && !latest.seen && !running
      ? latest
      : undefined;
  // 作業するデバイス（セッションは iris の中で動き、そこへ SSH で接続する）。作業ディレクトリもデバイスの上のもの
  const device = meta.deviceId
    ? (state.devices.find((d) => d.id === meta.deviceId)?.label ?? meta.deviceId)
    : undefined;
  const cwd = meta.deviceId ? meta.deviceCwd : meta.cwd;
  const lookup: SessionLookup = (sid) => {
    const l = leadOf(state, sid);
    return l
      ? { title: l.name, main: true, href: l.href }
      : state.sessions.find((s) => s.id === sid);
  };
  const approvals: ApprovalLookup = (aid) => {
    const approval = state.approvals.find((a) => a.id === aid);
    if (!approval) return undefined;
    const d = approval.deviceId;
    return {
      approval,
      device: d ? (state.devices.find((x) => x.id === d)?.label ?? d) : "デバイスなし",
      model: state.models.find((m) => m.id === approval.modelId)?.label ?? approval.modelId ?? "",
    };
  };
  const lastTurn = turns?.[turns.length - 1];
  const runningSince = lastTurn?.input.at || meta.updatedAt;

  const stop = async () => {
    const ok = await confirmDialog({
      title: "このセッションを停止しますか？",
      body: meta.queue.length
        ? `実行中の処理を中断します。待機中のメッセージ ${meta.queue.length} 件も破棄されます。`
        : "実行中の処理を中断します。",
      confirmLabel: "停止",
      danger: true,
    });
    if (!ok) return;
    await api
      .stop(meta.id)
      .catch((e) => alertDialog({ title: "停止できませんでした", body: (e as Error).message }));
  };

  const remove = async () => {
    const ok = await confirmDialog({
      title: `エージェント「${meta.title}」を削除しますか？`,
      body: "会話の記録とワークスペースは残ります。作成したセッションの結果は、タスクにだけ表示されます。",
      confirmLabel: "削除",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteTeam(meta.id);
      navigate("/");
    } catch (e) {
      await alertDialog({ title: "削除できませんでした", body: (e as Error).message });
    }
  };

  return (
    <div className="page session-page">
      <header className={cx("session-bar", stuck && "is-stuck")}>
        {!lead && (
          <a
            className="btn btn-ghost btn-icon session-back"
            href="/sessions"
            aria-label="セッション一覧"
            title="セッション一覧"
          >
            <ArrowLeft size={18} />
          </a>
        )}
        <div className="sh-title-row">
          {lead ? (
            <LeadSwitcher state={state} currentId={meta.id} title={isMain ? "メイン" : meta.title} />
          ) : (
            <h1 className="sh-title" title={meta.title}>
              <span className="truncate">{meta.title}</span>
            </h1>
          )}
          <StatusBadge state={sessionState(meta, !!waiting)} />
        </div>
        {meta.team && <WorkspaceToggle panel={wsPanel} />}
        {meta.team && (
          <MoreMenu
            label={`${meta.title} の操作`}
            buttonClassName="btn btn-ghost btn-icon sh-more"
            items={[
              { label: "役割を編集", icon: <Pencil size={16} aria-hidden="true" />, onSelect: () => setEditing(true) },
              "separator",
              { label: "削除", icon: <Trash2 size={16} aria-hidden="true" />, danger: true, onSelect: () => void remove() },
            ]}
          />
        )}
      </header>
      <div className="session-info">
        {!isMain && [...meta.title].length > 12 && (
          <p className="sh-desc sh-fulltitle">{meta.title}</p>
        )}
        {meta.team && meta.description && (
          <p className="sh-desc">{meta.description}</p>
        )}
        <div className="sh-meta">
          <span className="sh-meta-item" title="モデル">
            <Sparkles size={13} aria-hidden="true" />
            <span className="truncate">{model}</span>
          </span>
          {device && (
            <span className="sh-meta-item" title="作業するデバイス">
              <Monitor size={13} aria-hidden="true" />
              <span className="truncate">{device}</span>
            </span>
          )}
          <span
            className="sh-meta-item"
            title={`作業ディレクトリ: ${cwd || "ホーム"}`}
          >
            <Folder size={13} aria-hidden="true" />
            <span className="truncate mono">
              {cwd ? shortPath(cwd, 2) : "ホーム"}
            </span>
          </span>
          {!lead && (
            <span className="sh-meta-item" title="作成日時">
              <Clock size={13} aria-hidden="true" />
              <span className="truncate">{dateTime(meta.createdAt)}</span>
            </span>
          )}
          {creator && (
            <a className="sh-meta-item sh-meta-link" href={creator.href}>
              <MessageSquare size={13} aria-hidden="true" />
              <span className="truncate">{creator.name}が作成</span>
            </a>
          )}
        </div>
      </div>
      {editing && meta.team && (
        <AgentDialog state={state} agent={meta} onClose={() => setEditing(false)} />
      )}

      {waiting && (
        <a className="waiting-banner" href="/tasks">
          <MessageCircleQuestion size={16} aria-hidden="true" />
          <span className="waiting-main">
            <span className="waiting-title">返信待ちの質問があります</span>
            <span className="waiting-body">
              {plainFirstLine(waiting.body)}
            </span>
          </span>
          <span className="waiting-action">
            タスクで返信
            <ChevronRight size={14} aria-hidden="true" />
          </span>
        </a>
      )}

      {err && (
        <div className="callout callout-err" role="alert">
          <CircleAlert size={16} aria-hidden="true" />
          <div className="callout-body">
            やり取りを読み込めませんでした: {err}
          </div>
        </div>
      )}
      {!turns && !err && (
        <div className="loading">
          <Loader2 className="spin" size={16} />
          読み込み中…
        </div>
      )}
      {turns && turns.length === 0 && meta.queue.length === 0 && !running && (
        <ConversationEmpty lead={lead ? (isMain ? "メイン" : meta.title) : undefined} />
      )}
      {turns && (hasOlder || older === "error") && (
        <div className="transcript-older">
          {older === "busy" ? (
            <div className="loading-inline" role="status">
              <Loader2 className="spin" size={16} aria-hidden="true" />
              読み込み中…
            </div>
          ) : older === "error" ? (
            <div className="callout callout-err" role="alert">
              <CircleAlert size={16} aria-hidden="true" />
              <div className="callout-body">
                以前のやり取りを読み込めませんでした: {olderErr}
              </div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => loadOlder(true)}>
                <RotateCw size={14} aria-hidden="true" />
                再試行
              </button>
            </div>
          ) : (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => loadOlder(true)}>
              <ChevronUp size={16} aria-hidden="true" />
              以前のやり取りを表示
            </button>
          )}
        </div>
      )}
      {turns && (
        <Transcript turns={turns} running={running} lookup={lookup} approvals={approvals} sessionId={meta.id} streaming={running ? streaming ?? undefined : undefined} />
      )}

      {meta.queue.length > 0 && (
        <div className="queued" aria-label="待機中のメッセージ">
          <div className="queued-head">
            <Clock size={13} aria-hidden="true" />
            待機中のメッセージ {meta.queue.length} 件
            <span className="queued-hint">
              {running ? "現在の処理が終わったら送信されます" : ""}
            </span>
          </div>
          {meta.queue.map((q, k) => (
            <div key={k} className="bubble-wrap queued-item">
              <div className="bubble">
                <div className="input-text">{q.text}</div>
              </div>
            </div>
          ))}
        </div>
      )}

      {meta.status === "error" && meta.lastError && (
        <div className="callout callout-err session-error" role="alert">
          <CircleAlert size={16} aria-hidden="true" />
          <div className="callout-body">
            <div className="session-error-title">エラーで停止しました</div>
            <div className="session-error-detail">{meta.lastError}</div>
            <div className="session-error-hint">
              メッセージを送信すると再開します。
            </div>
          </div>
        </div>
      )}

      <ReplyBar
        sessionId={isMain ? null : meta.id}
        placeholder={meta.team ? `${meta.title}へのメッセージ` : undefined}
        queued={running && !modelInfo?.interject}
        status={
          running ? (
            <RunStatus
              since={runningSince}
              thinking={thinking}
              onStop={stop}
            />
          ) : undefined
        }
        tools={
          <ReplyTools
            state={state}
            meta={meta}
            lead={lead}
            showEffort={isClaude}
          />
        }
      />
      {meta.team && (
        <WorkspacePanel
          panel={wsPanel}
          sessionId={meta.id}
          name={meta.title}
          cwd={meta.cwd}
          running={running}
        />
      )}
    </div>
  );
}

/** 経過時間（1 秒ごとに更新） */
function useElapsed(since?: string): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);
  const start = since ? Date.parse(since) : NaN;
  if (Number.isNaN(start)) return "";
  const s = Math.max(0, Math.floor((now - start) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

/** 実行中の表示（入力欄の上） */
function RunStatus({
  since,
  thinking,
  onStop,
}: {
  since?: string;
  thinking: number | null;
  onStop: () => void;
}) {
  const elapsed = useElapsed(since);
  return (
    <div className="run-status" role="status">
      <Loader2 className="spin" size={15} aria-hidden="true" />
      <span className="run-label">
        {thinking
          ? `考え中…（${thinking.toLocaleString()} トークン）`
          : "実行中…"}
      </span>
      {elapsed && <span className="run-elapsed num">{elapsed}</span>}
      <span className="spacer" />
      <button
        type="button"
        className="btn btn-secondary btn-sm run-stop"
        onClick={onStop}
      >
        <Square size={11} fill="currentColor" aria-hidden="true" />
        停止
      </button>
    </div>
  );
}

/** 入力欄のツールバーに置く、モデル（メイン・エージェントと Claude のセッションは切り替え可）とエフォートの選択 */
function ReplyTools({
  state,
  meta,
  lead,
  showEffort,
}: {
  state: AppState;
  meta: SessionMeta;
  lead: boolean;
  showEffort: boolean;
}) {
  const canPick = lead || meta.head === "claude";
  const current = state.models.find((m) => m.id === meta.modelId);
  const claudeModels = state.models.filter((m) => m.head === "claude");
  if (!canPick && !showEffort) return null;
  return (
    <>
      {canPick && (
        <ModelSelect
          className="tool-select"
          kinds={[...new Set(claudeModels.map((m) => m.kind))]}
          configured={claudeModels}
          current={current}
          onPick={(m) =>
            void (lead && !meta.team
              ? api.setMainClaudeModel(m)
              : api.setSessionClaudeModel(meta.id, m)
            ).catch((e) => alertDialog({ title: "モデルを変更できませんでした", body: (e as Error).message }))
          }
          aria-label="モデル"
          title="モデル（次のメッセージから適用）"
        />
      )}
      {showEffort && (
        <EffortPicker
          value={meta.effort}
          onChange={(v) =>
            void api
              .setEffort(meta.id, v)
              .catch((e) => alertDialog({ title: "エフォートを変更できませんでした", body: (e as Error).message }))
          }
        />
      )}
    </>
  );
}

/** セッションへの返信（sessionId が null ならメインへ）。実行中なら処理の途中に届く（届けられないモデルなら、現在の処理が終わったら届く） */
function ReplyBar({
  sessionId,
  queued,
  tools,
  status,
  placeholder,
}: {
  sessionId: string | null;
  /** 送ると待機中になるか（実行中で、処理の途中に届けられないとき） */
  queued: boolean;
  tools?: ReactNode;
  status?: ReactNode;
  /** 止まっているときの入力欄の案内（無ければ「メッセージを入力」、メインは「メインへのメッセージ」） */
  placeholder?: string;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const up = useAttachments();
  const ref = useRef<HTMLTextAreaElement>(null);
  const ready = Boolean(text.trim() || up.files.length);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight + 2, 240)}px`;
  }, [text]);

  const send = async () => {
    if (!ready || busy || up.busy) return;
    setBusy(true);
    setErr("");
    try {
      const files = up.files.map((f) => f.path);
      await (sessionId
        ? api.sendMessage(sessionId, text, files)
        : api.sendMain(text, files));
      setText("");
      up.clear();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const sendKey = useSendKey(() => void send());

  return (
    <div className="composer-dock">
      {status}
      <div
        className={cx("composer", busy && "is-busy")}
        onPointerDown={(e) => {
          // 枠の余白を押しても入力できるようにする
          if (e.target === e.currentTarget) {
            e.preventDefault();
            ref.current?.focus();
          }
        }}
      >
        <AttachChips up={up} />
        <textarea
          ref={ref}
          className="composer-input"
          value={text}
          rows={1}
          aria-label="メッセージ"
          placeholder={
            queued
              ? "メッセージを入力（処理の完了後に送信）"
              : placeholder ??
                (sessionId ? "メッセージを入力" : "メインへのメッセージ")
          }
          onChange={(e) => setText(e.target.value)}
          {...sendKey}
        />
        <div className="composer-bar">
          <AttachButton up={up} />
          {tools}
          <span className="spacer" />
          <span className="composer-hint" aria-hidden="true">
            Enter で送信・Shift + Enter で改行
          </span>
          <button
            type="button"
            className="send-btn"
            disabled={!ready || busy || up.busy}
            onClick={send}
            aria-label="送信"
            title="送信（Enter）"
          >
            {busy ? (
              <Loader2 className="spin" size={16} />
            ) : (
              <ArrowUp size={17} strokeWidth={2.25} />
            )}
          </button>
        </div>
      </div>
      {err && (
        <div className="form-error" role="alert">
          <CircleAlert size={14} aria-hidden="true" />
          送信できませんでした: {err}
        </div>
      )}
    </div>
  );
}
