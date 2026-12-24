'use client';

import { ApiError, type Bot, modelRefToKey, resolveComposerModel } from '@kortix/sdk';
import { flattenModels, modelKeyToWire, modelProviderMode, useModelDefaults, useRuntimeProviders, useUpdateBot } from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';

import { behaviorBlock, withBehaviorKey } from '../../customize/sections/view/agent-editor';
import { useTranslations } from '../../i18n';
import { agentConfigQueryKey, saveErrorText, useAgentConfig, useUpdateAgentConfig } from '../../internal/hooks/projects/use-agent-config';
import { useHeldWriteToast } from '../../internal/lib/held-write-toast';
import { ModelSelector } from '../../session/models/model-selector';

/**
 * The model the Agent runs, one click from the chat: the session's model
 * selector, above the composer card and outside it. The pick is the Agent's
 * own model (`Bot.model`, the setting in the Agent's settings), so it holds
 * for every session the chat starts after it. With no pick the trigger names
 * the model the composer resolves for the Agent: its default, else the first
 * model the workspace can run.
 *
 * Thinking is the Agent's own level too (`behavior.variant` in its config, the
 * Thinking effort of its Model settings): the popover's right-hand pane, shown
 * when the model publishes levels. Auto clears it.
 *
 * A person who may not configure the Agent sees the model and cannot open it.
 * So does everyone for My Kortix: Kortix sets its model, and the server refuses a change.
 */
export function BotModelSwitcher({ projectId, bot }: { projectId: string; bot: Pick<Bot, 'bot_id' | 'model' | 'access' | 'builtin'> }) {
  const t = useTranslations('botPage');
  const canEdit = bot.access.configure && !bot.builtin;
  const update = useUpdateBot(projectId);
  const queryClient = useQueryClient();
  const defaults = useModelDefaults(projectId);
  const { data: providers, isLoading } = useRuntimeProviders();
  const models = useMemo(() => flattenModels(providers, { providerMode: modelProviderMode(providers) }), [providers]);
  // The composer's own order: the Agent's pick, the default that resolves for it, then the first model the workspace can run.
  const selected =
    resolveComposerModel({
      models,
      providers,
      picks: [bot.model ? modelRefToKey(bot.model) : undefined],
      serverDefault: defaults.resolveDefaultFor(bot.bot_id),
      globalDefault: defaults.accountDefault,
    }).model ?? null;
  const config = useAgentConfig(projectId, bot.bot_id);
  const saveConfig = useUpdateAgentConfig(projectId, bot.bot_id, { showErrors: false });
  const heldToast = useHeldWriteToast();
  const block = config.data?.block ? behaviorBlock(config.data.block) : undefined;
  const picked = selected ? models.find((m) => m.providerID === selected.providerID && m.modelID === selected.modelID) : undefined;
  const variants = picked?.variants ? Object.keys(picked.variants) : undefined;
  // The save writes the whole block back: only from a block read after the last model change, or it would undo it.
  const canSetThinking =
    !!block && canEdit && config.data?.editable !== false && !config.isFetching && !update.isPending && !saveConfig.isPending;
  // Only a server answer has a reason: a dropped connection or a timeout names the request.
  // On the promise, not as a `mutate` callback: those do not run once the person left the chat.
  const onSaveError = (error: unknown) =>
    void heldToast.toastWriteFailure(error, saveErrorText(error instanceof ApiError && error.data ? error : null, t('chat.modelSaveFailed')));

  return (
    <ModelSelector
      models={models}
      modelsLoading={isLoading}
      providers={providers}
      selectedModel={selected}
      projectId={projectId}
      // Inside the input card, beside the voice button: a quiet ghost control, as the card's other buttons.
      triggerVariant="ghost"
      triggerClassName="text-muted-foreground hover:text-foreground rounded-full"
      triggerLabelClassName="max-w-32"
      disabled={!canEdit}
      reasoning={{
        variants,
        selectedVariant: block?.behavior?.variant ?? null,
        onVariantChange: canSetThinking
          ? (variant) => {
              if ((variant ?? null) === (block.behavior?.variant ?? null)) return;
              const savedHadBehavior = block.behavior !== undefined;
              void saveConfig.mutateAsync(withBehaviorKey(block, 'variant', variant ?? undefined, savedHadBehavior)).catch(onSaveError);
            }
          : undefined,
      }}
      defaultControls={{ accountDefault: defaults.accountDefault ?? null, onSetAccountDefault: (model) => void defaults.setAccountDefault(model) }}
      onSelect={(model) => {
        const next = model ? modelKeyToWire(model) : null;
        if (!canEdit || next === (bot.model ?? null)) return;
        void update
          .mutateAsync({ botId: bot.bot_id, input: { model: next } })
          .catch(onSaveError)
          .finally(() => void queryClient.invalidateQueries({ queryKey: agentConfigQueryKey(projectId, bot.bot_id) }));
      }}
    />
  );
}
