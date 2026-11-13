import { useId, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Box, CircleAlert, Download, KeyRound, Loader2, Monitor, Pencil, Plus, Server, Trash2 } from 'lucide-react';
import type { AppState, Device, DeviceOs, PluginInfo } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { confirmDialog } from '../components/Dialog.tsx';
import { ago, cx } from '../util.ts';
import { MoreMenu, type MenuItem } from '../components/Menu.tsx';
import { CodeBlock, Disclosure, ErrorCallout } from './settings/common.tsx';

/** 追加したデバイス。メインが作るセッションを、そのデバイスの上で動かせる */
export function DevicesSection({ state }: { state: AppState }) {
  const plugins = useQuery({ queryKey: ['plugins'], queryFn: api.plugins });
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const builtin = state.devices.filter((d) => d.builtin);
  const added = state.devices.filter((d) => !d.builtin);

  return (
    <section className="section" aria-labelledby="settings-devices">
      <div className="section-head">
        <div>
          <h2 id="settings-devices" className="section-title">
            デバイス
          </h2>
          <p className="section-desc">セッションを実行するマシンです。追加したデバイスには SSH で接続します。</p>
        </div>
        {editing !== 'new' && (
          <button type="button" className="btn btn-secondary" onClick={() => setEditing('new')}>
            <Plus size={16} />
            デバイスを追加
          </button>
        )}
      </div>

      {editing === 'new' && <DeviceForm onDone={() => setEditing(null)} />}

      <div className="card card-flush device-list">
        {builtin.map((d) => (
          <BuiltinRow key={d.id} device={d} />
        ))}
        {added.map((d) =>
          editing === d.id ? (
            <div key={d.id} className="device device-editing">
              <DeviceForm device={d} embedded onDone={() => setEditing(null)} />
            </div>
          ) : (
            <DeviceRow key={d.id} device={d} plugins={plugins.data ?? []} onEdit={() => setEditing(d.id)} />
          ),
        )}
        {!added.length && (
          <div className="device device-empty">
            <p className="empty-state-title">追加したデバイスはまだありません</p>
            <p className="empty-state-desc">SSH で接続できるマシンを追加すると、そのマシンでセッションを実行できます。</p>
          </div>
        )}
      </div>

      <SetupGuide />
    </section>
  );
}

/* ---------------------------------------------------------------- 一覧の行 */

/** 最初からあるデバイス（iris 自身）。SSH を通さないので、接続テストも編集も無い */
function BuiltinRow({ device: d }: { device: Device }) {
  return (
    <div className="device">
      <div className="device-top">
        <span className="device-icon">
          <Box size={18} />
        </span>
        <div className="device-main">
          <div className="device-title">
            <span className="device-name">{d.label}</span>
            <code className="device-id">{d.id}</code>
          </div>
          {d.note && <p className="device-sub">{d.note}</p>}
        </div>
        <div className="device-side">
          <span className="badge badge-accent">デフォルト</span>
        </div>
      </div>
      {d.defaultCwd && (
        <dl className="device-props">
          <div>
            <dt>作業ディレクトリ</dt>
            <dd className="mono">{d.defaultCwd}</dd>
          </div>
        </dl>
      )}
    </div>
  );
}

function ConnBadge({ device: d, checking }: { device: Device; checking: boolean }) {
  if (checking)
    return (
      <span className="badge badge-neutral">
        <Loader2 className="spin" size={12} />
        接続中…
      </span>
    );
  const c = d.check;
  if (!c) return <span className="badge badge-neutral">未テスト</span>;
  return c.ok ? (
    <span className="badge badge-ok" title={c.message}>
      接続済み（{ago(c.at)}）
    </span>
  ) : (
    <span className="badge badge-err" title={`${c.message}（${ago(c.at)}）`}>
      接続エラー
    </span>
  );
}

function DeviceRow({ device: d, plugins, onEdit }: { device: Device; plugins: PluginInfo[]; onEdit: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [log, setLog] = useState('');
  const act = async (key: string, what: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setErr('');
    try {
      await fn();
    } catch (e) {
      setErr(`${what}できませんでした: ${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  };
  const Icon = d.os === 'windows' ? Monitor : Server;
  const c = d.check;
  // デバイスの上で動かせるプロバイダー
  const usable = plugins.filter((p) => p.enabled && p.device);
  const nameOf = (id: string) => plugins.find((p) => p.id === id)?.label ?? id;

  const install = async (p: PluginInfo) => {
    if (
      await confirmDialog({
        title: `${d.label} に ${p.label} をインストールしますか？`,
        body: '完了まで数分かかります。',
        confirmLabel: 'インストール',
      })
    )
      void act(`install-${p.id}`, 'インストール', async () => setLog((await api.installHead(d.id, p.id)).log));
  };
  const remove = async () => {
    if (
      await confirmDialog({
        title: `デバイス「${d.label}」を削除しますか？`,
        body: 'iris からの登録だけを削除します。デバイス上のファイルは削除されません。',
        confirmLabel: '削除',
        danger: true,
      })
    )
      void act('remove', '削除', () => api.removeDevice(d.id));
  };

  const items: MenuItem[] = [
    ...usable.flatMap((p): MenuItem[] => [
      { label: `${p.label} をインストール`, icon: <Download size={16} />, onSelect: () => void install(p) },
      {
        label: `${p.label} のログイン情報を同期`,
        icon: <KeyRound size={16} />,
        onSelect: () => void act(`prepare-${p.id}`, 'ログイン情報を同期', () => api.prepareHead(d.id, p.id)),
      },
    ]),
    ...(usable.length ? (['separator'] as MenuItem[]) : []),
    { label: '編集', icon: <Pencil size={16} />, onSelect: onEdit },
    { label: '削除', icon: <Trash2 size={16} />, onSelect: () => void remove(), danger: true },
  ];

  const progress = busy?.startsWith('install-')
    ? `${nameOf(busy.slice(8))} をインストール中…（数分かかります）`
    : busy?.startsWith('prepare-')
      ? `${nameOf(busy.slice(8))} のログイン情報を同期中…`
      : busy === 'remove'
        ? '削除中…'
        : '';
  const heads = Object.entries(c?.heads ?? {});

  return (
    <div className="device">
      <div className="device-top">
        <span className="device-icon">
          <Icon size={18} />
        </span>
        <div className="device-main">
          <div className="device-title">
            <span className="device-name">{d.label}</span>
            <code className="device-id">{d.id}</code>
          </div>
          <p className="device-sub">
            <span className="mono">
              {d.user}@{d.host}
              {d.port && d.port !== 22 ? `:${d.port}` : ''}
            </span>
            <span className="dot">·</span>
            <span className="nowrap">{d.os === 'windows' ? 'Windows' : 'Linux'}</span>
          </p>
        </div>
        <div className="device-side">
          <ConnBadge device={d} checking={busy === 'check'} />
          <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy} onClick={() => void act('check', '接続テスト', () => api.checkDevice(d.id))}>
            接続テスト
          </button>
          <MoreMenu label={`${d.label} のその他の操作`} items={items} disabled={!!busy} />
        </div>
      </div>

      {(d.note || (c && !c.ok) || heads.length > 0 || d.defaultCwd) && (
        <div className="device-detail">
          {d.note && <p className="device-note">{d.note}</p>}
          {c && !c.ok && (
            <p className="device-error">
              <CircleAlert size={14} />
              <span>{c.message}</span>
            </p>
          )}
          {(heads.length > 0 || d.defaultCwd) && (
            <dl className="device-props">
              {heads.map(([id, h]) => (
                <div key={id}>
                  <dt>{nameOf(id)}</dt>
                  <dd>
                    <span className={cx('badge', h.ready ? 'badge-ok' : 'badge-warn')}>{h.ready ? '利用可能' : '要設定'}</span>
                    <span className="device-prop-msg">{h.message}</span>
                  </dd>
                </div>
              ))}
              {d.defaultCwd && (
                <div>
                  <dt>作業ディレクトリ</dt>
                  <dd className="mono">{d.defaultCwd}</dd>
                </div>
              )}
            </dl>
          )}
        </div>
      )}

      {(progress || err || log) && (
        <div className="device-detail">
          {progress && (
            <p className="device-progress" role="status">
              <Loader2 className="spin" size={14} />
              {progress}
            </p>
          )}
          {err && <ErrorCallout>{err}</ErrorCallout>}
          {log && (
            <Disclosure summary="インストールログ">
              <pre className="log-block">{log}</pre>
            </Disclosure>
          )}
        </div>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- 追加・編集 */

const REQUIRED: Record<'id' | 'host' | 'user', string> = { id: 'ID', host: 'ホスト', user: 'ユーザー' };

function DeviceForm({ device, embedded, onDone }: { device?: Device; embedded?: boolean; onDone: () => void }) {
  const [f, setF] = useState({
    id: device?.id ?? '',
    label: device?.label ?? '',
    os: (device?.os ?? 'linux') as DeviceOs,
    host: device?.host ?? '',
    port: device?.port ? String(device.port) : '',
    user: device?.user ?? '',
    claudePath: device?.claudePath ?? '',
    defaultCwd: device?.defaultCwd ?? '',
    note: device?.note ?? '',
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [missing, setMissing] = useState<string[]>([]);
  const osId = useId();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => {
    setF({ ...f, [k]: e.target.value });
    setMissing((m) => m.filter((x) => x !== k));
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const empty = (Object.keys(REQUIRED) as (keyof typeof REQUIRED)[]).filter((k) => !f[k].trim());
    if (empty.length) {
      setMissing(empty);
      setErr(`${empty.map((k) => REQUIRED[k]).join('、')}を入力してください`);
      return;
    }
    setBusy(true);
    setErr('');
    try {
      const port = f.port.trim() ? Number(f.port) : undefined;
      if (port !== undefined && !Number.isFinite(port)) throw new Error('ポートは数字で入力してください');
      const body = { ...f, port };
      const saved = device ? await api.updateDevice(device.id, body) : await api.addDevice(body);
      // 保存したら、そのまま一度接続テストする（公開鍵がまだ登録されていなくても、結果に出るだけ）
      void api.checkDevice(saved.id).catch(() => {});
      onDone();
    } catch (e) {
      setErr(`${device ? '保存' : '追加'}できませんでした: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };
  const bad = (k: string) => missing.includes(k) || undefined;

  return (
    <form className={cx('device-form', !embedded && 'card card-flush')} onSubmit={(e) => void save(e)} noValidate>
      <div className="device-form-head">
        <h3>{device ? `「${device.label}」を編集` : 'デバイスを追加'}</h3>
      </div>
      <div className="device-form-body">
        <div className="form-grid">
          <label className="field">
            表示名
            <input className="input" value={f.label} onChange={set('label')} placeholder="例: Ubuntu サーバー" />
          </label>
          <label className="field">
            ID
            <input className="input mono" value={f.id} onChange={set('id')} disabled={!!device} placeholder="例: mytube" aria-invalid={bad('id')} autoCapitalize="off" autoComplete="off" spellCheck={false} />
            <span className="hint">メインがデバイスを指定するときの名前です。英小文字・数字・ハイフンが使えます。</span>
          </label>
          <div className="field span-2">
            <span className="field-label" id={osId}>
              OS
            </span>
            <div className="segmented" role="group" aria-labelledby={osId}>
              {(['linux', 'windows'] as const).map((os) => (
                <button key={os} type="button" aria-pressed={f.os === os} onClick={() => setF({ ...f, os })}>
                  {os === 'linux' ? 'Linux' : 'Windows'}
                </button>
              ))}
            </div>
          </div>
          <label className="field">
            ホスト
            <input className="input mono" value={f.host} onChange={set('host')} placeholder="例: 10.0.0.99" aria-invalid={bad('host')} autoCapitalize="off" autoComplete="off" spellCheck={false} />
            <span className="hint">iris から接続できるアドレスです。</span>
          </label>
          <div className="form-grid-pair">
            <label className="field">
              ユーザー
              <input className="input mono" value={f.user} onChange={set('user')} placeholder="例: ubuntu" aria-invalid={bad('user')} autoCapitalize="off" autoComplete="off" spellCheck={false} />
            </label>
            <label className="field">
              ポート
              <input className="input mono" value={f.port} onChange={set('port')} placeholder="22" inputMode="numeric" />
            </label>
          </div>
        </div>
        <Disclosure summary="詳細設定" defaultOpen={!!(device?.defaultCwd || device?.claudePath)}>
          <div className="form-grid">
            <label className="field">
              作業ディレクトリ
              <input className="input mono" value={f.defaultCwd} onChange={set('defaultCwd')} placeholder={f.os === 'windows' ? '例: C:\\work' : '例: ~/work'} />
              <span className="hint">空欄の場合はホームディレクトリです。</span>
            </label>
            <label className="field">
              claude のパス
              <input className="input mono" value={f.claudePath} onChange={set('claudePath')} placeholder="自動で検出" />
              <span className="hint">空欄の場合は自動で検出します。</span>
            </label>
          </div>
        </Disclosure>
        <label className="field">
          メモ
          <textarea className="textarea" rows={2} value={f.note} onChange={set('note')} placeholder="例: 自宅のサーバー。Docker で各種サービスが稼働中" />
          <span className="hint">用途などを書きます。メインにも表示されます。</span>
        </label>
        {err && (
          <p className="form-error" role="alert">
            <CircleAlert size={14} />
            {err}
          </p>
        )}
      </div>
      <div className="card-footer">
        <button type="button" className="btn btn-ghost" onClick={onDone} disabled={busy}>
          キャンセル
        </button>
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy && <Loader2 className="spin" size={16} />}
          {device ? (busy ? '保存中…' : '保存') : busy ? '追加中…' : '追加'}
        </button>
      </div>
    </form>
  );
}

/* ---------------------------------------------------------------- セットアップ手順 */

function SetupGuide() {
  const key = useQuery({ queryKey: ['device-key'], queryFn: api.deviceKey, staleTime: Infinity });
  const [os, setOs] = useState<'ubuntu' | 'windows'>('ubuntu');
  const pub = key.data?.publicKey ?? '<公開鍵>';
  const ubuntu = `sudo apt install -y openssh-server
mkdir -p ~/.ssh && chmod 700 ~/.ssh
echo '${pub}' >> ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys`;
  const windows = `Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0
Start-Service sshd; Set-Service sshd -StartupType Automatic
# 管理者ユーザーの場合
Add-Content -Encoding utf8 $env:ProgramData\\ssh\\administrators_authorized_keys '${pub}'
icacls $env:ProgramData\\ssh\\administrators_authorized_keys /inheritance:r /grant "Administrators:F" /grant "SYSTEM:F"
# 管理者以外のユーザーの場合（そのユーザーで実行）
# Add-Content -Encoding utf8 $HOME\\.ssh\\authorized_keys '${pub}'`;

  return (
    <div className="card card-flush setup-guide">
      <Disclosure summary="セットアップ手順">
        <div className="stack">
          <p className="setup-text">デバイスに SSH サーバーを用意し、iris の公開鍵を登録します。Claude Code などは、接続できたあとに「…」メニューからインストールできます。</p>
          <div className="field">
            <span className="field-label">iris の公開鍵</span>
            {key.isPending ? (
              <span className="skeleton" style={{ height: 40 }} />
            ) : key.error ? (
              <ErrorCallout>公開鍵を読み込めませんでした: {(key.error as Error).message}</ErrorCallout>
            ) : (
              <CodeBlock code={key.data!.publicKey} wrap />
            )}
          </div>
          <div className="field">
            <span className="field-label">手順</span>
            <div className="segmented" role="group" aria-label="OS">
              <button type="button" aria-pressed={os === 'ubuntu'} onClick={() => setOs('ubuntu')}>
                Ubuntu
              </button>
              <button type="button" aria-pressed={os === 'windows'} onClick={() => setOs('windows')}>
                Windows 10 / 11
              </button>
            </div>
            {os === 'windows' && <p className="hint">管理者として PowerShell を開いて実行します。管理者ユーザーの場合、鍵は administrators_authorized_keys に追加します。</p>}
            <CodeBlock code={os === 'ubuntu' ? ubuntu : windows} />
          </div>
        </div>
      </Disclosure>
    </div>
  );
}
