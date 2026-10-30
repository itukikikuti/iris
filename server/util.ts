import crypto from 'node:crypto';
import { readJsonFile, writeJsonFile } from '../shared/jsonfile.ts';

export const nowIso = (): string => new Date().toISOString();
export const newId = (): string => crypto.randomUUID();
export const shortId = (): string => crypto.randomBytes(4).toString('hex');

export const readJson = readJsonFile;
export const writeJsonAtomic = writeJsonFile;

/** 例: 2026-09-25 */
export function localDate(d: Date, tz: string): string {
  return d.toLocaleDateString('sv-SE', { timeZone: tz });
}

export function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…（残り${s.length - n}文字省略）` : s;
}

export function firstLine(s: string, n: number): string {
  const line = s.trim().split('\n')[0] ?? '';
  return line.length > n ? `${line.slice(0, n)}…` : line;
}
