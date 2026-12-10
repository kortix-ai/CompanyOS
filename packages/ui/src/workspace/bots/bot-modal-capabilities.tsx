'use client';

import { BOT_CAPABILITIES, type Bot, type BotCapability, type FeatureFlagKey } from '@kortix/sdk';
import { useFeatureFlag, useUpdateBot } from '@kortix/sdk/react';
import { useIsMutating } from '@tanstack/react-query';

import { useTranslations } from '../../i18n';
import Loading from '../../primitives/loading';
import { SettingsEmpty } from '../../primitives/settings-row';
import { Switch } from '../../primitives/switch';
import { errorToast } from '../../primitives/toast';
import { BOT_SETTINGS_CARD, BotSettingsRow } from './bot-settings-section';

/**
 * The workspace flag each capability ships behind. The flag decides whether
 * the capability exists in the workspace; the Bot's own list decides whether
 * this Bot may use it. Mirrors the API's `AGENT_CAPABILITY_FLAGS`.
 */
export const BOT_CAPABILITY_FLAGS: Readonly<Record<BotCapability, FeatureFlagKey>> = {
  vault: 'agent_vault',
  payments: 'agent_payments',
  browser: 'platinum_browser',
};

/**
 * The full list to write after one switch, in `BOT_CAPABILITIES` order. The
 * Bot's current list (`bot.capabilities`) is what it may use now: its own
 * list, or every capability whose workspace flag is on while it follows the
 * workspace. The first switch therefore turns "follows the workspace" into an
 * own list that differs by that one capability. Pure.
 */
export function toggleCapability(current: readonly BotCapability[], capability: BotCapability, on: boolean): BotCapability[] {
  const next = new Set(current);
  if (on) next.add(capability);
  else next.delete(capability);
  return BOT_CAPABILITIES.filter((entry) => next.has(entry));
}

/** The capabilities whose workspace flag is on, in `BOT_CAPABILITIES` order. Hooks in a fixed order, one per capability. */
export function useAvailableCapabilities(projectId: string): { available: BotCapability[]; loading: boolean } {
  const flags = {
    vault: useFeatureFlag(projectId, BOT_CAPABILITY_FLAGS.vault),
    payments: useFeatureFlag(projectId, BOT_CAPABILITY_FLAGS.payments),
    browser: useFeatureFlag(projectId, BOT_CAPABILITY_FLAGS.browser),
  } satisfies Record<BotCapability, { enabled: boolean; isLoading: boolean }>;
  return {
    available: BOT_CAPABILITIES.filter((capability) => flags[capability].enabled),
    loading: BOT_CAPABILITIES.some((capability) => flags[capability].isLoading),
  };
}

/**
 * Capabilities: one switch per capability whose workspace flag is on. Each
 * switch writes the Bot's full list (`useUpdateBot` `capabilities`) and saves
 * at once. Every switch is disabled while a write is in flight: each write
 * is a full replacement list, so a second one built before the first settles
 * could erase it. The next list is built from the Bot as the cache holds it
 * after that write. While the Bot has no list of its own (`capabilities_limited`
 * false) one line says it follows the workspace settings. With no capability
 * on in the workspace: one muted line.
 */
export function BotCapabilitiesPane({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('bots.modal.capabilities');
  const update = useUpdateBot(projectId);
  const { available, loading } = useAvailableCapabilities(projectId);
  const current = bot.capabilities ?? [];
  // Read from the mutation cache, not this mount's observer: a write started before a pane switch still locks the switches.
  const saving =
    useIsMutating({
      predicate: (mutation) => {
        const vars = mutation.state.variables as { botId?: string; input?: { capabilities?: unknown } } | undefined;
        return vars?.botId === bot.bot_id && vars.input?.capabilities !== undefined;
      },
    }) > 0;

  if (loading) {
    return (
      <div aria-busy className="flex justify-center py-6">
        <Loading className="size-5" />
      </div>
    );
  }
  if (available.length === 0) return <SettingsEmpty>{t('noneAvailable')}</SettingsEmpty>;
  return (
    <div className="space-y-3">
      <div className={BOT_SETTINGS_CARD}>
        {available.map((capability) => {
          const id = `bot-capability-${capability}`;
          return (
            <BotSettingsRow key={capability} label={t(`${capability}.title`)} description={t(`${capability}.hint`)} htmlFor={id}>
              <Switch
                id={id}
                checked={current.includes(capability)}
                disabled={saving}
                onCheckedChange={(on) =>
                  update.mutate(
                    { botId: bot.bot_id, input: { capabilities: toggleCapability(current, capability, on) } },
                    { onError: () => errorToast(t('failed')) },
                  )
                }
              />
            </BotSettingsRow>
          );
        })}
      </div>
      {bot.capabilities_limited ? null : <p className="text-muted-foreground text-xs text-pretty">{t('followsWorkspace')}</p>}
    </div>
  );
}
