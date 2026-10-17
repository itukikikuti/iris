import type { AppState } from '../../../shared/types.ts';
import { PluginsSection } from './PluginsPage.tsx';
import { DevicesSection } from './DevicesPage.tsx';

export function SettingsPage({ state }: { state: AppState }) {
  return (
    <div className="page settings">
      <PluginsSection />
      <DevicesSection state={state} />
    </div>
  );
}
