import type { AppState } from '../../../shared/types.ts';
import { PluginsSection } from './PluginsPage.tsx';
import { WorkDefaultSection } from './WorkDefaultSection.tsx';
import { PhotosSection } from './PhotosSection.tsx';
import { DevicesSection } from './DevicesPage.tsx';

export function SettingsPage({ state }: { state: AppState }) {
  return (
    <div className="page settings">
      <PluginsSection />
      <WorkDefaultSection state={state} />
      <PhotosSection />
      <DevicesSection state={state} />
    </div>
  );
}
