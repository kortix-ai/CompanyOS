import type { ReactNode } from 'react';

import { SimpleSettingsLayout } from './simple-settings-layout';

type SettingsLayoutProps = { children: ReactNode; params: Promise<{ id: string }> };

/** Keep the settings dashboard mounted across section switches. */
export default async function WorkspaceSettingsRouteLayout({ children, params }: SettingsLayoutProps) {
  const { id } = await params;
  return <SimpleSettingsLayout projectId={id}>{children}</SimpleSettingsLayout>;
}
