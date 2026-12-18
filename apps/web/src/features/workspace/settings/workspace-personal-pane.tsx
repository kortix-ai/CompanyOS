'use client';

import { DESKTOP_DOWNLOAD_URL, openExternalRoute } from '@kortix/ui/internal/lib/desktop';
import { lazy, Suspense, useMemo } from 'react';

import { railGroups, railItemForTab } from '@kortix/ui/customize/settings/rail';
import { SettingsRailCopyProvider, type SettingsRailChromeCopy } from '@kortix/ui/customize/settings/rail-copy-context';
import type { SettingsTab } from '@kortix/ui/customize/settings/settings-tabs';

import { SettingsRowsSkeleton } from '@kortix/ui/customize/shared/capability-skeleton';
import { SkeletonText } from '@kortix/ui/skeleton';

import { useTranslations as useI18nTranslations } from '@/i18n/use-translations';
import { SettingsTabPane } from './settings-panel-body';
import { AppearanceBeforeDensityContext } from './tabs/appearance-slot';

/** The Preferences rows (Language, Reduce motion) under Appearance: one chunk, loaded with the page. */
const PreferencesRows = lazy(() =>
  import('./tabs/preferences-tab').then((m) => ({ default: () => <m.PreferencesTab embedded /> })),
);

/**
 * One Preferences pane on the settings page: the Personal
 * rows of `/workspaces/<id>/settings/<section>`. It mounts the overlay's own
 * pane (`SettingsTabPane`), with the overlay's translated rail copy, so a
 * pane's heading, description and Docs button read as they do in the overlay.
 * The page title comes from the rail row (`SettingsPageTitleProvider`).
 */
export function WorkspacePersonalPane({
  projectId,
  accountId,
  tab,
}: {
  projectId: string;
  accountId: string | undefined;
  tab: SettingsTab;
}) {
  const tApps = useI18nTranslations('appsModal');
  const tSettingsRail = useI18nTranslations('settings.rail');
  const translate = useMemo(() => (key: string) => tSettingsRail(key as never), [tSettingsRail]);
  const groups = useMemo(() => railGroups(translate), [translate]);
  const chrome = useMemo<SettingsRailChromeCopy>(
    () => ({
      settings: tSettingsRail('settings'),
      backToApp: tSettingsRail('backToApp'),
      close: tSettingsRail('close'),
      docs: tSettingsRail('docs'),
      search: tSettingsRail('search'),
      searchNoResults: tSettingsRail('searchNoResults'),
      hideSidebar: tSettingsRail('hideSidebar'),
      showSidebar: tSettingsRail('showSidebar'),
    }),
    [tSettingsRail],
  );
  const item = railItemForTab(tab, translate);
  if (!item) return null;
  return (
    <SettingsRailCopyProvider groups={groups} chrome={chrome}>
      {/* Appearance carries the Preferences rows (Language, Reduce motion) above
          Conversation density: the settings page has no Preferences row, and no
          keyboard shortcuts. */}
      <AppearanceBeforeDensityContext.Provider
        value={
          tab === 'appearance' ? (
            <Suspense
              fallback={
                // The rows' frame: their heading, then three keyline rows.
                <div className="space-y-3" aria-hidden>
                  <SkeletonText className="text-sm" barClassName="w-36" />
                  <SettingsRowsSkeleton rows={3} />
                </div>
              }
            >
              <PreferencesRows />
            </Suspense>
          ) : null
        }
      >
        <SettingsTabPane item={item} projectId={projectId} accountId={accountId} />
        {tab === 'chrome' || tab === 'computer' ? (
          <a
            href={DESKTOP_DOWNLOAD_URL}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => {
              if (openExternalRoute(DESKTOP_DOWNLOAD_URL)) event.preventDefault();
            }}
            className="text-muted-foreground hover:text-foreground mt-4 inline-flex text-sm underline underline-offset-4"
          >
            {tApps('allDownloads')}
          </a>
        ) : null}
      </AppearanceBeforeDensityContext.Provider>
    </SettingsRailCopyProvider>
  );
}
