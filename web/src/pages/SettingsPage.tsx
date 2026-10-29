import type { AppState } from '../../../shared/types.ts';
import { PluginsSection } from './PluginsPage.tsx';
import { WorkDefaultSection } from './WorkDefaultSection.tsx';
import { DevicesSection } from './DevicesPage.tsx';
import { RestartSection } from './RestartSection.tsx';

export function SettingsPage({ state, online }: { state: AppState; online: boolean }) {
  return (
    <div className="page settings">
      <PluginsSection />
      <WorkDefaultSection state={state} />
      <DevicesSection state={state} />
      <RestartSection state={state} online={online} />
    </div>
  );
}