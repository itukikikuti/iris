import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleAlert, CircleCheck, ExternalLink, Loader2, Pencil, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import type { AccountInfo, CheckResult, LoginState, ModelSetting, PluginInfo, UsageWindow } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { confirmDialog } from '../components/Dialog.tsx';
import { ago, cx, usageLevel, usageWindowLabel } from '../util.ts';
import { CopyButton, Disclosure, ErrorCallout, SavedNote, useFlash } from './settings/common.tsx';

/** プロバイダー（プラグイン）。有効にしてログインすると、そのプロバイダーのモデルでセッションが動く */
export function PluginsSection() {
  const plugins = useQuery({ queryKey: ['plugins'], queryFn: api.plugins });
  const list = plugins.data ?? [];
  const on = list.filter((p) => p.enabled);
  const off = list.filter((p) => !p.enabled);
  return (
    <section className="section" aria-labelledby="settings-providers">
      <div className="section-head">
        <div>
          <h2 id="settings-providers" className="section-title">
            プロバイダー
          </h2>
          <p className="section-desc">セッションを実行する AI プロバイダーです。ログインすると、そのプロバイダーのモデルを選べます。メインは常に Claude を使います。</p>
        </div>
      </div>
      {plugins.isPending && <ProviderSkeleton />}
      {plugins.error && (
        <ErrorCallout>
          プロバイダーを読み込めませんでした: {(plugins.error as Error).message}{' '}
          <button type="button" className="btn-link" onClick={() => void plugins.refetch()}>
            再試行
          </button>
        </ErrorCallout>
      )}
      {plugins.data && !list.length && (
        <div className="card empty-state">
          <p className="empty-state-title">プロバイダーが見つかりません</p>
        </div>
      )}
      <div className="provider-list">
        {on.map((p) => (
          <PluginCard key={p.id} plugin={p} />
        ))}
      </div>
      {off.length > 0 && (
        <>
          <h3 className="settings-subhead">無効なプロバイダー</h3>
          <div className="card card-flush">
            {off.map((p) => (
              <DisabledRow key={p.id} plugin={p} />
            ))}
          </div>
        </>
      )}
    </section>
  );
}

function ProviderSkeleton() {
  return (
    <div className="provider-list" aria-busy="true" aria-label="読み込み中">
      {[0, 1].map((i) => (
        <div key={i} className="card provider-skeleton">
          <span className="skeleton" style={{ width: 28, height: 28, borderRadius: 8 }} />
          <div className="stack" style={{ flex: 1, gap: 8 }}>
            <span className="skeleton" style={{ width: '30%' }} />
            <span className="skeleton" style={{ width: '70%', height: 10 }} />
          </div>
        </div>
      ))}
    </div>
  );
}

function ProviderMark({ label }: { label: string }) {
  return (
    <span className="provider-mark" aria-hidden="true">
      {label.trim().charAt(0).toUpperCase()}
    </span>
  );
}

/** カードの見出しに出す状態 */
function statusOf(p: PluginInfo): { cls: string; label: string } {
  if (!p.enabled) return { cls: 'badge-neutral', label: '無効' };
  if (!p.login) return { cls: 'badge-ok', label: '利用可能' };
  if (p.accounts) {
    if (!p.accounts.length) return { cls: 'badge-warn', label: '未ログイン' };
    return p.loggedIn ? { cls: 'badge-ok', label: 'ログイン済み' } : { cls: 'badge-err', label: '再ログインが必要' };
  }
  // 画面からログインできないもの（キーを貼るだけ）は「設定済み / 未設定」
  if (!p.login.start) {
    if (p.loggedIn) return { cls: 'badge-ok', label: '設定済み' };
    return p.login.optional ? { cls: 'badge-ok', label: '利用可能' } : { cls: 'badge-warn', label: '未設定' };
  }
  if (p.loggedIn) return { cls: 'badge-ok', label: 'ログイン済み' };
  return p.login.optional ? { cls: 'badge-ok', label: '利用可能' } : { cls: 'badge-warn', label: '未ログイン' };
}

function useToggle(p: PluginInfo) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const toggle = async () => {
    if (
      p.enabled &&
      !(await confirmDialog({
        title: `${p.label} を無効にしますか？`,
        body: 'このプロバイダーのモデルは選べなくなります。ログイン情報は残ります。',
        confirmLabel: '無効化',
      }))
    )
      return;
    setBusy(true);
    setErr('');
    try {
      await api.setPlugin(p.id, !p.enabled);
      await qc.invalidateQueries({ queryKey: ['plugins'] });
    } catch (e) {
      setErr(`${p.enabled ? '無効化' : '有効化'}できませんでした: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };
  return { busy, err, toggle };
}

function EnableSwitch({ plugin: p, busy, onToggle }: { plugin: PluginInfo; busy: boolean; onToggle: () => void }) {
  return (
    <label className="provider-switch" title={p.enabled ? '有効' : '無効'}>
      <span className="provider-switch-label">{busy ? <Loader2 className="spin" size={14} /> : p.enabled ? '有効' : '無効'}</span>
      <input type="checkbox" role="switch" className="switch" checked={p.enabled} disabled={busy} onChange={onToggle} aria-label={`${p.label} を有効にする`} />
    </label>
  );
}

function DisabledRow({ plugin: p }: { plugin: PluginInfo }) {
  const { busy, err, toggle } = useToggle(p);
  return (
    <div className="list-row">
      <ProviderMark label={p.label} />
      <div className="list-row-main">
        <div className="list-row-title">{p.label}</div>
        {err ? <p className="form-error">{err}</p> : <div className="list-row-desc">有効にすると、ログインしてモデルを選べます。</div>}
      </div>
      <div className="list-row-side">
        <EnableSwitch plugin={p} busy={busy} onToggle={() => void toggle()} />
      </div>
    </div>
  );
}

function PluginCard({ plugin: p }: { plugin: PluginInfo }) {
  const qc = useQueryClient();
  const refresh = useCallback(() => void qc.invalidateQueries({ queryKey: ['plugins'] }), [qc]);
  const { busy, err, toggle } = useToggle(p);
  const status = statusOf(p);
  const secret = p.login?.secret;
  // 画面からログインできるプロバイダーでは、キーを貼る欄は「詳細設定」に入れる
  const secretInDetails = !!secret && !!p.login?.start;
  const hasDetails = p.settings.length > 0 || secretInDetails;

  return (
    <article className="card card-flush provider-card" aria-label={p.label}>
      <header className="provider-head">
        <ProviderMark label={p.label} />
        <div className="provider-head-main">
          <h3 className="provider-name">{p.label}</h3>
          <span className={cx('badge', status.cls)}>{status.label}</span>
        </div>
        <EnableSwitch plugin={p} busy={busy} onToggle={() => void toggle()} />
      </header>
      {err && (
        <div className="provider-block">
          <ErrorCallout>{err}</ErrorCallout>
        </div>
      )}
      {p.accounts ? <Accounts plugin={p} onDone={refresh} /> : p.login?.start && <SingleLogin plugin={p} onDone={refresh} />}
      {secret && !secretInDetails && (
        <div className="provider-block">
          <SecretForm plugin={p} onDone={refresh} />
        </div>
      )}
      <Models plugin={p} />
      {p.device && p.loggedIn && <DeviceSync plugin={p} />}
      {hasDetails && (
        <Disclosure summary="詳細設定" className="provider-details">
          <div className="stack">
            {p.settings.length > 0 && <PluginSettings plugin={p} onDone={refresh} />}
            {secretInDetails && <SecretForm plugin={p} onDone={refresh} />}
          </div>
        </Disclosure>
      )}
    </article>
  );
}

/* ---------------------------------------------------------------- ログイン */

/** アカウントを 1 つしか持たないプロバイダーのログイン */
function SingleLogin({ plugin: p, onDone }: { plugin: PluginInfo; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="provider-block">
      <div className="provider-row">
        <div className="provider-row-main">
          <h4 className="provider-block-title">アカウント</h4>
          <p className="provider-row-desc">{p.loggedIn ? 'ログイン済みです。' : 'ログインすると、このプロバイダーのモデルを使えます。'}</p>
        </div>
        {!open && (
          <button type="button" className={cx('btn btn-sm', p.loggedIn ? 'btn-secondary' : 'btn-primary')} onClick={() => setOpen(true)}>
            {p.loggedIn ? '再ログイン' : 'ログイン'}
          </button>
        )}
      </div>
      {open && <LoginFlow plugin={p} title={p.loggedIn ? `${p.label} に再ログイン` : `${p.label} にログイン`} onDone={onDone} onClose={() => setOpen(false)} />}
    </div>
  );
}

/**
 * ログインの流れ。表示すると同時に開始する。プロバイダーによって 2 通り:
 *   needsCode … URL を開いて許可し、表示されたコードをここに貼る（Claude）
 *   それ以外  … URL を開き、ここに出たコードをその先で入力する。許可されたら自動で終わる（Codex）
 */
function LoginFlow({ plugin: p, account, title, onDone, onClose }: { plugin: PluginInfo; account?: string; title: string; onDone: () => void; onClose: () => void }) {
  const [state, setState] = useState<LoginState>({ status: 'starting' });
  const [code, setCode] = useState('');
  const [err, setErr] = useState('');
  const started = useRef(false);
  const active = state.status === 'starting' || state.status === 'waiting' || state.status === 'checking';
  const needsCode = !!p.login?.needsCode;
  const codeId = useId();

  const run = useCallback(
    async (fn: () => Promise<LoginState>) => {
      setErr('');
      try {
        const s = await fn();
        setState(s);
        if (s.status === 'done') onDone();
      } catch (e) {
        setErr((e as Error).message);
        setState({ status: 'idle' });
      }
    },
    [onDone],
  );
  const start = useCallback(() => run(() => api.loginStart(p.id, account)), [run, p.id, account]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void start();
  }, [start]);

  // 進行中は状態を取りに行く（許可されるのを・コードの確認が終わるのを待つ）
  useEffect(() => {
    if (!active) return;
    // 止めたあとに返ってきた古い様子で、表示を戻さない
    let stopped = false;
    const t = setInterval(() => {
      api
        .loginState(p.id)
        .then((s) => {
          if (stopped) return;
          setState(s);
          if (s.status === 'done') onDone();
        })
        .catch(() => {
          // 一度取れなくても、次の回にまた見に行く
        });
    }, 1500);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, [active, p.id, onDone]);

  const close = async () => {
    if (active) await api.loginCancel(p.id).catch(() => undefined);
    onClose();
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!code.trim() || state.status === 'checking') return;
    void run(() => api.loginCode(p.id, code)).then(() => setCode(''));
  };

  const finished = state.status === 'done' || state.status === 'error' || state.status === 'idle';

  return (
    <div className="login-flow">
      <div className="login-flow-head">
        <strong>{title}</strong>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void close()}>
          {finished ? '閉じる' : 'キャンセル'}
        </button>
      </div>

      {state.status === 'starting' && (
        <p className="loading-inline login-flow-wait">
          <Loader2 className="spin" size={16} />
          {state.message || '準備中…'}
        </p>
      )}

      {(state.status === 'waiting' || state.status === 'checking') && !state.url && (
        <p className="loading-inline login-flow-wait">
          <Loader2 className="spin" size={16} />
          {state.message || '許可を待っています…'}
        </p>
      )}

      {(state.status === 'waiting' || state.status === 'checking') && state.url && (
        <ol className="steps">
          <li className="step">
            <span className="step-num">1</span>
            <div className="step-body">
              <p className="step-title">ログインページを開いて、アクセスを許可します</p>
              <div className="btn-row">
                <a className="btn btn-primary btn-sm" href={state.url} target="_blank" rel="noreferrer">
                  <ExternalLink size={14} />
                  ログインページを開く
                </a>
                <CopyButton text={state.url} label="URL をコピー" />
              </div>
            </div>
          </li>
          {needsCode ? (
            <li className="step">
              <span className="step-num">2</span>
              <div className="step-body">
                <label className="step-title" htmlFor={codeId}>
                  表示されたコードを貼り付けます
                </label>
                <form className="field-row" onSubmit={submit}>
                  <input id={codeId} className="input mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder="コードを貼り付け" autoComplete="off" />
                  <button type="submit" className="btn btn-primary" disabled={!code.trim() || state.status === 'checking'}>
                    {state.status === 'checking' ? (
                      <>
                        <Loader2 className="spin" size={14} />
                        確認中…
                      </>
                    ) : (
                      '送信'
                    )}
                  </button>
                </form>
              </div>
            </li>
          ) : (
            <>
              {state.code && (
                <li className="step">
                  <span className="step-num">2</span>
                  <div className="step-body">
                    <p className="step-title">ログインページで次のコードを入力します</p>
                    <div className="login-code-row">
                      <code className="login-code">{state.code}</code>
                      <CopyButton text={state.code} />
                    </div>
                  </div>
                </li>
              )}
              <li className="step step-wait">
                <Loader2 className="spin" size={14} />
                許可を待っています…
              </li>
            </>
          )}
        </ol>
      )}

      {state.status === 'done' && (
        <div className="callout callout-ok" role="status">
          <CircleCheck size={16} />
          <div className="callout-body">{state.message || 'ログインしました'}</div>
        </div>
      )}
      {state.status === 'error' && (
        <div className="callout callout-err" role="alert">
          <CircleAlert size={16} />
          <div className="callout-body">
            <p className="login-flow-error">ログインできませんでした{state.message ? `: ${state.message}` : ''}</p>
            <button type="button" className="btn-link" onClick={() => void start()}>
              再試行
            </button>
          </div>
        </div>
      )}
      {err && (
        <ErrorCallout>
          {err}{' '}
          <button type="button" className="btn-link" onClick={() => void start()}>
            再試行
          </button>
        </ErrorCallout>
      )}
    </div>
  );
}

/** トークンやキーを貼り付ける（保存するだけ。中身は画面に戻らない） */
function SecretForm({ plugin: p, onDone }: { plugin: PluginInfo; onDone: () => void }) {
  const [value, setValue] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState<'save' | 'remove' | null>(null);
  const [saved, flash] = useFlash();
  const id = useId();
  const s = p.login!.secret!;
  const save = async (v: string, kind: 'save' | 'remove') => {
    setBusy(kind);
    setErr('');
    try {
      await api.setSecret(p.id, v);
      setValue('');
      if (kind === 'save') flash();
      onDone();
    } catch (e) {
      setErr(`${kind === 'save' ? '保存' : '削除'}できませんでした: ${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  };
  const remove = async () => {
    if (
      await confirmDialog({
        title: `${p.label} の認証情報を削除しますか？`,
        body: '削除すると、もう一度貼り付けるまで使えなくなります。',
        confirmLabel: '削除',
        danger: true,
      })
    )
      void save('', 'remove');
  };
  // 複数アカウントのプロバイダーは、アカウントの行から削除する
  const removable = p.loggedIn && !p.login?.optional && !p.accounts;
  return (
    <form
      className="field"
      onSubmit={(e) => {
        e.preventDefault();
        if (value.trim() && !busy) void save(value, 'save');
      }}
    >
      <label className="field-label" htmlFor={id}>
        {s.label}
      </label>
      <div className="field-row">
        <input id={id} className="input mono" type="password" value={value} onChange={(e) => setValue(e.target.value)} placeholder={s.placeholder} autoComplete="off" />
        <button type="submit" className="btn btn-primary" disabled={!value.trim() || !!busy}>
          {busy === 'save' ? (
            <>
              <Loader2 className="spin" size={14} />
              保存中…
            </>
          ) : (
            '保存'
          )}
        </button>
      </div>
      {s.help && <span className="hint">{s.help}</span>}
      {(removable || saved) && (
        <div className="btn-row">
          {removable && (
            <button type="button" className="btn btn-danger btn-sm" disabled={!!busy} onClick={() => void remove()}>
              {busy === 'remove' ? <Loader2 className="spin" size={14} /> : <Trash2 size={14} />}
              削除
            </button>
          )}
          <SavedNote show={saved} />
        </div>
      )}
      {err && (
        <p className="form-error">
          <CircleAlert size={14} />
          {err}
        </p>
      )}
    </form>
  );
}

/** プロバイダーの設定（Ollama のアドレスなど）。空欄はデフォルトの値 */
function PluginSettings({ plugin: p, onDone }: { plugin: PluginInfo; onDone: () => void }) {
  const [values, setValues] = useState<Record<string, string>>(p.values);
  const [busy, setBusy] = useState(false);
  const [saved, flash] = useFlash();
  const [err, setErr] = useState('');
  // 一覧を取り直すたびに p.values は別のものになる。中身が変わったときだけ入れ直す（書きかけを、ほかの操作で消さない）
  const current = JSON.stringify(p.values);
  useEffect(() => setValues(JSON.parse(current)), [current]);
  const dirty = p.settings.some((f) => (values[f.key] ?? '') !== (p.values[f.key] ?? ''));
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      await api.savePluginSettings(p.id, values);
      flash();
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="stack" onSubmit={(e) => void save(e)}>
      {p.settings.map((f) => (
        <label key={f.key} className="field">
          {f.label}
          <input
            className="input mono"
            value={values[f.key] ?? ''}
            placeholder={f.placeholder ?? f.default}
            onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
          />
          {(f.help || f.default) && (
            <span className="hint">
              {f.help}
              {f.default && `${f.help ? ' ' : ''}空欄の場合は ${f.default} を使います。`}
            </span>
          )}
        </label>
      ))}
      <div className="btn-row">
        <button type="submit" className="btn btn-secondary btn-sm" disabled={busy || !dirty}>
          {busy && <Loader2 className="spin" size={14} />}
          {busy ? '保存中…' : '保存'}
        </button>
        <SavedNote show={saved} />
      </div>
      {err && (
        <p className="form-error">
          <CircleAlert size={14} />
          保存できませんでした: {err}
        </p>
      )}
    </form>
  );
}

/* ---------------------------------------------------------------- モデル */

/**
 * このプロバイダーのモデルと接続テスト。設定に保存してあるモデル（無ければデフォルト）を並べる。
 * Ollama は使うモデルをここで追加・削除する（追加したモデルは Claude のセッションのモデル選択に出る）
 */
function Models({ plugin: p }: { plugin: PluginInfo }) {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings });
  const isOllama = p.id === 'ollama';
  const found = useQuery({ queryKey: ['ollama-models'], queryFn: () => api.listModels('ollama'), staleTime: 30_000, retry: false, enabled: isOllama });
  const [res, setRes] = useState<Record<string, CheckResult | 'busy'>>({});
  const [name, setName] = useState('');
  const [err, setErr] = useState('');
  const listId = useId();

  const kindKeys = isOllama ? ['ollama'] : p.kinds.map((k) => k.key);
  const all = settings.data?.models ?? [];
  const saved = all.filter((m) => kindKeys.includes(m.kind));
  const targets: ModelSetting[] = isOllama
    ? saved
    : saved.length
      ? saved
      : p.kinds.filter((k) => k.nameOptional !== false).map((k) => ({ id: k.key, label: k.label, kind: k.key, name: '' }));
  if (!isOllama && !targets.length && !settings.isPending) return null;

  const run = async (m: ModelSetting) => {
    setRes((r) => ({ ...r, [m.id]: 'busy' }));
    const r = await api.checkModel(m).catch((e: Error): CheckResult => ({ ok: false, message: e.message }));
    setRes((x) => ({ ...x, [m.id]: r }));
  };
  const saveModels = async (next: ModelSetting[]) => {
    setErr('');
    try {
      await api.saveSettings({ models: next, defaultModelId: settings.data!.defaultModelId });
      await qc.invalidateQueries({ queryKey: ['settings'] });
      await qc.invalidateQueries({ queryKey: ['state'] });
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const add = async (e: FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    if (!n || !settings.data) return;
    if (saved.some((m) => m.name === n)) {
      setErr(`${n} は追加済みです`);
      return;
    }
    await saveModels([...all, { id: `ollama-${n}`, label: `Ollama: ${n}`, kind: 'ollama', name: n }]);
    setName('');
  };

  return (
    <div className="provider-block">
      <h4 className="provider-block-title">モデル</h4>
      {settings.isPending ? (
        <div className="model-list">
          <div className="model-row">
            <span className="skeleton" style={{ width: '40%' }} />
          </div>
        </div>
      ) : targets.length ? (
        <div className="model-list">
          {targets.map((m) => {
            const r = res[m.id];
            return (
              <div key={m.id} className="model-row">
                <div className="model-row-main">
                  <div className="model-row-name">
                    <span>{m.label}</span>
                    <code className="model-id">{m.name || 'デフォルト'}</code>
                  </div>
                  {r && r !== 'busy' && <p className={cx('model-msg', r.ok ? 'ok' : 'err')}>{r.message}</p>}
                </div>
                <div className="model-row-side">
                  {r === 'busy' ? (
                    <span className="badge badge-neutral">
                      <Loader2 className="spin" size={12} />
                      確認中…
                    </span>
                  ) : r ? (
                    <span className={cx('badge', r.ok ? 'badge-ok' : 'badge-err')}>
                      {r.ok ? <CircleCheck size={12} /> : <CircleAlert size={12} />}
                      {r.ok ? '正常' : 'エラー'}
                    </span>
                  ) : null}
                  <button type="button" className="btn btn-secondary btn-sm" disabled={r === 'busy'} onClick={() => void run(m)}>
                    接続テスト
                  </button>
                  {isOllama && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon btn-sm"
                      aria-label={`${m.name} を削除`}
                      title="削除"
                      onClick={() => void saveModels(all.filter((x) => x.id !== m.id))}
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <p className="provider-empty">モデルはまだありません。</p>
      )}
      {isOllama && (
        <form className="model-add" onSubmit={(e) => void add(e)}>
          <div className="field-row">
            <input
              className="input mono"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setErr('');
              }}
              list={listId}
              placeholder="例: kimi-k3:cloud"
              aria-label="追加するモデル名"
              autoComplete="off"
            />
            <datalist id={listId}>
              {(found.data?.models ?? []).map((m) => (
                <option key={m.name} value={m.name} />
              ))}
            </datalist>
            <button type="submit" className="btn btn-secondary" disabled={!name.trim() || !settings.data}>
              <Plus size={14} />
              追加
            </button>
          </div>
          <span className="hint">クラウドのモデル（〜:cloud）は pull しなくても使えます。</span>
        </form>
      )}
      {err && (
        <p className="form-error">
          <CircleAlert size={14} />
          {err}
        </p>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- デバイスへの同期 */

function DeviceSync({ plugin: p }: { plugin: PluginInfo }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [results, setResults] = useState<[string, string][] | null>(null);
  const sync = async () => {
    setBusy(true);
    setErr('');
    setResults(null);
    try {
      setResults(Object.entries(await api.prepareDevices(p.id)));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="provider-block">
      <div className="provider-row">
        <div className="provider-row-main">
          <h4 className="provider-block-title">デバイス</h4>
          <p className="provider-row-desc">追加したデバイスに、使用中のアカウントのログイン情報を同期します。</p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void sync()}>
          {busy ? <Loader2 className="spin" size={14} /> : <RefreshCw size={14} />}
          {busy ? '同期中…' : 'ログイン情報を同期'}
        </button>
      </div>
      {results &&
        (results.length ? (
          <ul className="result-list">
            {results.map(([d, m]) => {
              const ok = m === '同期しました';
              return (
                <li key={d} className={ok ? 'ok' : 'err'}>
                  {ok ? <CircleCheck size={14} /> : <CircleAlert size={14} />}
                  <span>
                    <strong>{d}</strong>: {m}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="hint">同期するデバイスがありません。</p>
        ))}
      {err && (
        <p className="form-error">
          <CircleAlert size={14} />
          同期できませんでした: {err}
        </p>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- アカウント */

/**
 * 複数のアカウント。使うアカウントを選ぶだけで切り替わり、再ログインはしない。
 * 切り替えは次に動くセッションから効く。アカウントごとの使用量も並べる
 */
function Accounts({ plugin: p, onDone }: { plugin: PluginInfo; onDone: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState('');
  // ログインの流れを出しているアカウント（new はアカウントの追加）
  const [loginFor, setLoginFor] = useState<string | null>(null);
  const act = async (key: string, fn: () => Promise<unknown>, what: string) => {
    setBusy(key);
    setErr('');
    try {
      await fn();
      onDone();
    } catch (e) {
      setErr(`${what}できませんでした: ${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  };
  const accounts = p.accounts ?? [];
  return (
    <div className="provider-block">
      <div className="provider-row">
        <div className="provider-row-main">
          <h4 className="provider-block-title">アカウント</h4>
          {accounts.length > 1 && <p className="provider-row-desc">選んだアカウントは、次に開始するセッションから使われます。</p>}
        </div>
        {p.login?.start && loginFor !== 'new' && (
          <button type="button" className={cx('btn btn-sm', accounts.length ? 'btn-secondary' : 'btn-primary')} onClick={() => setLoginFor('new')}>
            <Plus size={14} />
            アカウントを追加
          </button>
        )}
      </div>
      {loginFor === 'new' && <LoginFlow plugin={p} title="アカウントを追加" onDone={onDone} onClose={() => setLoginFor(null)} />}
      {accounts.length ? (
        <div className="account-list" role="radiogroup" aria-label={`${p.label} で使用するアカウント`}>
          {accounts.map((a) => (
            <AccountRow
              key={a.id}
              plugin={p}
              account={a}
              busy={busy}
              onAct={act}
              loginOpen={loginFor === a.id}
              onLogin={(open) => setLoginFor(open ? a.id : null)}
              onDone={onDone}
            />
          ))}
        </div>
      ) : (
        loginFor !== 'new' && <p className="provider-empty">アカウントはまだありません。ログインして追加してください。</p>
      )}
      {err && <ErrorCallout>{err}</ErrorCallout>}
    </div>
  );
}

function AccountRow({
  plugin: p,
  account: a,
  busy,
  onAct,
  loginOpen,
  onLogin,
  onDone,
}: {
  plugin: PluginInfo;
  account: AccountInfo;
  busy: string | null;
  onAct: (key: string, fn: () => Promise<unknown>, what: string) => Promise<void>;
  loginOpen: boolean;
  onLogin: (open: boolean) => void;
  onDone: () => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [label, setLabel] = useState(a.label);
  // トークンのアカウントはトークンを貼り直す（ここでは再ログインしない）
  const canRelogin = a.kindLabel !== 'トークン' && !!p.login?.start;
  const rename = async (e: FormEvent) => {
    e.preventDefault();
    await onAct(`rename-${a.id}`, () => api.renameAccount(p.id, a.id, label), '名前を変更');
    setRenaming(false);
  };
  const remove = async () => {
    if (
      await confirmDialog({
        title: `アカウント「${a.label}」を削除しますか？`,
        body: 'このアカウントのログイン情報も削除されます。',
        confirmLabel: '削除',
        danger: true,
      })
    )
      void onAct(`remove-${a.id}`, () => api.removeAccount(p.id, a.id), '削除');
  };
  return (
    <div className={cx('account', a.active && 'active')}>
      <div className="account-top">
        {renaming ? (
          <form className="account-rename" onSubmit={(e) => void rename(e)}>
            <input
              className="input input-sm"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setRenaming(false);
                  setLabel(a.label);
                }
              }}
              aria-label="アカウント名"
              autoFocus
            />
            <button type="submit" className="btn btn-primary btn-sm" disabled={!!busy}>
              保存
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setRenaming(false);
                setLabel(a.label);
              }}
            >
              キャンセル
            </button>
          </form>
        ) : (
          <>
            <label className="account-pick">
              <input
                type="radio"
                name={`account-${p.id}`}
                checked={a.active}
                disabled={!!busy}
                onChange={() => void onAct(`use-${a.id}`, () => api.activateAccount(p.id, a.id), '切り替え')}
              />
              <span className="account-name">{a.label}</span>
            </label>
            {busy === `use-${a.id}` && <Loader2 className="spin muted" size={14} />}
            <span className="spacer" />
            <div className="account-actions">
              <button
                type="button"
                className="btn btn-ghost btn-icon btn-sm"
                aria-label="使用量を更新"
                title="使用量を更新"
                disabled={!!busy}
                onClick={() => void onAct(`usage-${a.id}`, () => api.refreshAccountUsage(p.id, a.id), '使用量を更新')}
              >
                {busy === `usage-${a.id}` ? <Loader2 className="spin" size={14} /> : <RefreshCw size={14} />}
              </button>
              <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="名前を変更" title="名前を変更" disabled={!!busy} onClick={() => setRenaming(true)}>
                <Pencil size={14} />
              </button>
              <button type="button" className="btn btn-ghost btn-icon btn-sm danger-icon" aria-label="削除" title="削除" disabled={!!busy} onClick={() => void remove()}>
                {busy === `remove-${a.id}` ? <Loader2 className="spin" size={14} /> : <Trash2 size={14} />}
              </button>
            </div>
          </>
        )}
      </div>
      <div className="account-body">
        <div className="account-meta">
          {a.active && <span className="badge badge-accent">使用中</span>}
          <span className="badge badge-neutral">{a.kindLabel}</span>
          {a.detail && <span>{a.detail}</span>}
          {canRelogin && !loginOpen && (
            <button type="button" className="btn-link" onClick={() => onLogin(true)}>
              再ログイン
            </button>
          )}
        </div>
        <AccountUsage account={a} />
        {loginOpen && <LoginFlow plugin={p} account={a.id} title={`${a.label} に再ログイン`} onDone={onDone} onClose={() => onLogin(false)} />}
      </div>
    </div>
  );
}

/** アカウントの使用量（最後に取得できた値） */
function AccountUsage({ account: a }: { account: AccountInfo }) {
  const windows = ([['5時間', a.usage?.session], ['週', a.usage?.week]] as [string, UsageWindow | undefined][]).flatMap(([fallback, w]) =>
    w ? [{ ...w, name: usageWindowLabel(w.label ?? fallback), percent: Math.max(0, Math.min(100, w.percent)) }] : [],
  );
  if (!windows.length)
    return (
      <p className={cx('account-usage-note', a.usageError && 'warn')}>
        {a.usageError ? (
          <>
            <CircleAlert size={13} />
            使用量を取得できませんでした: {a.usageError}
          </>
        ) : (
          '使用量はまだ取得していません'
        )}
      </p>
    );
  return (
    <>
      <div className="usage-meters">
        {windows.map((w) => (
          <div key={w.name} className="usage-meter">
            <div className="usage-meter-line">
              <span>{w.name}</span>
              <strong className={cx('num', usageLevel(w.percent))}>{w.percent}%</strong>
            </div>
            <div className={cx('meter', usageLevel(w.percent))} role="meter" aria-valuenow={w.percent} aria-valuemin={0} aria-valuemax={100} aria-label={`${w.name}の使用量`}>
              <span style={{ width: `${w.percent}%` }} />
            </div>
            {w.resetsAt && w.resetsAt !== '?' && <div className="usage-meter-reset">リセット: {w.resetsAt}</div>}
          </div>
        ))}
      </div>
      {(a.usage?.at || a.usageError) && (
        <p className={cx('account-usage-note', a.usageError && 'warn')}>
          {a.usageError ? (
            <>
              <CircleAlert size={13} />
              使用量を更新できませんでした: {a.usageError}
            </>
          ) : (
            `更新: ${ago(a.usage!.at)}`
          )}
        </p>
      )}
    </>
  );
}
