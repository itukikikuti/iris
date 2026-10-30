import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Box, CircleAlert, CircleCheck, Copy, Loader2, Monitor, Pencil, Plus, Server, Trash2 } from 'lucide-react';
import type { AppState, Device, DeviceOs, PluginInfo } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { ago, cx } from '../util.ts';

/** 登録した機器。メインが作るセッションを、この機器の上で動かせる */
export function DevicesSection({ state }: { state: AppState }) {
  const key = useQuery({ queryKey: ['device-key'], queryFn: api.deviceKey, staleTime: Infinity });
  const plugins = useQuery({ queryKey: ['plugins'], queryFn: api.plugins });
  const [editing, setEditing] = useState<Device | 'new' | null>(null);

  return (
    <div className="devices">
      <h2>機器</h2>
      <p className="muted small">
        メインが作るセッションは、ここに並ぶ機器のどれかの上で動く。指さなければ iris 自身の上。登録した機器では、SSH 越しにその機器の上で Claude Code が動く。メインには機器の名前とメモが見える。
      </p>

      {state.devices.map((d) =>
        d.builtin ? (
          <BuiltinCard key={d.id} device={d} />
        ) : editing !== 'new' && editing?.id === d.id ? (
          <DeviceForm key={d.id} device={d} onDone={() => setEditing(null)} />
        ) : (
          <DeviceCard key={d.id} device={d} plugins={plugins.data ?? []} onEdit={() => setEditing(d)} />
        ),
      )}
      {editing === 'new' ? (
        <DeviceForm onDone={() => setEditing(null)} />
      ) : (
        <div className="add-row">
          <button type="button" onClick={() => setEditing('new')}>
            <Plus size={14} /> 機器を登録する
          </button>
        </div>
      )}

      <h2>つなぎ方</h2>
      <div className="card setup">
        <p>
          機器には SSH サーバーと、iris の公開鍵が要る。頭（Claude Code など）とそのログインは、つながれば機器ごとのボタンで、プラグインごとに iris から入れられる。
        </p>
        <div className="field-row">
          <code className="pubkey">{key.data?.publicKey ?? (key.error ? (key.error as Error).message : '…')}</code>
          {key.data && (
            <button type="button" className="icon-btn" title="写す" onClick={() => void navigator.clipboard?.writeText(key.data.publicKey).catch(() => {})}>
              <Copy size={14} />
            </button>
          )}
        </div>
        <details>
          <summary>Ubuntu</summary>
          <pre className="raw-body">{`sudo apt install -y openssh-server
mkdir -p ~/.ssh && chmod 700 ~/.ssh
echo '${key.data?.publicKey ?? '<公開鍵>'}' >> ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys`}</pre>
        </details>
        <details>
          <summary>Windows 10 / 11</summary>
          <p className="muted small">管理者の PowerShell で。ユーザーが管理者なら、鍵は administrators_authorized_keys の方に置く（Windows の決まり）。</p>
          <pre className="raw-body">{`Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0
Start-Service sshd; Set-Service sshd -StartupType Automatic
# 管理者のユーザー
Add-Content -Encoding utf8 $env:ProgramData\\ssh\\administrators_authorized_keys '${key.data?.publicKey ?? '<公開鍵>'}'
icacls $env:ProgramData\\ssh\\administrators_authorized_keys /inheritance:r /grant "Administrators:F" /grant "SYSTEM:F"
# 管理者でないユーザー（そのユーザーで）
# Add-Content -Encoding utf8 $HOME\\.ssh\\authorized_keys '<公開鍵>'`}</pre>
        </details>
      </div>
    </div>
  );
}

/** 確かめた結果：つながったか、そして頭（プラグイン）ごとに、この機器の上で動かせるか */
function CheckLine({ device, plugins }: { device: Device; plugins: PluginInfo[] }) {
  const c = device.check;
  if (!c) return <div className="muted small">まだ確かめていない</div>;
  return (
    <>
      <div className={cx('check', c.ok ? 'ok' : 'ng')}>
        {c.ok ? <CircleCheck size={13} /> : <CircleAlert size={13} />} {c.message}（{ago(c.at)}）
      </div>
      {Object.entries(c.heads ?? {}).map(([id, h]) => (
        <div key={id} className={cx('check', h.ready ? 'ok' : 'ng')}>
          {h.ready ? <CircleCheck size={13} /> : <CircleAlert size={13} />} {plugins.find((p) => p.id === id)?.label ?? id}: {h.message}
        </div>
      ))}
    </>
  );
}

/** 最初からある機器（iris 自身）。SSH を通さないので、確かめるものも直すものも無い */
function BuiltinCard({ device: d }: { device: Device }) {
  return (
    <div className="card device">
      <div className="device-head">
        <Box size={16} />
        <strong>{d.label}</strong>
        <code className="muted small">{d.id}</code>
        <span className="muted small">最初からある機器・既定</span>
      </div>
      <div className="muted small">{d.note}</div>
      <div className="muted small">作業フォルダの既定: {d.defaultCwd}</div>
    </div>
  );
}

function DeviceCard({ device: d, plugins, onEdit }: { device: Device; plugins: PluginInfo[]; onEdit: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [log, setLog] = useState('');
  const act = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    setErr('');
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const Icon = d.os === 'windows' ? Monitor : Server;
  return (
    <div className="card device">
      <div className="device-head">
        <Icon size={16} />
        <strong>{d.label}</strong>
        <code className="muted small">{d.id}</code>
        <span className="muted small">
          {d.user}@{d.host}
          {d.port && d.port !== 22 ? `:${d.port}` : ''} · {d.os === 'windows' ? 'Windows' : 'Linux'}
        </span>
        <span className="spacer" />
        <button type="button" className="icon-btn" title="直す" onClick={onEdit}>
          <Pencil size={14} />
        </button>
        <button
          type="button"
          className="icon-btn"
          title="消す"
          onClick={() => confirm(`機器「${d.label}」の登録を消す？（機器の上のものは消えない）`) && void act('remove', () => api.removeDevice(d.id))}
        >
          <Trash2 size={14} />
        </button>
      </div>
      {d.note && <div className="muted small">{d.note}</div>}
      <CheckLine device={d} plugins={plugins} />
      <div className="field-row">
        <button type="button" disabled={!!busy} onClick={() => void act('check', () => api.checkDevice(d.id))}>
          {busy === 'check' && <Loader2 className="spin" size={13} />} 確かめる
        </button>
        {/* 機器の上で動かせる頭（プラグイン）ごとに、入れる・ログインを配る */}
        {plugins
          .filter((p) => p.enabled && p.device)
          .map((p) => (
            <span key={p.id} className="head-actions">
              <button
                type="button"
                disabled={!!busy}
                onClick={() =>
                  confirm(`この機器に ${p.label} を入れる？（数分かかる）`) &&
                  void act(`install-${p.id}`, async () => setLog((await api.installHead(d.id, p.id)).log))
                }
              >
                {busy === `install-${p.id}` && <Loader2 className="spin" size={13} />} {p.label} を入れる
              </button>
              <button type="button" disabled={!!busy} onClick={() => void act(`prepare-${p.id}`, () => api.prepareHead(d.id, p.id))}>
                {busy === `prepare-${p.id}` && <Loader2 className="spin" size={13} />} {p.label} のログインを配る
              </button>
            </span>
          ))}
      </div>
      {err && <div className="form-error">{err}</div>}
      {log && (
        <details>
          <summary className="muted small">入れたときの記録</summary>
          <pre className="raw-body">{log}</pre>
        </details>
      )}
    </div>
  );
}

function DeviceForm({ device, onDone }: { device?: Device; onDone: () => void }) {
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
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = async () => {
    setBusy(true);
    setErr('');
    try {
      const port = f.port.trim() ? Number(f.port) : undefined;
      if (port !== undefined && !Number.isFinite(port)) throw new Error('ポートは数字で入れる');
      const body = { ...f, port };
      const saved = device ? await api.updateDevice(device.id, body) : await api.addDevice(body);
      // 登録したら、そのまま一度確かめる（鍵がまだ貼られていなくても、結果に出るだけ）
      void api.checkDevice(saved.id).catch(() => {});
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="card device-form">
      <div className="grid2">
        <label className="field">
          <span>名前（メインが指す。英小文字・数字・-）</span>
          <input value={f.id} onChange={set('id')} disabled={!!device} placeholder="mytube" />
        </label>
        <label className="field">
          <span>表示名</span>
          <input value={f.label} onChange={set('label')} placeholder="Ubuntu サーバー" />
        </label>
        <label className="field">
          <span>OS</span>
          <select value={f.os} onChange={set('os')}>
            <option value="linux">Linux</option>
            <option value="windows">Windows</option>
          </select>
        </label>
        <label className="field">
          <span>ホスト（iris から見た）</span>
          <input value={f.host} onChange={set('host')} placeholder="10.0.0.99" />
        </label>
        <label className="field">
          <span>ユーザー</span>
          <input value={f.user} onChange={set('user')} placeholder="ubuntu" />
        </label>
        <label className="field">
          <span>ポート</span>
          <input value={f.port} onChange={set('port')} placeholder="22" inputMode="numeric" />
        </label>
        <label className="field">
          <span>作業フォルダの既定（空ならホーム）</span>
          <input value={f.defaultCwd} onChange={set('defaultCwd')} placeholder={f.os === 'windows' ? 'C:\\work' : '~/work'} />
        </label>
        <label className="field">
          <span>claude の場所（空なら自動）</span>
          <input value={f.claudePath} onChange={set('claudePath')} />
        </label>
      </div>
      <label className="field">
        <span>メモ（何に使う機器か。メインにも見える）</span>
        <input value={f.note} onChange={set('note')} placeholder="家のサーバー。docker で色々動いている" />
      </label>
      {err && <div className="form-error">{err}</div>}
      <div className="field-row">
        <button type="button" onClick={onDone}>
          やめる
        </button>
        <button type="button" className="primary" disabled={busy} onClick={() => void save()}>
          {device ? '保存する' : '登録する'}
        </button>
      </div>
    </div>
  );
}
