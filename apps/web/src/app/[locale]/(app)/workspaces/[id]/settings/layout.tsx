import type { ReactNode } from 'react';

import { SimpleSettingsLayout } from './simple-settings-layout';

type SettingsLayoutProps = { children: ReactNode; params: Promise<{ id: string }> };

/**
 * `/workspaces/[id]/settings/**`. With `simple_workspace` on, the one
 * settings page, kept mounted across section switches; with it off, the
 * pages below run as before (`/settings` moves to `/admin/general`,
 * `/settings/<tab>` opens the Preferences overlay).
 */
export default async function WorkspaceSettingsRouteLayout({ children, params }: SettingsLayoutProps) {
  const { id } = await params;
  return <SimpleSettingsLayout projectId={id}>{children}</SimpleSettingsLayout>;
}
