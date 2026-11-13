import { useEffect, useState } from 'react';
import type { AppState } from '../../shared/types.ts';

/** ページを px より下までスクロールしたか（固定した行に区切り線を出すため） */
export function useScrolledPast(px: number): boolean {
  const [past, setPast] = useState(false);
  useEffect(() => {
    const check = () => setPast(window.scrollY > px);
    check();
    window.addEventListener('scroll', check, { passive: true });
    return () => window.removeEventListener('scroll', check);
  }, [px]);
  return past;
}

export function ago(iso?: string): string {
  if (!iso) return '';
  const ms = Date.now() - Date.parse(iso);
  if (Number.isNaN(ms)) return '';
  const min = Math.round(ms / 60000);
  if (ms < 0) return untilText(-ms);
  if (min < 1) return 'たった今';
  if (min < 60) return `${min}分前`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h}時間前`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d}日前`;
  return dateTime(iso);
}

function untilText(ms: number): string {
  const min = Math.round(ms / 60000);
  if (min < 1) return 'まもなく';
  if (min < 60) return `${min}分後`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h}時間後`;
  return `${Math.round(h / 24)}日後`;
}

export function dateTime(iso?: string): string {
  if (!iso) return '';
  return new Date(iso).toLocaleString('ja-JP', {
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function duration(ms?: number): string {
  if (!ms && ms !== 0) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}分${s % 60}秒`;
  return `${Math.floor(m / 60)}時間${m % 60}分`;
}

/** 長いパスは後ろの方だけ見せる */
export function shortPath(p?: string, keep = 3): string {
  if (!p) return '';
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length <= keep ? p : `…/${parts.slice(-keep).join('/')}`;
}

const EXT_LANG: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  py: 'python', rb: 'ruby', rs: 'rust', go: 'go', java: 'java', kt: 'kotlin', swift: 'swift',
  c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp', cs: 'csharp', php: 'php', lua: 'lua',
  json: 'json', md: 'markdown', css: 'css', scss: 'scss', html: 'xml', xml: 'xml', svg: 'xml',
  sh: 'bash', bash: 'bash', zsh: 'bash', ps1: 'powershell', yml: 'yaml', yaml: 'yaml',
  toml: 'ini', ini: 'ini', sql: 'sql', dockerfile: 'dockerfile', glsl: 'glsl',
};

export function langFromPath(p?: string): string | undefined {
  if (!p) return undefined;
  const name = p.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  if (name === 'dockerfile') return 'dockerfile';
  return EXT_LANG[name.split('.').pop() ?? ''];
}

export function cx(...names: (string | false | null | undefined)[]): string {
  return names.filter(Boolean).join(' ');
}

export function loadPref(key: string): string {
  try {
    // 以前の名前（allama）で覚えていた値（合言葉など）も読む
    return localStorage.getItem(`iris:${key}`) ?? localStorage.getItem(`allama:${key}`) ?? '';
  } catch {
    return '';
  }
}

export function savePref(key: string, value: string): void {
  try {
    localStorage.setItem(`iris:${key}`, value);
  } catch {
    // 保存できなくても困らない
  }
}

/** 使用量の枠の表示名（「5時間」→「5時間枠」、「週」→「週間枠」、「月」→「月間枠」） */
export function usageWindowLabel(label: string): string {
  if (label.endsWith('枠')) return label;
  if (label === '週') return '週間枠';
  if (label === '月') return '月間枠';
  return `${label}枠`;
}

/** 使用率の段階（バーやリングの色に使う） */
export function usageLevel(percent: number): '' | 'warn' | 'hot' {
  return percent >= 90 ? 'hot' : percent >= 75 ? 'warn' : '';
}

/** 結果の種類のバッジの色 */
export function resultBadge(kind: string): string {
  return kind === 'question' ? 'badge-accent' : kind === 'done' ? 'badge-ok' : 'badge-info';
}

/** Markdown の文の、中身のある最初の行（見出し・箇条書きの印と強調の記号を外す）。一覧の1行に出すため */
export function plainFirstLine(text: string): string {
  return (text.split('\n').find((l) => l.trim()) ?? '').replace(/^\s*(#+|[-*>]|\d+\.)\s+/, '').replace(/[`*_]/g, '');
}

/** メインかエージェントの画面での名前と行き先（メインは #/、エージェントは #/agents/<ID>）。どちらでもなければ undefined */
export function leadOf(state: AppState, id: string | undefined): { name: string; href: string; main: boolean } | undefined {
  if (!id) return undefined;
  if (id === state.main?.id) return { name: 'メイン', href: '#/', main: true };
  const t = (state.teams ?? []).find((s) => s.id === id);
  return t && { name: t.title, href: `#/agents/${t.id}`, main: false };
}
