'use client';

import { type Bot, modelRefToKey, resolveComposerModel } from '@kortix/sdk';
import { flattenModels, modelKeyToWire, modelProviderMode, useModelDefaults, useRuntimeProviders, useUpdateBot } from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';

import { behaviorBlock, withBehaviorKey } from '../../customize/sections/view/agent-editor';
import { useTranslations } from '../../i18n';
import { agentConfigQueryKey, useAgentConfig, useUpdateAgentConfig } from '../../internal/hooks/projects/use-agent-config';
import { errorToast } from '../../primitives/toast';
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
 * My Kortix is built in: its model and Thinking level are platform-owned, so
 * its picker is read-only for everyone (the API refuses both writes).
 */
export function BotModelSwitcher({ projectId, bot }: { projectId: string; bot: Pick<Bot, 'bot_id' | 'model' | 'access' | 'builtin'> }) {
  const t = useTranslations('botPage');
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
  const saveConfig = useUpdateAgentConfig(projectId, bot.bot_id);
  const block = config.data?.block ? behaviorBlock(config.data.block) : undefined;
  const picked = selected ? models.find((m) => m.providerID === selected.providerID && m.modelID === selected.modelID) : undefined;
  const variants = picked?.variants ? Object.keys(picked.variants) : undefined;
  const readOnly = bot.builtin === true || !bot.access.configure;
  // The save writes the whole block back: only from a block read after the last model change, or it would undo it.
  const canSetThinking =
    !readOnly && !!block && config.data?.editable !== false && !config.isFetching && !update.isPending && !saveConfig.isPending;
  // The server's reason is actionable (a platform-owned agent, a permission); the
  // generic line stays only for an error that carries none.
  const saveFailed = (error: unknown) =>
    errorToast(error instanceof Error && error.message ? error.message : t('chat.modelSaveFailed'));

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
      disabled={readOnly}
      reasoning={{
        variants,
        selectedVariant: block?.behavior?.variant ?? null,
        onVariantChange: canSetThinking
          ? (variant) => {
              if ((variant ?? null) === (block.behavior?.variant ?? null)) return;
              const savedHadBehavior = block.behavior !== undefined;
              saveConfig.mutate(withBehaviorKey(block, 'variant', variant ?? undefined, savedHadBehavior), {
                onError: saveFailed,
              });
            }
          : undefined,
      }}
      defaultControls={{ accountDefault: defaults.accountDefault ?? null, onSetAccountDefault: (model) => void defaults.setAccountDefault(model) }}
      onSelect={(model) => {
        if (readOnly) return;
        const next = model ? modelKeyToWire(model) : null;
        if (next === (bot.model ?? null)) return;
        update.mutate(
          { botId: bot.bot_id, input: { model: next } },
          {
            onError: saveFailed,
            onSettled: () => void queryClient.invalidateQueries({ queryKey: agentConfigQueryKey(projectId, bot.bot_id) }),
          },
        );
      }}
    />
  );
}
