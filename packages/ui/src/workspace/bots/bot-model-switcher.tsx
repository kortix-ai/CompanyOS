'use client';

import { type Bot, modelRefToKey, resolveComposerModel } from '@kortix/sdk';
import { flattenModels, modelKeyToWire, modelProviderMode, useModelDefaults, useRuntimeProviders, useUpdateBot } from '@kortix/sdk/react';
import { useMemo } from 'react';

import { useTranslations } from '../../i18n';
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
 * A person who may not configure the Agent sees the model and cannot open it.
 */
export function BotModelSwitcher({ projectId, bot }: { projectId: string; bot: Pick<Bot, 'bot_id' | 'model' | 'access'> }) {
  const t = useTranslations('botPage');
  const update = useUpdateBot(projectId);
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
      disabled={!bot.access.configure}
      defaultControls={{ accountDefault: defaults.accountDefault ?? null, onSetAccountDefault: (model) => void defaults.setAccountDefault(model) }}
      onSelect={(model) => {
        const next = model ? modelKeyToWire(model) : null;
        if (next === (bot.model ?? null)) return;
        update.mutate({ botId: bot.bot_id, input: { model: next } }, { onError: () => errorToast(t('chat.modelSaveFailed')) });
      }}
    />
  );
}
