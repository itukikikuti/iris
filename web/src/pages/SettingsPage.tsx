import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Cpu, Phone, Power, Server, SlidersHorizontal } from 'lucide-react';
import type { AppState } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { cx, loadPref, savePref } from '../util.ts';
import { PluginsSection } from './PluginsPage.tsx';
import { WorkDefaultSection } from './WorkDefaultSection.tsx';
import { DevicesSection } from './DevicesPage.tsx';
import { RestartSection } from './RestartSection.tsx';
import { CallSection } from './settings/CallSection.tsx';

type SectionId = 'providers' | 'defaults' | 'call' | 'devices' | 'system';

const SECTIONS: { id: SectionId; label: string; icon: ReactNode }[] = [
  { id: 'providers', label: 'プロバイダー', icon: <Cpu size={18} /> },
  { id: 'defaults', label: '新規セッション', icon: <SlidersHorizontal size={18} /> },
  { id: 'call', label: '音声通話', icon: <Phone size={18} /> },
  { id: 'devices', label: 'デバイス', icon: <Server size={18} /> },
  { id: 'system', label: 'システム', icon: <Power size={18} /> },
];

const isSection = (v: string): v is SectionId => SECTIONS.some((s) => s.id === v);

export function SettingsPage({ state, online }: { state: AppState; online: boolean }) {
  const [section, setSection] = useState<SectionId>(() => {
    const saved = loadPref('settings-section');
    return isSection(saved) ? saved : 'providers';
  });
  const plugins = useQuery({ queryKey: ['plugins'], queryFn: api.plugins });
  const navRef = useRef<HTMLElement>(null);

  // スマホの横スクロールタブで、選択中のタブが見えるようにする（縦にはスクロールしない）
  useEffect(() => {
    const nav = navRef.current;
    const item = nav?.querySelector<HTMLElement>('.settings-nav-item.active');
    if (!nav || !item || nav.scrollWidth <= nav.clientWidth) return;
    const left = item.offsetLeft - nav.offsetLeft;
    if (left < nav.scrollLeft || left + item.offsetWidth > nav.scrollLeft + nav.clientWidth) nav.scrollTo({ left: Math.max(0, left - 16) });
  }, [section]);

  const pick = (id: SectionId) => {
    setSection(id);
    savePref('settings-section', id);
    window.scrollTo(0, 0);
  };

  // ナビに出す「要対応」の印
  const providerIssue = (plugins.data ?? []).some((p) => p.enabled && p.login && !p.login.optional && !p.loggedIn);
  const deviceIssue = state.devices.some((d) => !d.builtin && d.check && !d.check.ok);
  const marks: Record<SectionId, { cls: string; label: string } | null> = {
    providers: providerIssue ? { cls: 'warn', label: '未ログインのプロバイダーがあります' } : null,
    defaults: null,
    call: null,
    devices: deviceIssue ? { cls: 'err', label: '接続エラーのデバイスがあります' } : null,
    system: state.restart ? { cls: 'info', label: '再起動待ち' } : null,
  };

  return (
    <div className="settings-page">
      <h1 className="page-title">設定</h1>
      <div className="settings-layout">
        <nav ref={navRef} className="settings-nav" aria-label="設定の項目">
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              className={cx('settings-nav-item', section === s.id && 'active')}
              aria-current={section === s.id ? 'page' : undefined}
              onClick={() => pick(s.id)}
            >
              {s.icon}
              <span>{s.label}</span>
              {marks[s.id] && (
                <span className={cx('settings-nav-mark', marks[s.id]!.cls)} title={marks[s.id]!.label}>
                  <span className="sr-only">{marks[s.id]!.label}</span>
                </span>
              )}
            </button>
          ))}
        </nav>
        <div className="settings-body">
          {section === 'providers' && <PluginsSection />}
          {section === 'defaults' && <WorkDefaultSection state={state} />}
          {section === 'call' && <CallSection />}
          {section === 'devices' && <DevicesSection state={state} />}
          {section === 'system' && <RestartSection state={state} online={online} />}
        </div>
      </div>
    </div>
  );
}
