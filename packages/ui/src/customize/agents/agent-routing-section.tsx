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
import { useIsFetching, useIsMutating, useQueries, useQueryClient } from '@tanstack/react-query';

import { useTranslations } from '../../i18n';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { Button } from '../../primitives/button';
import { Skeleton } from '../../primitives/skeleton';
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
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const queryClient = useQueryClient();
  const canWrite = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_MODEL_WRITE).allowed === true;
  const routing = useGatewayRoutingPolicy(projectId);
  const defaults = useModelDefaults(projectId);
  const models = useProjectModels(projectId);

  // The last pick shows at once; a failed save falls back to what is stored.
  const stored = routing.data?.agents?.[agentName] ?? null;
  const saving = routing.setAgent.isPending ? routing.setAgent.variables : undefined;
  const own = saving?.agentName === agentName ? saving.chain : stored;

  // Unknown until the defaults load: the workspace default must not stand in for the agent's own model.
  const defaultsKey = ['model-defaults', projectId];
  const modelKnown = !!pinnedModel || !!defaults.data;
  const model = pinnedModel ? modelRefToKey(pinnedModel) : defaults.resolveDefaultFor(agentName);
  const workspaceModel = modelKnown ? routing.data?.effective.defaultModel : undefined;
  const primary = (model ? modelKeyToWire(model) : workspaceModel) || null;
  // The preview carries no agent session, so it answers the route this agent inherits.
  const targets = primary && routing.data ? [...new Set([primary, ...(own?.models ?? [])])] : [];
  const previews = useQueries({
    // One entry per model, so one model's route never stands in for another's.
    // Under the policy's key, so every routing change refreshes it.
    queries: targets.map((requestedModel) => ({
      queryKey: [...gatewayRoutingPolicyKey(projectId), 'agent-preview', requestedModel],
      queryFn: () => previewGatewayRoute(projectId, { requestedModel, imageInput: false }),
      retry: false,
    })),
  });

  // Use my own copies the route on screen, so it waits until that route is settled.
  const readingRoute = useIsFetching({ queryKey: gatewayRoutingPolicyKey(projectId) }) > 0;
  const readingDefaults = useIsFetching({ queryKey: defaultsKey }) > 0;
  const savingDefaults = useIsMutating({ mutationKey: defaultsKey }) > 0;
  const settled = !readingRoute && !readingDefaults && !savingDefaults;

  if (!routing.data) return null;

  // The first target is the primary: its route is what the agent inherits.
  const primaryPreview = previews[0];
  const failed = modelKnown ? primaryPreview?.isError : !defaults.isLoading;
  const route = failed ? undefined : primaryPreview?.data?.route;
  const workspaceChain = modelKnown ? routing.data.effective.defaultFallback : undefined;
  const inherited: GatewayFallbackChain | undefined = primary
    ? route && { models: route.fallbackModels, fallbackOn: route.fallbackOn }
    : workspaceChain;
  const availability = Object.fromEntries(
    previews.flatMap(({ data }) => (data?.models ?? []).map((entry) => [entry.model, entry.available])),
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
          {chain ? (
            <ChainCell
              primary={primary}
              chain={chain}
              models={models}
              selectableModels={models.filter(isSelectableModel)}
              availability={availability}
              disabled={!own || !canWrite}
              onChange={save}
            />
          ) : failed ? (
            <>
              <p className="text-destructive text-sm">{tI18nComplete.raw('textb728bd912cde')}</p>
              <Button
                type="button"
                variant="outline"
                onClick={() =>
                  modelKnown
                    ? primaryPreview?.refetch()
                    : queryClient.invalidateQueries({ queryKey: defaultsKey })
                }
              >
                {tI18nComplete.raw('text942087cc2d41')}
              </Button>
            </>
          ) : (
            <Skeleton className="h-9 w-40 motion-reduce:animate-none" />
          )}
          {!own && canWrite && !failed ? (
            <AddModelButton
              label={t('useMyOwn')}
              disabled={!inherited || !settled}
              onClick={() =>
                inherited && save({ ...inherited, models: inherited.models.filter((model) => model !== primary) })
              }
            />
          ) : null}
        </div>
      </SettingBlock>
      {chain?.models.length ? (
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
