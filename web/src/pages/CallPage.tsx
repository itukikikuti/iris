import { Component, useEffect, useRef, useState, type ReactNode } from 'react';
import { clog, onClientLog } from '../clientLog.ts';
import { Mic, PhoneOff, Phone } from 'lucide-react';
import { callApi } from '../api.ts';
import { cx } from '../util.ts';

type Phase = 'idle' | 'ready' | 'listening' | 'recognizing' | 'thinking' | 'speaking';
const LABEL: Record<Phase, string> = {
  idle: '',
  ready: '話しかけてください',
  listening: '聞き取り中…',
  recognizing: '文字起こし中…',
  thinking: '考え中…',
  speaking: '読み上げ中…（タップで停止）',
};

interface Line {
  who: 'me' | 'iris';
  text: string;
}

/** 通話中に動かし続ける部品の束。終了でまとめて片づける */
interface Rig {
  /** Chrome の音声認識を使うときは無い（マイクを開いたままだと、認識が無音になる） */
  mic: MediaStream | null;
  rec: AudioContext;
  node: ScriptProcessorNode;
  play: AudioContext;
  dest: MediaStreamAudioDestinationNode;
  pcA: RTCPeerConnection;
  pcB: RTCPeerConnection;
  audio: HTMLAudioElement;
  chunks: Float32Array[];
  recording: boolean;
  source?: AudioBufferSourceNode;
  abort: AbortController;
  /** 話し声を待っている間だけ true（考え中・読み上げ中は拾わない） */
  auto: boolean;
  floor: number;
  lastVoice: number;
  preroll: Float32Array[];
  finish?: () => void;
  sr?: any;
}

const mmss = (s: number) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

/** 相手の声を WebRTC の通話として流す。マイクも同じ通話に載せ、端末に「通話中」と思わせる（受話口に回りやすい） */
async function openLoopback(mic: MediaStream | null, play: AudioContext, audio: HTMLAudioElement) {
  const dest = play.createMediaStreamDestination();
  const pcA = new RTCPeerConnection();
  const pcB = new RTCPeerConnection();
  pcA.onicecandidate = (e) => e.candidate && void pcB.addIceCandidate(e.candidate);
  pcB.onicecandidate = (e) => e.candidate && void pcA.addIceCandidate(e.candidate);
  mic?.getAudioTracks().forEach((t) => pcA.addTrack(t, mic));
  dest.stream.getAudioTracks().forEach((t) => pcA.addTrack(t, dest.stream));
  pcB.ontrack = (e) => {
    audio.srcObject = e.streams[0] ?? null;
    void audio.play().catch(() => {});
  };
  const offer = await pcA.createOffer();
  await pcA.setLocalDescription(offer);
  await pcB.setRemoteDescription(offer);
  const answer = await pcB.createAnswer();
  await pcB.setLocalDescription(answer);
  await pcA.setRemoteDescription(answer);
  return { pcA, pcB, dest };
}

class Boundary extends Component<{ children: ReactNode }, { err?: Error }> {
  state: { err?: Error } = {};
  static getDerivedStateFromError(err: Error) {
    return { err };
  }
  componentDidCatch(err: Error) {
    clog(`render error: ${err.stack ?? err.message}`);
  }
  render() {
    return this.state.err ? <pre className="call-error">画面でエラーが発生しました: {this.state.err.stack ?? this.state.err.message}</pre> : this.props.children;
  }
}

export function CallPage(props: { sessionId?: string }) {
  return (
    <Boundary>
      <CallInner {...props} />
    </Boundary>
  );
}

function CallInner({ sessionId }: { sessionId?: string }) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [lines, setLines] = useState<Line[]>([]);
  const [error, setError] = useState('');
  const [secs, setSecs] = useState(0);
  const [level, setLevel] = useState(0);
  const [engine, setEngine] = useState<'chrome' | 'whisper'>('chrome');
  const engineRef = useRef(engine);
  engineRef.current = engine;
  /** Chrome の認識が使えなかった。マイクを開いていないので、Whisper で発信し直してもらう */
  const switchToWhisper = () => {
    setError('ブラウザの音声認識を利用できませんでした。音声認識を Whisper に切り替えて、もう一度通話を開始してください。');
    end();
  };
  const [interim, setInterim] = useState('');
  const [logs, setLogs] = useState<string[]>([]);
  useEffect(() => {
    clog('通話画面を開いた');
    return onClientLog((l) => setLogs((x) => [...x.slice(-7), l]));
  }, []);
  const rig = useRef<Rig | null>(null);
  // 通話専用のセッション（最初の発言で作られる）
  const callSession = useRef<string | undefined>(sessionId);
  const audioEl = useRef<HTMLAudioElement>(null);
  const logEnd = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (phase === 'idle') return;
    const t = setInterval(() => setSecs((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [phase === 'idle']);

  useEffect(() => {
    logEnd.current?.scrollIntoView({ behavior: 'smooth' });
  }, [lines, phase]);
  useEffect(() => () => hangUp(), []);

  const hangUp = () => {
    const r = rig.current;
    rig.current = null;
    if (!r) return;
    r.abort.abort();
    r.sr?.abort();
    r.sr = undefined;
    try {
      r.source?.stop();
    } catch {
      /* 止まっている */
    }
    r.node.disconnect();
    r.mic?.getTracks().forEach((t) => t.stop());
    r.pcA.close();
    r.pcB.close();
    void r.rec.close();
    void r.play.close();
    r.audio.srcObject = null;
  };

  const end = () => {
    hangUp();
    setPhase('idle');
    setSecs(0);
  };

  const dial = async () => {
    setError('');
    void callApi.warm();
    clog('発信');
    // 準備の途中で失敗したときに片づけるもの（rig に入れる前は hangUp では片づかない）
    const opened: { mic?: MediaStream | null; contexts: AudioContext[]; pcs: RTCPeerConnection[] } = { contexts: [], pcs: [] };
    try {
      const mic = engineRef.current === 'chrome' ? null : await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      clog(`マイク取得OK: ${mic?.getAudioTracks().map((t) => t.label + '/' + t.readyState).join(',')}`);
      opened.mic = mic;
      const rec = new AudioContext({ sampleRate: 16000 });
      const play = new AudioContext();
      opened.contexts.push(rec, play);
      const audio = audioEl.current!;
      const { pcA, pcB, dest } = await openLoopback(mic, play, audio);
      opened.pcs.push(pcA, pcB);
      clog('ループバック接続OK');
      const node = rec.createScriptProcessor(4096, 1, 1);
      const r: Rig = { mic, rec, node, play, dest, pcA, pcB, audio, chunks: [], recording: false, abort: new AbortController(), auto: false, floor: 0.005, lastVoice: 0, preroll: [] };
      node.onaudioprocess = (e) => {
        const chunk = new Float32Array(e.inputBuffer.getChannelData(0));
        let sum = 0;
        for (const v of chunk) sum += v * v;
        const rms = Math.sqrt(sum / chunk.length);
        setLevel(rms);
        if (!r.auto) return;
        const now = Date.now();
        if (!r.recording) {
          if (rms < r.floor * 2) r.floor = r.floor * 0.95 + rms * 0.05;
          r.preroll.push(chunk);
          if (r.preroll.length > 3) r.preroll.shift();
          if (rms > Math.max(0.02, r.floor * 4)) {
            r.recording = true;
            r.chunks = [...r.preroll];
            r.lastVoice = now;
            setPhase('listening');
            clog(`声を検知 rms=${rms.toFixed(3)} floor=${r.floor.toFixed(4)}`);
          }
          return;
        }
        r.chunks.push(chunk);
        if (rms > Math.max(0.015, r.floor * 3)) r.lastVoice = now;
        else if (now - r.lastVoice > 900) {
          r.auto = false;
          r.finish?.();
        }
      };
      const src = mic ? rec.createMediaStreamSource(mic) : null;
      const mute = rec.createGain();
      mute.gain.value = 0;
      src?.connect(node);
      node.connect(mute).connect(rec.destination);
      await Promise.all([rec.resume(), play.resume()]);
      r.finish = () => void finish(r);
      rig.current = r;
      setLines([]);
      setSecs(0);
      clog(`準備完了 rec=${rec.state} play=${play.state}`);
      listen(r);
    } catch (e) {
      clog(`発信失敗: ${e instanceof Error ? e.stack : e}`);
      if (!rig.current) {
        opened.mic?.getTracks().forEach((t) => t.stop());
        opened.contexts.forEach((c) => void c.close().catch(() => {}));
        opened.pcs.forEach((pc) => pc.close());
      }
      hangUp();
      setError(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
    }
  };

  const speak = async (r: Rig, text: string) => {
    setPhase('speaking');
    const buf = await r.play.decodeAudioData(await callApi.tts(text, r.abort.signal));
    await r.play.resume();
    await new Promise<void>((done) => {
      const s = r.play.createBufferSource();
      s.buffer = buf;
      s.connect(r.dest);
      s.onended = () => done();
      r.source = s;
      s.start();
    });
  };

  /** 話し声待ちに戻る */
  const listen = (r: Rig) => {
    if (rig.current !== r) return;
    r.chunks = [];
    r.preroll = [];
    r.recording = false;
    setInterim('');
    setPhase('ready');
    if (engineRef.current === 'chrome' && startSR(r)) {
      r.auto = false;
      return;
    }
    r.auto = true;
  };

  /** Chrome の音声認識。ほぼ即時に文字になる。使えなければ false（Whisper に切り替える） */
  const startSR = (r: Rig, empties = 0): boolean => {
    const SR = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
    if (!SR) {
      clog('SpeechRecognition なし → Whisper');
      switchToWhisper();
      return false;
    }
    const sr = new SR();
    sr.lang = 'ja-JP';
    sr.interimResults = true;
    sr.continuous = false;
    let final = '';
    let failed = false;
    sr.onstart = () => clog('SR 開始');
    sr.onresult = (e: any) => {
      let text = '';
      for (const x of e.results) text += x[0].transcript;
      if (e.results[e.results.length - 1].isFinal) final = text;
      setInterim(text);
      setPhase('listening');
    };
    sr.onerror = (e: any) => {
      clog(`SR エラー: ${e.error}`);
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed' || e.error === 'audio-capture' || e.error === 'language-not-supported') {
        failed = true;
        switchToWhisper();
      }
    };
    sr.onend = () => {
      if (rig.current !== r || r.sr !== sr) return;
      r.sr = undefined;
      clog(`SR 終了 final="${final}"`);
      if (failed) return listen(r);
      if (final.trim()) return void handleText(r, final.trim());
      if (empties >= 6) {
        clog('SR が何も返さない → Whisper');
        switchToWhisper();
        return listen(r);
      }
      setTimeout(() => rig.current === r && !r.sr && startSR(r, empties + 1), 250);
    };
    try {
      r.sr = sr;
      sr.start();
    } catch (e) {
      clog(`SR start 失敗: ${e}`);
      r.sr = undefined;
      switchToWhisper();
      return false;
    }
    return true;
  };

  /** 話し終わり：文字にして送り、返事を待って読み上げる */
  const finish = async (r: Rig) => {
    r.auto = false;
    r.recording = false;
    setError('');
    try {
      const total = r.chunks.reduce((n, c) => n + c.length, 0);
      if (total < 16000 * 0.5) return listen(r);
      const pcm = new Float32Array(total);
      let o = 0;
      for (const c of r.chunks) {
        pcm.set(c, o);
        o += c.length;
      }
      r.chunks = [];
      setPhase('recognizing');
      clog(`認識へ送信 ${(total / 16000).toFixed(1)}秒`);
      const text = await callApi.stt(pcm, r.abort.signal);
      clog(`認識結果: ${text}`);
      if (!text) return listen(r);
      return await handleText(r, text);
    } catch (e) {
      if (rig.current !== r) return;
      clog(`会話エラー: ${e instanceof Error ? e.stack : e}`);
      setError(e instanceof Error ? e.message : String(e));
    }
    listen(r);
  };

  /** 認識できた言葉を送り、返事を待って読み上げ、また聞き取り待ちに戻る */
  const handleText = async (r: Rig, text: string) => {
    r.auto = false;
    setInterim('');
    setError('');
    try {
      setLines((l) => [...l, { who: 'me', text }]);
      setPhase('thinking');
      const { id, from } = await callApi.say(text, callSession.current);
      callSession.current = id;
      for (;;) {
        await new Promise((res) => setTimeout(res, 700));
        if (rig.current !== r) return;
        const rep = await callApi.reply(id, from);
        if (rep.done) {
          if (rep.text) {
            setLines((l) => [...l, { who: 'iris', text: rep.text }]);
            await speak(r, rep.text);
          }
          break;
        }
      }
    } catch (e) {
      if (rig.current !== r) return;
      clog(`会話エラー: ${e instanceof Error ? e.stack : e}`);
      setError(e instanceof Error ? e.message : String(e));
    }
    listen(r);
  };

  /** マイクボタン：話し始め／話し終わりを手で知らせる。読み上げ中は止める */
  const tap = () => {
    const r = rig.current;
    if (!r) return;
    if (phase === 'speaking') r.source?.stop();
    else if (phase === 'ready' && engine === 'chrome') return;
    else if (phase === 'ready') {
      r.recording = true;
      r.chunks = [...r.preroll];
      r.lastVoice = Date.now();
      setPhase('listening');
    } else if (phase === 'listening' && engine === 'chrome') r.sr?.stop();
    else if (phase === 'listening') {
      r.auto = false;
      void finish(r);
    }
  };

  const live = phase !== 'idle';
  const micDisabled = phase === 'recognizing' || phase === 'thinking';
  return (
    <div className="call">
      <audio ref={audioEl} playsInline />
      <header className="call-head">
        <div className="call-who">iris</div>
        <div className={cx('call-state', live && 'live')}>{live ? mmss(secs) : '音声通話'}</div>
      </header>
      <div className="call-stage">
        <button
          className={cx('call-orb', live ? phase : 'idle')}
          onClick={tap}
          disabled={!live || micDisabled}
          aria-label={live ? LABEL[phase] : 'マイク'}
        >
          <span className="call-level" style={{ transform: `scale(${1 + Math.min(level * 12, 0.6)})` }} />
          <Mic size={40} />
        </button>
        <div className="call-phase" aria-live="polite">
          {live ? LABEL[phase] : '下のボタンで通話を開始します'}
        </div>
        {live && <div className="call-engine-tag">音声認識: {engine === 'chrome' ? 'ブラウザ' : 'Whisper'}</div>}
        {error && <div className="call-error" role="alert">{error}</div>}
      </div>
      <div className="call-log">
        {live && lines.length === 0 && !interim && <div className="call-empty">会話はまだありません</div>}
        {lines.map((l, i) => (
          <div key={i} className={cx('call-line', l.who)}>
            {l.text}
          </div>
        ))}
        {live && interim && <div className="call-line me interim">{interim}</div>}
        <pre className="call-debug">{logs.join('\n')}</pre>
        <div ref={logEnd} />
      </div>
      <div className="call-btns">
        {live ? (
          <div className="call-action">
            <button className="call-end" onClick={end} title="通話を終了" aria-label="通話を終了">
              <PhoneOff size={26} />
            </button>
            <span>終了</span>
          </div>
        ) : (
          <>
            <div className="segmented call-engine" role="group" aria-label="音声認識">
              <button aria-pressed={engine === 'chrome'} onClick={() => { engineRef.current = 'chrome'; setEngine('chrome'); }}>ブラウザ（高速）</button>
              <button aria-pressed={engine === 'whisper'} onClick={() => { engineRef.current = 'whisper'; setEngine('whisper'); }}>Whisper</button>
            </div>
            <div className="call-action">
              <button className="call-start" onClick={dial} title="通話を開始" aria-label="通話を開始">
                <Phone size={26} />
              </button>
              <span>通話を開始</span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
