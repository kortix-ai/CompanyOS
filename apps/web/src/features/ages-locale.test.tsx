// The web pages' own ages follow the reader's language, as the shared
// components' do (`packages/ui/src/workspace/ages-locale.test.tsx`).
import { afterEach, describe, expect, mock, test } from 'bun:test';
import type { Artifact } from '@kortix/sdk';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';

import deMessages from '../../translations/de.json';
import enMessages from '../../translations/en.json';

const win = new Window({ url: 'http://localhost/workspaces/p1' });
const globals = globalThis as Record<string, unknown>;
Object.assign(globals, {
  IS_REACT_ACT_ENVIRONMENT: true, window: win, document: win.document, navigator: win.navigator, location: win.location,
  getComputedStyle: win.getComputedStyle.bind(win),
});
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && (!(key in globals) || key.endsWith('Event'))) globals[key] = Reflect.get(win, key);
}

// A tab's card, open without the one-second hover.
const hoverCard = await import('@kortix/ui/hover-card');
mock.module('@kortix/ui/hover-card', () => ({
  ...hoverCard,
  HoverCardContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { qk } = await import('@kortix/sdk/react');
const { TooltipProvider } = await import('@kortix/ui/tooltip');
const { NextIntlClientProvider, useTranslations } = await import('next-intl');
const { createRoot } = await import('react-dom/client');
const { AuditTab } = await import('@/components/iam/audit-tab');
const { AuditWebhooksCard } = await import('@/components/iam/audit-webhooks-card');
const { ScimCard } = await import('@/components/iam/scim-card');
const { TabLabel } = await import('./desktop-tabs/desktop-tab-label');
const { tabRoute } = await import('./desktop-tabs/tab-route');

/** Half a minute past the hour, so a slow run cannot reach the next unit. */
const HOURS_AGO = (hours: number) => new Date(Date.now() - hours * 3_600_000 - 30_000).toISOString();

const ARTIFACT: Artifact = {
  artifact_id: 'a1', project_id: 'p1', title: 'Plan', description: null, type: 'html', path: '/plan.html', entry: 'plan.html',
  visibility: 'project', shared_with_user_ids: [], pinned: false, created_by: { user_id: 'u1', name: 'Ada', email: null, avatar_url: null },
  created_by_session_id: null, can_manage: false, view_url: '', web_url: '', public_url: null, public_content_url: null,
  created_at: HOURS_AGO(3), updated_at: HOURS_AGO(3),
};

function ArtifactTab() {
  const t = useTranslations('desktopTabs');
  return <TabLabel route={tabRoute('/workspaces/p1/artifacts/a1', 'p1')} projectId="p1" pinned={false} preview={false} t={t} />;
}

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
});

async function textOf(node: ReactNode, locale: 'en' | 'de') {
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
  client.setQueryData(qk.project.artifact('p1', 'a1', 'current'), ARTIFACT);
  client.setQueryData(['scim-tokens', 'acc'], [{
    token_id: 't1', name: 'Okta', public_prefix: 'scim_x', status: 'active', created_at: HOURS_AGO(5),
    last_used_at: HOURS_AGO(3), expires_at: null, revoked_at: null,
  }]);
  client.setQueryData(['audit-webhooks', 'acc'], [{
    webhook_id: 'w1', name: 'SIEM', url: 'https://siem.example.test', enabled: true, action_prefix: null,
    last_delivered_at: HOURS_AGO(3), last_error_at: HOURS_AGO(5), last_error: 'timeout', created_at: HOURS_AGO(9), updated_at: HOURS_AGO(9),
  }]);
  // The audit key ends in the whole filter: a default reaches it by prefix.
  client.setQueryDefaults(['audit', 'acc'], { initialData: {
    pages: [{ events: [{ event_id: 'e1', action: 'project.created', occurred_at: HOURS_AGO(3) }], next_cursor: null }],
    pageParams: [undefined],
  } });
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root?.render(
    <NextIntlClientProvider locale={locale} timeZone="UTC" messages={locale === 'de' ? deMessages : enMessages}>
      <QueryClientProvider client={client}><TooltipProvider>{node}</TooltipProvider></QueryClientProvider>
    </NextIntlClientProvider>,
  ));
  const tokens = [...document.querySelectorAll<HTMLElement>('[aria-expanded="false"]')].find((el) => el.textContent?.startsWith('Bearer'));
  await act(async () => tokens?.click());
  return document.body.textContent;
}

describe('ages follow the reader language', () => {
  const surfaces: Array<[name: string, node: () => ReactNode, english: string, german: string]> = [
    ['artifact tab card', () => <ArtifactTab />, 'Updated 3 hours ago', 'Aktualisiert vor 3 Stunden'],
    ['audit log', () => <AuditTab accountId="acc" title="Audit" />, '3h ago', 'vor 3 Std.'],
    ['audit webhook delivery', () => <AuditWebhooksCard accountId="acc" canManage />, 'Last delivered 3h ago', 'Zuletzt ausgeliefert vor 3 Std.'],
    ['audit webhook error', () => <AuditWebhooksCard accountId="acc" canManage />, '5h ago: timeout', 'vor 5 Std.: timeout'],
    ['SCIM last sync', () => <ScimCard accountId="acc" canManage />, 'Last sync activity3h ago', 'Letzte Synchronisierungsaktivitätvor 3 Std.'],
    ['SCIM token use', () => <ScimCard accountId="acc" canManage />, 'Last used 3h ago', 'Zuletzt verwendet vor 3 Std.'],
    ['SCIM token creation', () => <ScimCard accountId="acc" canManage />, 'Created 5h ago', 'Erstellt vor 5 Std.'],
  ];
  test.each(surfaces)('German: %s', async (_name, node, _english, german) => {
    expect(await textOf(node(), 'de')).toContain(german);
  });
  test.each(surfaces)('English: %s', async (_name, node, english) => {
    expect(await textOf(node(), 'en')).toContain(english);
  });
});
