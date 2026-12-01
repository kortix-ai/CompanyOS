'use client';

import type { Bot, BotVisibility, ProjectSpace } from '@kortix/sdk';
import {
  type Agent,
  useAddBotChannel,
  useArchiveBot,
  useBotChannels,
  useRemoveBotChannel,
  useUnarchiveBot,
  useUpdateBot,
  useVisibleAgents,
  useWorkspaceSpaces,
} from '@kortix/sdk/react';
import { PlusIcon } from '@phosphor-icons/react';
import { type KeyboardEvent, type ReactNode, useId, useMemo, useState } from 'react';

import { useTranslations } from '../../i18n';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import Loading from '../../primitives/loading';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { Textarea } from '../../primitives/textarea';
import { errorToast, successToast } from '../../primitives/toast';
import { UiLink as Link } from '../../providers/ui-provider';
import { AgentSelector } from '../../session/composer/agent-selector';
import { BotSettingsMemory } from './bot-settings-memory';
import { BotSettingsSection } from './bot-settings-section';

/** `BOT_LIMITS` in `@kortix/api-contract` bots.ts. */
const INSTRUCTIONS_MAX = 20_000;
/** The agent picker's row for `agent_name: null`: the workspace default agent. */
const DEFAULT_AGENT = '__workspace_default__';

/**
 * The Bot's settings (only for a person with `access.configure`), in order:
 * Instructions, Memory, then the Bot group (Agent, Who can use it, Channels),
 * then Archive. The instructions edit `instructions`; `BotPanel` saves them
 * through its floating bar (or ⌘Enter in the field). Every switch, select and
 * list action saves at once. The name and description live in the Edit
 * details dialog.
 */
export function BotSettings({
  projectId,
  bot,
  instructions,
  onInstructionsChange,
  saving,
  onSave,
}: {
  projectId: string;
  bot: Bot;
  instructions: string;
  onInstructionsChange: (instructions: string) => void;
  saving: boolean;
  onSave: () => void;
}) {
  const t = useTranslations('botPage.settings');
  const id = useId();
  const near = instructions.length > INSTRUCTIONS_MAX * 0.8;

  return (
    <div className="space-y-8 px-5 py-5">
      <BotSettingsSection title={t('instructions')} labelId={`${id}-instructions-label`}>
        <Textarea
          id={`${id}-instructions`}
          aria-labelledby={`${id}-instructions-label`}
          value={instructions}
          maxLength={INSTRUCTIONS_MAX}
          minHeight={240}
          maxHeight={560}
          disabled={saving}
          className="font-normal"
          placeholder={t('instructionsPlaceholder')}
          onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              onSave();
            }
          }}
          onChange={(event) => onInstructionsChange(event.target.value)}
        />
        {near ? (
          <p className="text-muted-foreground text-right text-xs tabular-nums">
            {instructions.length.toLocaleString()} / {INSTRUCTIONS_MAX.toLocaleString()}
          </p>
        ) : null}
      </BotSettingsSection>
      <BotSettingsMemory projectId={projectId} bot={bot} />
      <BotSettingsSection title={t('bot')}>
        <div className="space-y-1">
          <AgentRow projectId={projectId} bot={bot} />
          <AccessRow projectId={projectId} bot={bot} />
          <BotChannels projectId={projectId} bot={bot} />
        </div>
      </BotSettingsSection>
      <ArchiveSection projectId={projectId} bot={bot} />
    </div>
  );
}

/** One row of the Bot group: its label at the left edge, its control at the right, half the width. */
function SettingRow({ label, labelId, children }: { label: string; labelId?: string; children: ReactNode }) {
  return (
    <div className="flex min-h-10 items-center justify-between gap-4">
      <span id={labelId} className="text-foreground min-w-0 truncate text-sm">
        {label}
      </span>
      <div className="flex w-1/2 min-w-0 shrink-0 justify-end">{children}</div>
    </div>
  );
}

/** Agent: the agent the Bot runs on, the workspace default first. Saves at once; a failure puts the old pick back. */
function AgentRow({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage.settings');
  const update = useUpdateBot(projectId);
  const visibleAgents = useVisibleAgents({ projectId });
  const [pending, setPending] = useState<{ value: string | null } | null>(null);
  const agent = pending ? pending.value : bot.agent_name;

  // A saved agent that left the roster stays listed, so the picker never shows a value it cannot name.
  const agents = useMemo<Agent[]>(() => {
    const entry = (agentName: string, title?: string) =>
      ({ name: agentName, title, mode: 'primary', permission: {}, options: {} }) as unknown as Agent;
    const names = new Set(visibleAgents.map((candidate) => candidate.name));
    return [
      entry(DEFAULT_AGENT, t('agentDefault')),
      ...visibleAgents,
      ...(bot.agent_name && !names.has(bot.agent_name) ? [entry(bot.agent_name)] : []),
    ];
  }, [visibleAgents, bot.agent_name, t]);

  const pick = (next: string | null) => {
    const value = !next || next === DEFAULT_AGENT ? null : next;
    if (value === bot.agent_name) return;
    setPending({ value });
    update.mutate(
      { botId: bot.bot_id, input: { agent_name: value } },
      { onError: () => errorToast(t('agentFailed')), onSettled: () => setPending(null) },
    );
  };

  return (
    <SettingRow label={t('agent')}>
      <div className="w-full min-w-0">
        <AgentSelector
          agents={agents}
          appearance="field"
          selectedAgent={agent ?? DEFAULT_AGENT}
          disabled={update.isPending || !!bot.archived_at}
          onSelect={pick}
        />
      </div>
    </SettingRow>
  );
}

/** Who can use it: the Bot's visibility. Locked for a viewer without `share`, with the reason on hover. Saves at once. */
function AccessRow({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage.settings');
  const id = useId();
  const update = useUpdateBot(projectId);
  const [pending, setPending] = useState<BotVisibility | null>(null);
  const visibility = pending ?? bot.visibility;
  const locked = !bot.access.share;

  const pick = (next: BotVisibility) => {
    if (next === bot.visibility) return;
    setPending(next);
    update.mutate(
      { botId: bot.bot_id, input: { visibility: next } },
      { onError: () => errorToast(t('accessFailed')), onSettled: () => setPending(null) },
    );
  };

  return (
    <div>
      <SettingRow label={t('access')} labelId={`${id}-label`}>
        <Select value={visibility} onValueChange={(next) => pick(next as BotVisibility)} disabled={locked || update.isPending}>
          <SelectTrigger size="md" className="w-full" aria-labelledby={`${id}-label`} aria-describedby={locked ? `${id}-hint` : undefined}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="private">{t('accessPrivate')}</SelectItem>
            <SelectItem value="workspace">{t('accessWorkspace')}</SelectItem>
          </SelectContent>
        </Select>
      </SettingRow>
      {locked ? (
        <p id={`${id}-hint`} className="text-muted-foreground pb-2 text-xs text-pretty">
          {t('accessLocked')}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The channels the Bot works in: shared work there is seen by every member.
 * "Add to channel" offers the channels the viewer is in and the Bot is not.
 */
function BotChannels({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage.settings');
  const channels = useBotChannels(projectId, bot.bot_id);
  const spaces = useWorkspaceSpaces(projectId);
  const add = useAddBotChannel(projectId, bot.bot_id);
  const remove = useRemoveBotChannel(projectId, bot.bot_id);
  const [removing, setRemoving] = useState<string | null>(null);
  const archived = !!bot.archived_at;

  const byId = new Map((spaces.data ?? []).map((space) => [space.space_id, space]));
  const joined = channels.data ?? [];
  const joinedIds = new Set(joined.map((channel) => channel.space_id));
  const addable = (spaces.data ?? []).filter(
    (space: ProjectSpace) =>
      space.kind === 'channel' && !space.archived_at && space.is_member !== false && !joinedIds.has(space.space_id),
  );
  const label = (spaceId: string) => byId.get(spaceId)?.slug ?? byId.get(spaceId)?.name ?? spaceId;

  const onAdd = (space: ProjectSpace) => {
    const name = space.slug ?? space.name;
    add.mutate(space.space_id, {
      onSuccess: () => successToast(t('channelAdded', { channel: name })),
      onError: () => errorToast(t('channelAddFailed', { channel: name })),
    });
  };
  const onRemove = (spaceId: string) => {
    const name = label(spaceId);
    setRemoving(spaceId);
    remove.mutate(spaceId, {
      onSuccess: () => successToast(t('channelRemoved', { channel: name })),
      onError: () => errorToast(t('channelRemoveFailed', { channel: name })),
      onSettled: () => setRemoving(null),
    });
  };

  const addMenu = archived ? null : (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="gap-1.5" disabled={add.isPending}>
          {add.isPending ? <Loading className="size-3.5 shrink-0" /> : <PlusIcon className="size-3.5 shrink-0" />}
          {t('addChannel')}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-72 w-56 overflow-y-auto">
        {addable.length === 0 ? (
          <DropdownMenuItem disabled>{t('noChannelsToAdd')}</DropdownMenuItem>
        ) : (
          addable.map((space) => (
            <DropdownMenuItem key={space.space_id} onSelect={() => onAdd(space)}>
              <span className="truncate">#{space.slug ?? space.name}</span>
            </DropdownMenuItem>
          ))
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <div>
      <SettingRow label={t('channels')}>{addMenu}</SettingRow>
      {channels.isLoading ? (
        <div aria-busy className="flex justify-center py-2">
          <Loading className="size-4" />
        </div>
      ) : channels.isError && !channels.data ? (
        <p className="text-muted-foreground pb-2 text-sm">{t('channelsLoadFailed')}</p>
      ) : joined.length === 0 ? (
        <p className="text-muted-foreground pb-2 text-sm">{t('noChannels')}</p>
      ) : (
        <ul className="space-y-px">
          {joined.map((channel) => {
            const space = byId.get(channel.space_id);
            const href = space?.slug ? uiRoutes().channel(projectId, space.slug) : null;
            const name = `#${label(channel.space_id)}`;
            return (
              <li key={channel.space_id} className="flex h-9 items-center gap-2">
                {href ? (
                  <Link href={href} className="text-foreground hover:text-muted-foreground duration-fast min-w-0 flex-1 truncate text-sm transition-colors">
                    {name}
                  </Link>
                ) : (
                  <span className="text-muted-foreground min-w-0 flex-1 truncate text-sm">{name}</span>
                )}
                {archived ? null : (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground shrink-0"
                    aria-label={t('removeLabel', { channel: label(channel.space_id) })}
                    disabled={removing === channel.space_id}
                    onClick={() => onRemove(channel.space_id)}
                  >
                    {removing === channel.space_id ? <Loading className="size-3.5 shrink-0" /> : null}
                    {t('remove')}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** Archive (behind a confirm), or Unarchive for an archived Bot. */
function ArchiveSection({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage.settings');
  const archive = useArchiveBot(projectId);
  const unarchive = useUnarchiveBot(projectId);
  const [confirming, setConfirming] = useState(false);
  const archived = !!bot.archived_at;

  return (
    <section className="border-border flex min-h-14 items-center justify-between gap-4 border-t pt-4">
      <p className="text-muted-foreground text-sm">{archived ? t('unarchiveLabel') : t('archiveLabel')}</p>
      {archived ? (
        <Button
          variant="outline"
          size="sm"
          disabled={unarchive.isPending}
          onClick={() =>
            unarchive.mutate(bot.bot_id, {
              onSuccess: () => successToast(t('unarchived')),
              onError: () => errorToast(t('unarchiveFailed')),
            })
          }
        >
          {unarchive.isPending ? <Loading className="size-4 shrink-0" /> : null}
          {t('unarchive')}
        </Button>
      ) : (
        <Button variant="outline" size="sm" className="text-destructive" onClick={() => setConfirming(true)}>
          {t('archiveButton')}
        </Button>
      )}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t('archiveTitle', { name: bot.name })}
        description={t('archiveDescription', { name: bot.name })}
        confirmLabel={t('archive')}
        confirmVariant="destructive"
        isPending={archive.isPending}
        onConfirm={() =>
          archive.mutate(bot.bot_id, {
            onSuccess: () => {
              setConfirming(false);
              successToast(t('archived'));
            },
            onError: () => errorToast(t('archiveFailed')),
          })
        }
      />
    </section>
  );
}
