'use client';

/**
 * An agent's Identity (its capabilities and its own folder): the per-agent
 * switches the Bot API keeps beside kortix.yaml (`agent_profiles`). They save
 * at once through `PATCH /bots/:id` (`useUpdateBot`), never through the
 * editor's Save bar: they are not kortix.yaml keys. Only an agent shown in the
 * sidebar (a Bot) has them.
 */

import { BOT_CAPABILITIES, type Bot, type BotCapability, type FeatureFlagKey } from '@kortix/sdk';
import { useFeatureFlag, useUpdateBot } from '@kortix/sdk/react';
import { BrowserIcon, CreditCardIcon, FolderSimpleIcon, VaultIcon } from '@phosphor-icons/react';
import { useIsMutating } from '@tanstack/react-query';
import { type ComponentType, useId } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../internal/lib/utils';
import { Button } from '../../primitives/button';
import Loading from '../../primitives/loading';
import { SettingsRow, SettingsRowGroup } from '../../primitives/settings-row';
import { Switch } from '../../primitives/switch';
import { errorToast } from '../../primitives/toast';
import { UiLink as Link } from '../../providers/ui-provider';
import { botDriveHref } from '../../workspace/bots/bot-panel';

/**
 * The workspace flag each capability ships behind. The flag decides whether
 * the capability exists in the workspace; the agent's own list decides
 * whether this agent may use it. Mirrors the API's `AGENT_CAPABILITY_FLAGS`.
 */
export const BOT_CAPABILITY_FLAGS: Readonly<Record<BotCapability, FeatureFlagKey>> = {
  vault: 'agent_vault',
  payments: 'agent_payments',
  browser: 'platinum_browser',
};

/**
 * The full list to write after one switch, in `BOT_CAPABILITIES` order. The
 * agent's current list (`bot.capabilities`) is what it may use now: its own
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

/** One built-in of the Identity grid: a capability, or the agent's own Drive folder. */
export type IdentityKind = BotCapability | 'drive';

/**
 * The built-ins one agent gets, in grid order: each capability whose
 * workspace flag is on, then its own Drive folder. My Kortix has no folder of
 * its own. Built-ins with no per-agent switch today (an email address, a
 * phone number, a Slack user) are not shown. Pure.
 */
export function identityKinds(bot: Pick<Bot, 'builtin'>, available: readonly BotCapability[]): IdentityKind[] {
  return bot.builtin ? [...available] : [...available, 'drive'];
}

/** Whether one built-in is on for the agent. Pure. */
export function identityOn(bot: Pick<Bot, 'capabilities' | 'drive_enabled'>, kind: IdentityKind): boolean {
  return kind === 'drive' ? bot.drive_enabled !== false : (bot.capabilities ?? []).includes(kind);
}

const IDENTITY_ICON: Record<IdentityKind, ComponentType<{ className?: string }>> = {
  vault: VaultIcon,
  payments: CreditCardIcon,
  browser: BrowserIcon,
  drive: FolderSimpleIcon,
};

/**
 * Identity: the agent's one-click built-ins as a grid of tiles. A tile is
 * one switch, saved at once through the Bot API: a capability writes the
 * agent's full list (`capabilities`), the folder writes `drive_enabled`.
 * Every capability tile is disabled while a capability write is in flight:
 * each write is a full replacement list, so a second one built before the
 * first settles could erase it. `compact` (General) drops the hints.
 */
export function AgentIdentity({
  projectId,
  bot,
  readOnly = false,
  compact = false,
}: {
  projectId: string;
  bot: Bot;
  readOnly?: boolean;
  compact?: boolean;
}) {
  const t = useTranslations('agentSettings.identity');
  const update = useUpdateBot(projectId);
  const { available, loading } = useAvailableCapabilities(projectId);
  const current = bot.capabilities ?? [];
  // Read from the mutation cache, not this mount's observer: a write started from the other grid still locks these tiles.
  const writing = (key: 'capabilities' | 'drive_enabled') =>
    (mutation: { state: { variables?: unknown } }) => {
      const vars = mutation.state.variables as { botId?: string; input?: Record<string, unknown> } | undefined;
      return vars?.botId === bot.bot_id && vars.input?.[key] !== undefined;
    };
  const savingCapabilities = useIsMutating({ predicate: writing('capabilities') }) > 0;
  const savingDrive = useIsMutating({ predicate: writing('drive_enabled') }) > 0;

  if (loading) {
    return (
      <div aria-busy className="flex justify-center py-6">
        <Loading className="size-5" />
      </div>
    );
  }
  const kinds = identityKinds(bot, available);
  if (kinds.length === 0) return null;
  const toggle = (kind: IdentityKind, on: boolean) =>
    update.mutate(
      {
        botId: bot.bot_id,
        input: kind === 'drive' ? { drive_enabled: on } : { capabilities: toggleCapability(current, kind, on) },
      },
      { onError: () => errorToast(t('failed')) },
    );
  return (
    <div className="space-y-3">
      <div className={cn('grid gap-2', compact ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-1 sm:grid-cols-2')}>
        {kinds.map((kind) => (
          <IdentityTile
            key={kind}
            kind={kind}
            title={t(`${kind}.title`)}
            hint={compact ? null : t(`${kind}.hint`)}
            on={identityOn(bot, kind)}
            disabled={readOnly || (kind === 'drive' ? savingDrive : savingCapabilities)}
            onChange={(on) => toggle(kind, on)}
          />
        ))}
      </div>
      {compact || bot.capabilities_limited || available.length === 0 ? null : (
        <p className="text-muted-foreground text-xs text-pretty">{t('followsWorkspace')}</p>
      )}
    </div>
  );
}

/** One tile: the whole tile is the switch's label, so one click anywhere flips it. */
function IdentityTile({
  kind,
  title,
  hint,
  on,
  disabled,
  onChange,
}: {
  kind: IdentityKind;
  title: string;
  hint: string | null;
  on: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
}) {
  const id = useId();
  const Icon = IDENTITY_ICON[kind];
  return (
    <label
      htmlFor={id}
      data-testid={`agent-identity-${kind}`}
      className={cn(
        'bg-popover border-border/60 flex min-w-0 gap-3 rounded-lg border px-3 py-2.5 transition-colors duration-fast',
        hint ? 'items-start' : 'items-center',
        disabled ? 'cursor-default' : 'hover:bg-hover cursor-pointer',
      )}
    >
      <Icon className={cn('size-4 shrink-0', hint && 'mt-0.5', on ? 'text-foreground' : 'text-muted-foreground')} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-foreground truncate text-sm">{title}</span>
        {hint ? <span className="text-muted-foreground text-xs text-pretty">{hint}</span> : null}
      </span>
      <Switch id={id} aria-label={title} checked={on} disabled={disabled} onCheckedChange={onChange} className="shrink-0" />
    </label>
  );
}

/**
 * The agent's own Drive folder (`drive_path`, `/Agents/<slug>`): one switch
 * (`drive_enabled`, saved at once, mounted at `/drives/agent` in every session
 * the agent runs), then the folder's path and "Open folder" (the Files page at
 * that folder). The folder and its files stay when the switch goes off; the
 * agent's sessions only stop mounting it.
 */
export function AgentFolderRows({ projectId, bot, readOnly = false }: { projectId: string; bot: Bot; readOnly?: boolean }) {
  const t = useTranslations('agentSettings.folder');
  const switchId = useId();
  const update = useUpdateBot(projectId);
  const enabled = bot.drive_enabled !== false;
  const path = bot.drive_path ?? null;
  const href = path ? botDriveHref(projectId, path) : null;
  return (
    <SettingsRowGroup>
      <SettingsRow label={t('title')} description={t('hint')}>
        <Switch
          id={switchId}
          aria-label={t('title')}
          checked={enabled}
          disabled={readOnly || update.isPending}
          onCheckedChange={(next) =>
            update.mutate({ botId: bot.bot_id, input: { drive_enabled: next } }, { onError: () => errorToast(t('failed')) })
          }
        />
      </SettingsRow>
      {path ? (
        <SettingsRow label={<span className="font-mono text-xs">{path}</span>} description={t('pathHint')}>
          {href ? (
            <Button asChild variant="secondary">
              <Link href={href}>{t('open')}</Link>
            </Button>
          ) : null}
        </SettingsRow>
      ) : null}
    </SettingsRowGroup>
  );
}
