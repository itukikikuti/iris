import { useCallback, useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleAlert, CircleCheck, Loader2, Pencil, Plus, Puzzle, RefreshCw, Trash2 } from 'lucide-react';
import type { AccountInfo, CheckResult, ModelSetting, PluginInfo, UsageWindow } from '../../../shared/types.ts';
import { api, type LoginState } from '../api.ts';
import { cx } from '../util.ts';

/** プラグイン（頭）。入れてログインすると、そのプラグインのモデルでメインやセッションが動く */
export function PluginsSection() {
  const plugins = useQuery({ queryKey: ['plugins'], queryFn: api.plugins });
  return (
    <div className="plugins">
      <h2>プラグイン</h2>
      <p className="muted small">
        作ったセッションを、実際に考えて動かす「頭」。入れてログインすると、設定でそのプラグインのモデルを選べるようになる。メインはいつも Claude で動く。
      </p>
      {plugins.error && <div className="error-box">{(plugins.error as Error).message}</div>}
      {plugins.data?.map((p) => <PluginCard key={p.id} plugin={p} />)}
    </div>
  );
}

function PluginCard({ plugin: p }: { plugin: PluginInfo }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const refresh = useCallback(() => void qc.invalidateQueries({ queryKey: ['plugins'] }), [qc]);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setErr('');
    setNote('');
    try {
      await fn();
      refresh();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={cx('card plugin', !p.enabled && 'off')}>
      <div className="device-head">
        <Puzzle size={16} />
        <strong>{p.label}</strong>
        <code className="muted small">{p.id}</code>
        <span className="muted small">モデルの種類: {p.kinds.map((k) => k.label).join('・')}</span>
        <span className="spacer" />
        <button type="button" className={cx(!p.enabled && 'primary')} disabled={busy} onClick={() => void act(() => api.setPlugin(p.id, !p.enabled))}>
          {p.enabled ? '外す' : '入れる'}
        </button>
      </div>
      {p.enabled && (
        <>
          <div className={cx('check', p.loggedIn ? 'ok' : 'ng')}>
            {p.loggedIn ? <CircleCheck size={13} /> : <CircleAlert size={13} />}{' '}
            {!p.login
              ? 'ログインは要らない'
              : p.login.optional
                ? 'ログインしなくても動く（使うプロバイダーによってはキーが要る）'
                : p.accounts
                  ? p.accounts.length
                    ? `アカウント ${p.accounts.length}件・使うのは「${p.accounts.find((a) => a.active)?.label ?? ''}」${p.loggedIn ? '' : '（ログインし直しが要る）'}`
                    : 'まだアカウントが無い（ログインして足す）'
                  : p.loggedIn
                    ? 'ログインしてある'
                    : 'まだログインしていない'}
          </div>
          {p.accounts ? <Accounts plugin={p} onDone={refresh} /> : p.login?.start && <PluginLogin plugin={p} onDone={refresh} />}
          {p.login?.secret && <SecretField plugin={p} onDone={refresh} />}
          {p.settings.length > 0 && <PluginSettings plugin={p} onDone={refresh} />}
          {p.id === 'ollama' && <OllamaModels />}
          <ModelCheck plugin={p} />
          {p.device && p.loggedIn && (
            <div className="field-row">
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    const r = await api.prepareDevices(p.id);
                    const lines = Object.entries(r).map(([d, m]) => `${d}: ${m}`);
                    setNote(lines.length ? lines.join('\n') : '登録してある機器が無い');
                  })
                }
              >
                {busy && <Loader2 className="spin" size={13} />} 登録してある機器にログインを配り直す
              </button>
            </div>
          )}
          {note && <pre className="check ok login-error">{note}</pre>}
        </>
      )}
      {err && <div className="form-error">{err}</div>}
    </div>
  );
}

/**
 * ログインの流れ。プラグインによって2通り:
 *   needsCode … URL を開いて許可し、出たコードをここに貼る（Claude）
 *   それ以外  … URL を開き、ここに出たコードをその先で入れる。許可されたら自分で終わる（Codex）
 */
function PluginLogin({ plugin: p, onDone, account, startLabel }: { plugin: PluginInfo; onDone: () => void; account?: string; startLabel?: string }) {
  const [state, setState] = useState<LoginState>({ status: 'idle' });
  const [code, setCode] = useState('');
  const [err, setErr] = useState('');
  const active = state.status === 'starting' || state.status === 'waiting' || state.status === 'checking';
  const needsCode = !!p.login?.needsCode;

  // 動いている間は様子を見に行く（許可されるのを・コードを確かめ終わるのを待つ）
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

  const run = async (fn: () => Promise<LoginState>) => {
    setErr('');
    try {
      setState(await fn());
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  return (
    <div className="login">
      {!active && (
        <button type="button" className={cx(!p.loggedIn && 'primary')} onClick={() => void run(() => api.loginStart(p.id, account))}>
          {startLabel ?? (p.loggedIn ? 'ログインし直す' : `${p.label} にログインする`)}
        </button>
      )}
      {state.status === 'starting' && (
        <span className="check busy">
          <Loader2 className="spin" size={13} /> {state.message}
        </span>
      )}
      {(state.status === 'waiting' || state.status === 'checking') && state.url && (
        <>
          <p className="small">
            1. <a href={state.url} target="_blank" rel="noreferrer">この URL を開いて</a>、アカウントで入る
          </p>
          {needsCode ? (
            <>
              <p className="small">2. 許可したあとに出たコードを貼る</p>
              <div className="field-row">
                <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="コード" autoComplete="off" />
                <button
                  type="button"
                  className="primary"
                  disabled={!code.trim() || state.status === 'checking'}
                  onClick={() => void run(() => api.loginCode(p.id, code)).then(() => setCode(''))}
                >
                  {state.status === 'checking' ? <Loader2 className="spin" size={13} /> : '送る'}
                </button>
              </div>
            </>
          ) : (
            <>
              {state.code && (
                <p className="small">
                  2. このコードを入れて許可する：<code className="login-code">{state.code}</code>
                </p>
              )}
              <span className="check busy">
                <Loader2 className="spin" size={13} /> 許可されるのを待っている…
              </span>
            </>
          )}
          <div className="field-row">
            <button type="button" onClick={() => void run(() => api.loginCancel(p.id))}>
              やめる
            </button>
          </div>
        </>
      )}
      {state.status === 'done' && (
        <span className="check ok">
          <CircleCheck size={13} /> {state.message}
        </span>
      )}
      {state.status === 'error' && <pre className="check ng login-error">{state.message}</pre>}
      {err && <span className="check ng">{err}</span>}
    </div>
  );
}

/** 手でトークンなどを貼る（書くだけ。中身は画面に戻らない） */
function SecretField({ plugin: p, onDone }: { plugin: PluginInfo; onDone: () => void }) {
  const [value, setValue] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async (v: string) => {
    setBusy(true);
    setErr('');
    try {
      await api.setSecret(p.id, v);
      setValue('');
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const s = p.login!.secret!;
  const body = (
    <>
      <div className="field-row">
        <input type="password" value={value} onChange={(e) => setValue(e.target.value)} placeholder={s.placeholder} autoComplete="off" />
        <button type="button" className="primary" disabled={!value.trim() || busy} onClick={() => void save(value)}>
          登録する
        </button>
        {p.loggedIn && !p.login?.optional && (
          <button type="button" disabled={busy} onClick={() => confirm('ログインを消す？') && void save('')}>
            消す
          </button>
        )}
      </div>
      {s.help && <span className="muted small">{s.help}</span>}
      {err && <span className="check ng">{err}</span>}
    </>
  );
  // 画面からログインできるプラグインでは、貼る欄は畳んでおく
  return p.login?.start ? (
    <details>
      <summary className="muted small">{s.label}</summary>
      {body}
    </details>
  ) : (
    <div className="plugin-secret">
      <div className="small">{s.label}</div>
      {body}
    </div>
  );
}

/** プラグインの設定（Ollama の場所など）。空にすると既定の値 */
function PluginSettings({ plugin: p, onDone }: { plugin: PluginInfo; onDone: () => void }) {
  const [values, setValues] = useState<Record<string, string>>(p.values);
  const [state, setState] = useState<'idle' | 'busy' | 'saved'>('idle');
  const [err, setErr] = useState('');
  // 一覧を取り直すたびに p.values は別のものになる。中身が変わったときだけ入れ直す（書きかけを、ほかの操作で消さない）
  const saved = JSON.stringify(p.values);
  useEffect(() => setValues(JSON.parse(saved)), [saved]);
  const save = async () => {
    setState('busy');
    setErr('');
    try {
      await api.savePluginSettings(p.id, values);
      setState('saved');
      onDone();
    } catch (e) {
      setErr((e as Error).message);
      setState('idle');
    }
  };
  return (
    <div className="plugin-settings">
      {p.settings.map((f) => (
        <label key={f.key} className="field">
          <span>{f.label}</span>
          <input
            value={values[f.key] ?? ''}
            placeholder={f.placeholder ?? f.default}
            onChange={(e) => {
              setValues({ ...values, [f.key]: e.target.value });
              setState('idle');
            }}
          />
          {f.help && <span className="muted small">{f.help}</span>}
        </label>
      ))}
      <div className="field-row">
        <button type="button" disabled={state === 'busy'} onClick={() => void save()}>
          {state === 'busy' && <Loader2 className="spin" size={13} />} 設定を保存する
        </button>
        {state === 'saved' && <span className="check ok">保存した</span>}
      </div>
      {err && <div className="form-error">{err}</div>}
    </div>
  );
}

/** 使う Ollama のモデル（種類 ollama）。名前を入れて足す。足したモデルは Claude を使うセッションのモデル選択に出る */
function OllamaModels() {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings });
  const found = useQuery({ queryKey: ['ollama-models'], queryFn: () => api.listModels('ollama'), staleTime: 30_000, retry: false });
  const [name, setName] = useState('');
  const [err, setErr] = useState('');
  const models = settings.data?.models ?? [];
  const mine = models.filter((m) => m.kind === 'ollama');
  const save = async (next: ModelSetting[]) => {
    setErr('');
    try {
      await api.saveSettings({ models: next, defaultModelId: settings.data!.defaultModelId });
      await qc.invalidateQueries({ queryKey: ['settings'] });
      await qc.invalidateQueries({ queryKey: ['state'] });
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const add = async () => {
    const n = name.trim();
    if (!n || mine.some((m) => m.name === n)) return;
    await save([...models, { id: `ollama-${n}`, label: `Ollama: ${n}`, kind: 'ollama', name: n }]);
    setName('');
  };
  return (
    <div className="plugin-models">
      <p className="small">使うモデル（クラウドのモデルは pull しなくても使える）</p>
      {mine.map((m) => (
        <div key={m.id} className="field-row">
          <code>{m.name}</code>
          <button type="button" onClick={() => void save(models.filter((x) => x.id !== m.id))}>外す</button>
        </div>
      ))}
      <div className="field-row">
        <input value={name} onChange={(e) => setName(e.target.value)} list="ollama-model-names" placeholder="モデル名（例: kimi-k3:cloud）" autoComplete="off" />
        <datalist id="ollama-model-names">
          {(found.data?.models ?? []).map((m) => <option key={m.name} value={m.name} />)}
        </datalist>
        <button type="button" className="primary" disabled={!name.trim() || !settings.data} onClick={() => void add()}>足す</button>
      </div>
      {err && <span className="check ng">{err}</span>}
    </div>
  );
}

/** このプラグインのモデルが動くかの確認。設定に保存してあるモデル（無ければ既定）を確かめる */
function ModelCheck({ plugin: p }: { plugin: PluginInfo }) {
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings });
  const [res, setRes] = useState<Record<string, CheckResult | 'busy'>>({});
  const kindKeys = p.id === 'ollama' ? ['ollama'] : p.kinds.map((k) => k.key);
  const saved = (settings.data?.models ?? []).filter((m) => kindKeys.includes(m.kind));
  const targets: ModelSetting[] = saved.length
    ? saved
    : p.kinds.filter((k) => k.nameOptional !== false).map((k) => ({ id: k.key, label: k.label, kind: k.key, name: '' }));
  const run = async (m: ModelSetting) => {
    setRes((r) => ({ ...r, [m.id]: 'busy' }));
    const r = await api.checkModel(m).catch((e: Error): CheckResult => ({ ok: false, message: e.message }));
    setRes((x) => ({ ...x, [m.id]: r }));
  };
  return (
    <>
      {targets.map((m) => {
        const r = res[m.id];
        return (
          <div key={m.id} className="field-row">
            <button type="button" disabled={r === 'busy'} onClick={() => void run(m)}>
              {m.label}{m.name ? `（${m.name}）` : ''} を確かめる
            </button>
            {r === 'busy' && <span className="check busy"><Loader2 className="spin" size={13} /> 確かめています…</span>}
            {r && r !== 'busy' && (
              <span className={cx('check', r.ok ? 'ok' : 'ng')}>
                {r.ok ? <CircleCheck size={13} /> : <CircleAlert size={13} />} {r.message}
              </span>
            )}
          </div>
        );
      })}
    </>
  );
}

/**
 * 複数のアカウント（Orca と同じ形）。使うアカウントを選ぶだけで切り替わり、ログインし直さない。
 * 切り替えは次に動くセッションから効く。アカウントごとの使用量も並べる
 */
function Accounts({ plugin: p, onDone }: { plugin: PluginInfo; onDone: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState('');
  // ログインし直しの流れを出しているアカウント（new はアカウントを足す）
  const [loginFor, setLoginFor] = useState<string | null>(null);
  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setErr('');
    try {
      await fn();
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const accounts = p.accounts ?? [];
  return (
    <div className="accounts">
      {accounts.map((a) => (
        <div key={a.id} className={cx('account-row', a.active && 'active')}>
          <div className="account-head">
            <label className="radio" title="使うアカウント（次に動くセッションから）">
              <input type="radio" name={`account-${p.id}`} checked={a.active} disabled={!!busy} onChange={() => void act(`use-${a.id}`, () => api.activateAccount(p.id, a.id))} />
              <strong>{a.label}</strong>
            </label>
            <span className="muted small">
              {a.kindLabel}
              {a.detail ? `・${a.detail}` : ''}
              {a.active ? '・使っている' : ''}
            </span>
            <span className="spacer" />
            <button type="button" className="icon-btn" title="使用量を取り直す" disabled={!!busy} onClick={() => void act(`usage-${a.id}`, () => api.refreshAccountUsage(p.id, a.id))}>
              {busy === `usage-${a.id}` ? <Loader2 className="spin" size={14} /> : <RefreshCw size={14} />}
            </button>
            <button
              type="button"
              className="icon-btn"
              title="名前を変える"
              disabled={!!busy}
              onClick={() => {
                const label = prompt('アカウントの名前', a.label);
                if (label !== null) void act(`rename-${a.id}`, () => api.renameAccount(p.id, a.id, label));
              }}
            >
              <Pencil size={14} />
            </button>
            <button
              type="button"
              className="icon-btn"
              title="消す（ログインも消える）"
              disabled={!!busy}
              onClick={() => confirm(`アカウント「${a.label}」を消す？（このアカウントのログインも消える）`) && void act(`remove-${a.id}`, () => api.removeAccount(p.id, a.id))}
            >
              <Trash2 size={14} />
            </button>
          </div>
          <AccountUsage account={a} />
          {/* トークンのアカウントは、トークンを貼り直す（ここではログインし直さない） */}
          {a.kindLabel !== 'トークン' &&
            p.login?.start &&
            (loginFor === a.id ? (
              <PluginLogin plugin={p} account={a.id} startLabel="ログインし直す" onDone={onDone} />
            ) : (
              <button type="button" className="link-btn small" onClick={() => setLoginFor(a.id)}>
                ログインし直す
              </button>
            ))}
        </div>
      ))}
      {p.login?.start &&
        (loginFor === 'new' ? (
          <PluginLogin plugin={p} startLabel={`${p.label} にログインして足す`} onDone={onDone} />
        ) : (
          <div className="add-row">
            <button type="button" className={cx(!accounts.length && 'primary')} onClick={() => setLoginFor('new')}>
              <Plus size={14} /> アカウントを足す
            </button>
          </div>
        ))}
      {err && <div className="form-error">{err}</div>}
    </div>
  );
}

/** アカウントの使用量（最後に覗けた値） */
function AccountUsage({ account: a }: { account: AccountInfo }) {
  const win = (fallback: string, w?: UsageWindow) =>
    w && (
      <span key={fallback} className={cx('usage-win', w.percent >= 90 && 'hot')} title={`${w.label ?? fallback}：${w.percent}% 使った（${w.resetsAt} に戻る）`}>
        <span className="usage-label">{w.label ?? fallback}</span>
        <span>{w.percent}%</span>
        <span className="usage-reset">（{w.resetsAt}）</span>
      </span>
    );
  if (a.usage?.session || a.usage?.week)
    return (
      <div className="usage account-usage">
        {win('5時間', a.usage.session)}
        {win('週', a.usage.week)}
        {a.usageError && <span className="muted small">（{a.usageError}）</span>}
      </div>
    );
  return a.usageError ? <div className="muted small">使用量: {a.usageError}</div> : <div className="muted small">使用量はまだ取れていない</div>;
}
