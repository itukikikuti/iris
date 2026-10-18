import { useEffect, useRef, useState } from 'react';
import { Mic, PhoneOff, Phone } from 'lucide-react';
import { callApi } from '../api.ts';
import { cx } from '../util.ts';

type Phase = 'idle' | 'ready' | 'listening' | 'recognizing' | 'thinking' | 'speaking';
const LABEL: Record<Phase, string> = {
  idle: '',
  ready: 'タップして話す',
  listening: '聞いています…（もう一度タップで送る）',
  recognizing: '聞き取り中…',
  thinking: '考えています…',
  speaking: '話しています…（タップで止める）',
};

interface Line {
  who: 'me' | 'iris';
  text: string;
}

/** 通話中に動かし続ける部品の束。終了でまとめて片づける */
interface Rig {
  mic: MediaStream;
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
}

const mmss = (s: number) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

/** 相手の声を WebRTC の通話として流す。マイクも同じ通話に載せ、端末に「通話中」と思わせる（受話口に回りやすい） */
async function openLoopback(mic: MediaStream, play: AudioContext, audio: HTMLAudioElement) {
  const dest = play.createMediaStreamDestination();
  const pcA = new RTCPeerConnection();
  const pcB = new RTCPeerConnection();
  pcA.onicecandidate = (e) => e.candidate && void pcB.addIceCandidate(e.candidate);
  pcB.onicecandidate = (e) => e.candidate && void pcA.addIceCandidate(e.candidate);
  mic.getAudioTracks().forEach((t) => pcA.addTrack(t, mic));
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

export function CallPage({ sessionId }: { sessionId?: string }) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [lines, setLines] = useState<Line[]>([]);
  const [error, setError] = useState('');
  const [secs, setSecs] = useState(0);
  const rig = useRef<Rig | null>(null);
  const audioEl = useRef<HTMLAudioElement>(null);
  const logEnd = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (phase === 'idle') return;
    const t = setInterval(() => setSecs((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [phase === 'idle']);

  useEffect(() => logEnd.current?.scrollIntoView({ behavior: 'smooth' }), [lines, phase]);
  useEffect(() => () => hangUp(), []);

  const hangUp = () => {
    const r = rig.current;
    rig.current = null;
    if (!r) return;
    r.abort.abort();
    try {
      r.source?.stop();
    } catch {
      /* 止まっている */
    }
    r.node.disconnect();
    r.mic.getTracks().forEach((t) => t.stop());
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
    try {
      const mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const rec = new AudioContext({ sampleRate: 16000 });
      const play = new AudioContext();
      const audio = audioEl.current!;
      const { pcA, pcB, dest } = await openLoopback(mic, play, audio);
      const node = rec.createScriptProcessor(4096, 1, 1);
      const r: Rig = { mic, rec, node, play, dest, pcA, pcB, audio, chunks: [], recording: false, abort: new AbortController() };
      node.onaudioprocess = (e) => {
        if (r.recording) r.chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
      };
      const src = rec.createMediaStreamSource(mic);
      const mute = rec.createGain();
      mute.gain.value = 0;
      src.connect(node);
      node.connect(mute).connect(rec.destination);
      await Promise.all([rec.resume(), play.resume()]);
      rig.current = r;
      setLines([]);
      setSecs(0);
      setPhase('ready');
    } catch (e) {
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

  const tap = async () => {
    const r = rig.current;
    if (!r) return;
    try {
      if (phase === 'speaking') {
        r.source?.stop();
        return;
      }
      if (phase === 'ready') {
        await Promise.all([r.rec.resume(), r.play.resume()]);
        r.chunks = [];
        r.recording = true;
        setPhase('listening');
        return;
      }
      if (phase !== 'listening') return;
      r.recording = false;
      setError('');
      const total = r.chunks.reduce((n, c) => n + c.length, 0);
      if (total < 16000 * 0.4) {
        setError(`声が短い、または拾えていない（${(total / 16000).toFixed(1)}秒 / 録音:${r.rec.state} / マイク:${r.mic.getAudioTracks()[0]?.readyState}）`);
        setPhase('ready');
        return;
      }
      const pcm = new Float32Array(total);
      let o = 0;
      for (const c of r.chunks) {
        pcm.set(c, o);
        o += c.length;
      }
      r.chunks = [];
      setPhase('recognizing');
      const text = await callApi.stt(pcm, r.abort.signal);
      if (!text) {
        setError('聞き取れなかった');
        setPhase('ready');
        return;
      }
      setLines((l) => [...l, { who: 'me', text }]);
      setPhase('thinking');
      const { id, from } = await callApi.say(text, sessionId);
      for (;;) {
        await new Promise((res) => setTimeout(res, 1500));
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
      if (rig.current === r) setPhase('ready');
    } catch (e) {
      if (rig.current !== r) return;
      setError(e instanceof Error ? e.message : String(e));
      setPhase('ready');
    }
  };

  const live = phase !== 'idle';
  return (
    <div className="call">
      <audio ref={audioEl} playsInline />
      <div className="call-who">iris</div>
      <div className="call-state">{live ? `通話中 ${mmss(secs)}` : '発信できます'}</div>
      <div className="call-log">
        {lines.map((l, i) => (
          <div key={i} className={cx('call-line', l.who)}>
            {l.text}
          </div>
        ))}
        {live && <div className="call-hint">{LABEL[phase]}</div>}
        {error && <div className="call-error">{error}</div>}
        <div ref={logEnd} />
      </div>
      <div className="call-btns">
        {live ? (
          <>
            <button className={cx('call-mic', phase === 'listening' && 'on')} onClick={tap} disabled={phase === 'recognizing' || phase === 'thinking'}>
              <Mic size={32} />
            </button>
            <button className="call-end" onClick={end} title="終了">
              <PhoneOff size={28} />
            </button>
          </>
        ) : (
          <button className="call-start" onClick={dial} title="発信">
            <Phone size={30} />
          </button>
        )}
      </div>
    </div>
  );
}
