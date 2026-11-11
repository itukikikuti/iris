// ファイル画面（見るだけ）。iris のデータの置き場所（~/.iris）の中のフォルダとファイルを見る。
// URL は #/files/<データの置き場所からの相対パス>。.md は会話と同じ Markdown、画像はそのまま（押すと拡大）、テキストは等幅で色付け。

import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation } from 'wouter';
import {
  ArrowUp,
  ChevronRight,
  CircleAlert,
  Copy,
  File,
  FileCode,
  FileText,
  FileX,
  Folder,
  FolderOpen,
  HardDrive,
  Image as ImageIcon,
  Loader2,
  Check,
  WrapText,
} from 'lucide-react';
import type { FileContent, FileEntry } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { Markdown, copyText, highlight } from '../components/Markdown.tsx';
import { ZoomImage, isImagePath } from '../components/Images.tsx';
import { dataAbs, fileRawUrl, fileRoot, filesRoute, formatBytes, routeRel } from '../files.ts';
import { ago, cx, dateTime, langFromPath, useScrolledPast } from '../util.ts';

const parentOf = (rel: string): string => rel.split('/').slice(0, -1).join('/');
const childOf = (rel: string, name: string): string => (rel ? `${rel}/${name}` : name);
const baseName = (p: string): string => p.split('/').filter(Boolean).pop() ?? p;

export function FilesPage() {
  const [location, navigate] = useLocation();
  const rel = routeRel(location);
  // タブから開いたとき（/files）は、メインのワークスペース。データの置き場所そのものは /files/
  useEffect(() => {
    if (location === '/files') navigate(filesRoute('main'), { replace: true });
  }, [location, navigate]);

  const info = useQuery({ queryKey: ['fs-read', rel], queryFn: () => api.fsRead(rel), retry: false, staleTime: 5_000 });
  const cur = info.data;
  const rootName = baseName(fileRoot()) || 'iris';
  const title = rel ? baseName(rel) : rootName;
  const stuck = useScrolledPast(48);

  useEffect(() => {
    document.title = `${title} - iris`;
    return () => {
      document.title = 'iris';
    };
  }, [title]);

  return (
    <div className="page files-page">
      <Breadcrumbs rel={rel} rootName={rootName} />
      <div className={cx('files-head', stuck && 'is-stuck')}>
        {rel && (
          <Link href={filesRoute(parentOf(rel))} className="btn btn-ghost btn-icon files-up" aria-label="上のフォルダ" title="上のフォルダ">
            <ArrowUp size={18} />
          </Link>
        )}
        <h1 className="page-title files-title truncate" title={title}>
          {title}
        </h1>
        {cur && <CopyPath file={cur} />}
      </div>
      {cur && (
        <p className="files-info">
          {cur.kind !== 'dir' && <span className="num">{formatBytes(cur.size)}</span>}
          {cur.kind !== 'dir' && <span aria-hidden="true"> · </span>}
          <time dateTime={cur.mtime} title={dateTime(cur.mtime)}>
            {ago(cur.mtime)}
          </time>
        </p>
      )}
      {info.isLoading && (
        <div className="loading">
          <Loader2 className="spin" size={16} />
          読み込み中…
        </div>
      )}
      {info.error && <LoadError message={info.error.message} />}
      {cur && (cur.kind === 'dir' ? <DirView rel={rel} /> : <FileView file={cur} />)}
    </div>
  );
}

function Breadcrumbs({ rel, rootName }: { rel: string; rootName: string }) {
  const parts = rel ? rel.split('/') : [];
  return (
    <nav className="crumbs" aria-label="場所">
      <ol>
        <li>
          {parts.length ? (
            <Link href={filesRoute('')} className="crumb crumb-root">
              <HardDrive size={14} aria-hidden="true" />
              {rootName}
            </Link>
          ) : (
            <span className="crumb crumb-root" aria-current="page">
              <HardDrive size={14} aria-hidden="true" />
              {rootName}
            </span>
          )}
        </li>
        {parts.map((name, i) => {
          const last = i === parts.length - 1;
          return (
            <li key={i}>
              <ChevronRight size={14} className="crumb-sep" aria-hidden="true" />
              {last ? (
                <span className="crumb" aria-current="page">
                  {name}
                </span>
              ) : (
                <Link href={filesRoute(parts.slice(0, i + 1).join('/'))} className="crumb">
                  {name}
                </Link>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** 見出しの右：パスのコピー */
function CopyPath({ file }: { file: FileContent }) {
  const [copied, setCopied] = useState(false);
  const abs = dataAbs(file.path);
  return (
    <button
      type="button"
      className="btn btn-ghost btn-icon btn-sm files-copy"
      aria-label={copied ? 'パスをコピーしました' : 'パスをコピー'}
      title={copied ? 'コピーしました' : `パスをコピー: ${abs}`}
      onClick={() =>
        void copyText(abs).then((ok) => {
          if (!ok) return;
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1600);
        })
      }
    >
      {copied ? <Check size={15} /> : <Copy size={15} />}
    </button>
  );
}

function LoadError({ message }: { message: string }) {
  return (
    <div className="stack files-error">
      <div className="callout callout-err" role="alert">
        <CircleAlert size={16} aria-hidden="true" />
        <div className="callout-body">読み込めませんでした: {message}</div>
      </div>
      <div className="btn-row">
        <Link href={filesRoute('main')} className="btn btn-secondary">
          <FolderOpen size={16} />
          main を開く
        </Link>
      </div>
    </div>
  );
}

export const entryIcon = (e: FileEntry) => {
  if (e.dir) return <Folder size={18} />;
  if (isImagePath(e.name)) return <ImageIcon size={18} />;
  if (/\.(md|markdown|mdx|txt|log)$/i.test(e.name)) return <FileText size={18} />;
  if (langFromPath(e.name)) return <FileCode size={18} />;
  return <File size={18} />;
};

function DirView({ rel }: { rel: string }) {
  const list = useQuery({ queryKey: ['fs-list', rel], queryFn: () => api.fsList(rel), retry: false, staleTime: 5_000 });
  if (list.isLoading)
    return (
      <div className="loading">
        <Loader2 className="spin" size={16} />
        読み込み中…
      </div>
    );
  if (list.error) return <LoadError message={list.error.message} />;
  const entries = list.data?.entries ?? [];
  if (!entries.length)
    return (
      <div className="empty-state">
        <div className="empty-state-icon">
          <FolderOpen size={22} aria-hidden="true" />
        </div>
        <p className="empty-state-title">このフォルダは空です</p>
      </div>
    );
  return (
    <>
      <div className="card card-flush files-list">
        {entries.map((e) => (
          <Link key={e.name} href={filesRoute(childOf(rel, e.name))} className={cx('list-row', 'files-row', e.dir && 'is-dir')}>
            <span className="list-row-icon" aria-hidden="true">
              {entryIcon(e)}
            </span>
            <span className="list-row-main">
              <span className="list-row-title">{e.name}</span>
            </span>
            <span className="files-row-side">
              {!e.dir && <span className="num">{formatBytes(e.size)}</span>}
              <time dateTime={e.mtime} title={dateTime(e.mtime)}>
                {ago(e.mtime)}
              </time>
            </span>
          </Link>
        ))}
      </div>
      {list.data?.truncated && <p className="hint files-more">多いため、先頭の {entries.length} 件だけ表示しています。</p>}
    </>
  );
}

/** ファイルの中身（.md・画像・テキスト・表示できないもの）。エージェントのワークスペースのパネルでも使う */
export function FileView({ file }: { file: FileContent }) {
  const dir = dataAbs(parentOf(file.path));
  switch (file.kind) {
    case 'markdown':
      return (
        <article className="card files-doc">
          <Markdown text={file.text ?? ''} fileDir={dir} />
        </article>
      );
    case 'image':
      return (
        <div className="card files-image">
          {/* 書き換わったら読み直すよう、更新日時を添える */}
          <ZoomImage src={`${fileRawUrl(file.path)}&v=${encodeURIComponent(file.mtime)}`} alt={file.name} />
        </div>
      );
    case 'text':
      return <TextView file={file} />;
    default:
      return (
        <div className="empty-state files-unviewable">
          <div className="empty-state-icon">
            <FileX size={22} aria-hidden="true" />
          </div>
          <p className="empty-state-title">このファイルは表示できません</p>
          <p className="empty-state-desc">
            {file.kind === 'large' ? '大きすぎるため表示できません' : 'テキストではないため表示できません'}（{formatBytes(file.size)}）
          </p>
        </div>
      );
  }
}

/** プログラム・設定・テキスト。色付けできる種類は色を付ける */
function TextView({ file }: { file: FileContent }) {
  const text = file.text ?? '';
  const lang = langFromPath(file.name);
  // 文章（言語の分からないもの）は折り返し、プログラムは横にスクロール
  const [wrap, setWrap] = useState(!lang);
  const [copied, setCopied] = useState<'' | 'ok' | 'err'>('');
  const html = useMemo(() => highlight(text, lang), [text, lang]);
  const lines = text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0;
  return (
    <div className="code-block files-code">
      <div className="code-head">
        <span className="code-lang">
          {lang ?? 'text'} · {lines} 行
        </span>
        <span className="files-code-actions">
          <button type="button" className="code-copy" aria-pressed={wrap} onClick={() => setWrap(!wrap)} title="折り返し">
            <WrapText size={13} aria-hidden="true" />
            折り返し
          </button>
          <button
            type="button"
            className="code-copy"
            data-state={copied || undefined}
            onClick={() =>
              void copyText(text).then((ok) => {
                setCopied(ok ? 'ok' : 'err');
                window.setTimeout(() => setCopied(''), 1600);
              })
            }
          >
            {copied === 'ok' ? 'コピーしました' : copied === 'err' ? 'コピーできませんでした' : 'コピー'}
          </button>
        </span>
      </div>
      <pre className={cx('code', wrap && 'wrap')}>
        <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
      </pre>
    </div>
  );
}
