import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { ModelSelect } from "../components/ModelSelect.tsx";
import {
  ArrowUp,
  ChevronLeft,
  CircleAlert,
  Hand,
  Loader2,
  MessageCircleQuestion,
  Square,
} from "lucide-react";
import {
  IRIS_DEVICE_ID,
  type AppState,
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
import { EffortPicker } from "../components/EffortPicker.tsx";
import { Transcript } from "../transcript/Transcript.tsx";
import { dateTime, shortPath } from "../util.ts";

type LiveEvent = Extract<ServerEvent, { type: "turn-start" | "session-event" }>;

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

/** メイン画面。メインがまだ無ければ、最初のメッセージで作る */
export function MainPage({ state }: { state: AppState }) {
  if (state.main)
    return (
      <SessionView key={state.main.id} id={state.main.id} state={state} main />
    );
  return (
    <div className="page session-page">
      <div className="session-header">
        <div className="sh-main">
          <h1>メイン</h1>
          <div className="sh-sub">まだ話していない</div>
        </div>
      </div>
      <div className="empty">
        ここがメインセッションとのやり取り。最初のメッセージを送ると始まる。
      </div>
      <ReplyBar sessionId={null} running={false} />
    </div>
  );
}

export function SessionView({
  id,
  state,
  main = false,
}: {
  id: string;
  state: AppState;
  main?: boolean;
}) {
  const meta = main ? state.main : state.sessions.find((s) => s.id === id);
  const [turns, setTurns] = useState<TurnData[] | null>(null);
  const [err, setErr] = useState("");
  const [thinking, setThinking] = useState<number | null>(null);
  const nearBottom = useRef(true);
  const firstPaint = useRef(true);

  // 知らせの流れが切れていた間の動きは届かないので、繋ぎ直したら記録を取り直す
  const [epoch, setEpoch] = useState(0);
  useEffect(() => onReconnect(() => setEpoch((n) => n + 1)), []);
  const loadedId = useRef<string | null>(null);

  useEffect(() => {
    // 読み込み中に届いた知らせは貯めておき、読み込み後に重ねる
    let buffer: LiveEvent[] | null = [];
    // 前の読み込み（別のセッション・取り直し前）の返事が後から来ても使わない
    let cancelled = false;
    // 取り直しのときは、読み込み終わるまで今の記録を出したままにする
    if (loadedId.current !== id) {
      setTurns(null);
      firstPaint.current = true;
    }
    loadedId.current = id;
    setErr("");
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
        setThinking(ev.event.estimated_tokens ?? null);
        return;
      }
      if (ev.type === "session-event" && ev.event?.type === "assistant")
        setThinking(null);
      if (buffer) buffer.push(ev);
      else setTurns((prev) => (prev ? applyEvent(prev, ev) : prev));
    });
    api
      .transcript(id)
      .then((d) => {
        if (cancelled) return;
        let list = d.turns;
        for (const ev of buffer ?? []) list = applyEvent(list, ev);
        buffer = null;
        setTurns(list);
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

  useEffect(() => {
    const onScroll = () => {
      nearBottom.current =
        window.innerHeight + window.scrollY >=
        document.documentElement.scrollHeight - 160;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  // 下の方を見ているときは、新しい動きに合わせて追いかける
  useLayoutEffect(() => {
    if (!turns) return;
    if (firstPaint.current || nearBottom.current) {
      window.scrollTo(0, document.documentElement.scrollHeight);
      firstPaint.current = false;
    }
  }, [turns, thinking]);

  if (!meta) {
    return (
      <div className="page">
        <a className="back-link" href="#/sessions">
          <ChevronLeft size={16} /> 一覧へ
        </a>
        <div className="empty">{err || "このセッションは見つからない。"}</div>
      </div>
    );
  }

  const running = meta.status === "running";
  const modelInfo = state.models.find((m) => m.id === meta.modelId);
  const model = modelInfo?.label ?? meta.modelId;
  // 考える量を選べるのは、そう決めているプラグインのモデル（Claude・Codex）
  const isClaude = modelInfo?.effort ?? false;
  const fromMain =
    !main && meta.parentId !== undefined && meta.parentId === state.main?.id;
  const latest = state.results.find((r) => r.sessionId === meta.id);
  const waiting =
    latest && latest.kind === "question" && !latest.seen && !running
      ? latest
      : undefined;

  const stop = async () => {
    if (!confirm("このセッションを止める？")) return;
    await api.stop(meta.id).catch((e) => alert(`止められなかった: ${(e as Error).message}`));
  };

  return (
    <div className="page session-page">
      <div className="session-header">
        <a className="back" href="#/sessions" aria-label="一覧へ">
          <ChevronLeft size={20} />
        </a>
        <div className="sh-main">
          <h1>{meta.title}</h1>
          <div className="sh-sub">
            <span className={`status-dot ${meta.status}`} />
            {running
              ? "動いている"
              : meta.status === "error"
                ? "エラー"
                : "待機中"}
            <span className="dot">·</span>
            {model}
            <span className="dot">·</span>
            <span title="動いている機器">
              {state.devices.find(
                (d) => d.id === (meta.deviceId ?? IRIS_DEVICE_ID),
              )?.label ?? meta.deviceId}
            </span>
            <span className="dot">·</span>
            <span title={meta.cwd}>
              {meta.cwd ? shortPath(meta.cwd, 2) : "ホーム"}
            </span>
            <span className="dot">·</span>
            {dateTime(meta.createdAt)}
          </div>
        </div>
        <div className="sh-actions">
          {running && (
            <button type="button" className="stop-btn" onClick={stop}>
              <Square size={12} /> 止める
            </button>
          )}
        </div>
      </div>

      {fromMain && (
        <a className="parent-link" href="#/">
          <Hand size={13} /> メインが作ったセッション
        </a>
      )}

      {waiting && (
        <a className="waiting-banner" href="#/tasks">
          <MessageCircleQuestion size={15} /> 返事を待っている：
          {waiting.body.split("\n")[0]}
        </a>
      )}

      {err && <div className="error-box">{err}</div>}
      {!turns && !err && <div className="loading-inline">読み込み中…</div>}
      {turns && <Transcript turns={turns} running={running} />}

      {running && (
        <div className="working">
          <Loader2 className="spin" size={15} />
          <span>
            {thinking ? `考えている…（${thinking}トークン）` : "作業中…"}
          </span>
        </div>
      )}
      {meta.status === "error" && meta.lastError && (
        <div className="error-box">
          <CircleAlert size={15} /> <span>{meta.lastError}</span>
        </div>
      )}
      {meta.queue.length > 0 && (
        <div className="note">
          このあと届くメッセージが{meta.queue.length}件ある
        </div>
      )}

      <ReplyBar
        sessionId={main ? null : meta.id}
        running={running}
        tools={
          <ReplyTools
            state={state}
            meta={meta}
            main={main}
            showEffort={isClaude}
          />
        }
      />
    </div>
  );
}

/** 入力欄の近くに置く、モデル（メインだけ切り替え可）と考える量の選択 */
function ReplyTools({
  state,
  meta,
  main,
  showEffort,
}: {
  state: AppState;
  meta: SessionMeta;
  main: boolean;
  showEffort: boolean;
}) {
  const canPick = main || meta.head === "claude";
  const current = state.models.find((m) => m.id === meta.modelId);
  const claudeModels = state.models.filter((m) => m.head === "claude");
  if (!canPick && !showEffort) return null;
  return (
    <div className="reply-tools">
      {canPick && (
        <ModelSelect
          className="tool-select"
          kinds={[...new Set(claudeModels.map((m) => m.kind))]}
          configured={claudeModels}
          current={current}
          onPick={(m) =>
            void (main
              ? api.setMainClaudeModel(m)
              : api.setSessionClaudeModel(meta.id, m)
            ).catch((e) => alert(`モデルを切り替えられなかった: ${(e as Error).message}`))
          }
          aria-label="Claude のモデル（次のターンから）"
          title="Claude のモデル（次のターンから。Claude の中だけ切り替えられる）"
        />
      )}
      {showEffort && (
        <EffortPicker
          value={meta.effort}
          onChange={(v) =>
            void api
              .setEffort(meta.id, v)
              .catch((e) => alert(`考える量を切り替えられなかった: ${(e as Error).message}`))
          }
        />
      )}
    </div>
  );
}

/** セッションへの返信（sessionId が null ならメインへ）。作業中なら、区切りがついたときに届く */
function ReplyBar({
  sessionId,
  running,
  tools,
}: {
  sessionId: string | null;
  running: boolean;
  tools?: ReactNode;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const up = useAttachments();
  const ref = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight + 2, 240)}px`;
  }, [text]);

  const send = async () => {
    if ((!text.trim() && !up.files.length) || busy || up.busy) return;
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

  return (
    <div className="reply-bar">
      <AttachChips up={up} />
      <div className="reply-box">
        <textarea
          ref={ref}
          value={text}
          rows={1}
          placeholder={
            running
              ? "返信（作業の区切りで届く）"
              : sessionId
                ? "このセッションに返信"
                : "メインに話す"
          }
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <AttachButton up={up} />
        <button
          type="button"
          className="send-btn"
          disabled={(!text.trim() && !up.files.length) || busy || up.busy}
          onClick={send}
          title="送る（Ctrl+Enter）"
        >
          {busy ? (
            <Loader2 className="spin" size={16} />
          ) : (
            <ArrowUp size={16} />
          )}
        </button>
      </div>
      {tools}
      {err && <div className="form-error">{err}</div>}
    </div>
  );
}
