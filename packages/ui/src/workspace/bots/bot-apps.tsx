'use client';

import { type AdminConnector, type AgentGrantSet, type Bot, getWorkspaceDetail, listConnectors, setAgentScope } from '@kortix/sdk';
import { contract, qk, useProjectAccountId } from '@kortix/sdk/react';
import { MagnifyingGlassIcon } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import { useTranslations } from '../../i18n';
import { ConnectorLogo } from '../../internal/connector-logo/connector-logo';
import { installedConnectorLogoSource } from '../../internal/connector-logo/connector-logo-source';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { InputGroup, InputGroupAddon, InputGroupInput } from '../../primitives/input-group';
import Loading from '../../primitives/loading';
import { SettingsEmpty } from '../../primitives/settings-row';
import { Switch } from '../../primitives/switch';
import { errorToast } from '../../primitives/toast';
import { UiLink as Link } from '../../providers/ui-provider';
import { BOT_SETTINGS_CARD, BOT_SETTINGS_ROW, BotSettingsRow } from './bot-settings-section';

/** More apps than this: a search field above the list. */
const SEARCH_THRESHOLD = 8;

const connectorName = (connector: AdminConnector) => connector.name || connector.slug;

/** Whether a connector grant lets the agent use `slug`. Pure. */
export function grantAllows(grant: AgentGrantSet, slug: string): boolean {
  return grant === 'all' || grant.includes(slug);
}

/**
 * The agent's new `connectors` grant after one switch. `all` stays `all` when
 * a switch turns on; turning one off from `all` lists every other connector
 * the workspace has (`slugs`). A list stays a list, sorted, so equal grants
 * compare equal. Pure.
 */
export function nextConnectorGrant(grant: AgentGrantSet, slugs: readonly string[], slug: string, on: boolean): AgentGrantSet {
  if (grant === 'all') return on ? 'all' : slugs.filter((entry) => entry !== slug).sort();
  const next = new Set(grant);
  if (on) next.add(slug);
  else next.delete(slug);
  return [...next].sort();
}

/**
 * Apps: the connectors the Bot's agent may use. A Bot is an agent, so this is
 * the agent's own `connectors` grant in kortix.yaml (`PUT /agents/:name/scope`),
 * the same grant the agent page's Apps tab edits, and it applies to every
 * session the agent runs. One card, one switch row per workspace connector;
 * a switch saves at once and shows its new state until the server answers.
 * Writing it needs the right to write agents; without it the switches show
 * the grant and stay locked.
 */
export function BotApps({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage.apps');
  const tApps = useTranslations('bots.modal.apps');
  const tPage = useTranslations('botPage');
  const queryClient = useQueryClient();
  const accountId = useProjectAccountId(projectId);
  const canWrite = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_AGENT_WRITE, { accountId }).allowed === true;
  const detail = useQuery({
    queryKey: qk.project.detail(projectId),
    queryFn: () => getWorkspaceDetail(projectId),
    ...contract('config'),
  });
  const connectorsQuery = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
  });
  const [query, setQuery] = useState('');
  // The grant being written: it shows until the config read that follows the write lands.
  const [pending, setPending] = useState<AgentGrantSet | null>(null);

  const agent = detail.data?.config?.agents?.find((entry) => entry.name === bot.bot_id);
  // No `scope`: `agents:` does not govern the agent, so it may use every connector.
  const saved: AgentGrantSet | null = detail.data ? (agent?.scope?.connectors ?? 'all') : null;
  const grant = pending ?? saved;

  const write = useMutation({
    mutationFn: (connectors: AgentGrantSet) =>
      setAgentScope(projectId, bot.bot_id, { ...(agent?.scope?.env ? { env: agent.scope.env } : {}), connectors }),
    onMutate: (connectors) => setPending(connectors),
    onError: () => {
      setPending(null);
      errorToast(t('failed'));
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: qk.project.detail(projectId) });
      setPending(null);
    },
  });

  const connectors = useMemo(
    () => [...(connectorsQuery.data?.connectors ?? [])].sort((a, b) => connectorName(a).localeCompare(connectorName(b))),
    [connectorsQuery.data],
  );
  const slugs = useMemo(() => connectors.map((connector) => connector.slug), [connectors]);
  const needle = query.trim().toLowerCase();
  const shown = needle ? connectors.filter((connector) => `${connectorName(connector)} ${connector.slug}`.toLowerCase().includes(needle)) : connectors;
  const connectHref = uiRoutes().admin(projectId, 'connectors');

  if ((connectorsQuery.isError && !connectorsQuery.data) || (detail.isError && !detail.data)) {
    return (
      <div className={BOT_SETTINGS_CARD}>
        <BotSettingsRow label={t('loadFailed')}>
          <Button variant="secondary" onClick={() => void Promise.all([connectorsQuery.refetch(), detail.refetch()])}>
            {tPage('tryAgain')}
          </Button>
        </BotSettingsRow>
      </div>
    );
  }
  if (!connectorsQuery.data || grant === null) {
    return (
      <div aria-busy className="flex justify-center py-6">
        <Loading className="size-5" />
      </div>
    );
  }
  if (connectors.length === 0) {
    return (
      <SettingsEmpty
        action={
          connectHref ? (
            <Button variant="outline" asChild>
              <Link href={connectHref}>{t('connect')}</Link>
            </Button>
          ) : undefined
        }
      >
        {t('empty')}
      </SettingsEmpty>
    );
  }
  return (
    <div className="space-y-3">
      {connectors.length > SEARCH_THRESHOLD ? (
        <InputGroup>
          <InputGroupAddon>
            <MagnifyingGlassIcon />
          </InputGroupAddon>
          <InputGroupInput value={query} placeholder={t('search')} aria-label={t('search')} onChange={(event) => setQuery(event.target.value)} />
        </InputGroup>
      ) : null}
      {shown.length === 0 ? (
        <p className="text-muted-foreground py-2 text-sm">{t('noMatch', { query: query.trim() })}</p>
      ) : (
        <ul className={BOT_SETTINGS_CARD}>
          {shown.map((connector) => {
            const label = connectorName(connector);
            return (
              <li key={connector.slug}>
                <label className={cn(BOT_SETTINGS_ROW, 'cursor-pointer gap-3 has-disabled:cursor-default')}>
                  <ConnectorLogo source={installedConnectorLogoSource(connector)} size="sm" />
                  <span className="min-w-0 flex-1 truncate text-sm">{label}</span>
                  <Switch
                    checked={grantAllows(grant, connector.slug)}
                    disabled={!canWrite || write.isPending}
                    aria-label={label}
                    onCheckedChange={(next) => write.mutate(nextConnectorGrant(grant, slugs, connector.slug, next))}
                  />
                </label>
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-muted-foreground text-xs text-pretty">
        {!canWrite ? tApps('readOnly') : grant === 'all' ? tApps('allNote', { name: bot.name }) : tApps('listNote', { name: bot.name })}
      </p>
    </div>
  );
}
