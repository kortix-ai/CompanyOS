'use client';

/**
 * Where this agent's requests go when its model cannot take them. The agent
 * follows the workspace's Routing until it gets its own backup models; Reset
 * returns it. Database-backed like `AgentModel`: every change saves at once,
 * no config commit.
 */

import { type GatewayFallbackChain, modelRefToKey, previewGatewayRoute, type RuntimeAgentConfig } from '@kortix/sdk';
import {
  gatewayRoutingPolicyKey,
  modelKeyToWire,
  useGatewayRoutingPolicy,
  useModelDefaults,
  useProjectModels,
} from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';

import { useTranslations } from '../../i18n';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { Button } from '../../primitives/button';
import { errorToast } from '../../primitives/toast';
import { EditorSection, SettingBlock, SettingRow } from '../sections/view/agent-editor-primitives';
import { AddModelButton, ConditionSelect, isSelectableModel } from '../sections/view/gateway/routing-parts';
import { ChainCell } from '../sections/view/gateway/routing-sentence-layout';

export function AgentRoutingSection({
  projectId,
  agentName,
  pinnedModel,
}: {
  projectId: string;
  agentName: string;
  /** The model pinned in the agent's config, when there is one. */
  pinnedModel?: RuntimeAgentConfig['model'];
}) {
  const t = useTranslations('gatewayRouting');
  const canWrite = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_MODEL_WRITE).allowed === true;
  const routing = useGatewayRoutingPolicy(projectId);
  const defaults = useModelDefaults(projectId);
  const models = useProjectModels(projectId);

  // The last pick shows at once; a failed save falls back to what is stored.
  const stored = routing.data?.agents?.[agentName] ?? null;
  const saving = routing.setAgent.isPending ? routing.setAgent.variables : undefined;
  const own = saving?.agentName === agentName ? saving.chain : stored;

  const model = pinnedModel ? modelRefToKey(pinnedModel) : defaults.resolveDefaultFor(agentName);
  const primary = model ? modelKeyToWire(model) : (routing.data?.effective.defaultModel ?? null);
  // The preview carries no agent session, so it answers the route this agent inherits.
  const targets = primary ? [primary, ...(own?.models ?? [])] : [];
  const preview = useQuery({
    // Under the policy's key, so every routing change refreshes it.
    queryKey: [...gatewayRoutingPolicyKey(projectId), 'agent-preview', targets],
    queryFn: () => Promise.all(targets.map((requestedModel) => previewGatewayRoute(projectId, { requestedModel, imageInput: false }))),
    enabled: targets.length > 0 && !!routing.data,
    placeholderData: (previous) => previous,
    retry: false,
  });

  if (!routing.data) return null;

  const inherited: GatewayFallbackChain = preview.data?.[0]
    ? { models: preview.data[0].route.fallbackModels, fallbackOn: preview.data[0].route.fallbackOn }
    : routing.data.effective.defaultFallback;
  const availability = Object.fromEntries(
    (preview.data ?? []).flatMap((route) => route.models.map((entry) => [entry.model, entry.available])),
  );
  const chain = own ?? inherited;
  const onError = (error: Error) => errorToast(error.message);
  const save = (next: GatewayFallbackChain) => routing.setAgent.mutate({ agentName, chain: next }, { onError });

  return (
    <EditorSection
      title={t('agentTitle')}
      trailing={
        own && canWrite ? (
          <Button
            type="button"
            variant="secondary"
            disabled={routing.resetAgent.isPending || routing.setAgent.isPending}
            onClick={() => routing.resetAgent.mutate(agentName, { onError })}
          >
            {t('agentReset')}
          </Button>
        ) : undefined
      }
    >
      <SettingBlock label={t('tryInOrder')} help={own ? t('agentOwn') : t('agentInherits')}>
        <div className="flex flex-wrap items-center gap-2">
          <ChainCell
            primary={primary}
            chain={chain}
            models={models}
            selectableModels={models.filter(isSelectableModel)}
            availability={availability}
            disabled={!own || !canWrite}
            onChange={save}
          />
          {!own && canWrite ? (
            <AddModelButton
              label={t('useMyOwn')}
              onClick={() => save({ ...inherited, models: inherited.models.filter((model) => model !== primary) })}
            />
          ) : null}
        </div>
      </SettingBlock>
      {chain.models.length > 0 ? (
        <SettingRow label={t('onlyOnHeader')}>
          <ConditionSelect
            value={chain.fallbackOn}
            disabled={!own || !canWrite}
            onChange={(fallbackOn) => save({ ...chain, fallbackOn })}
          />
        </SettingRow>
      ) : null}
    </EditorSection>
  );
}
