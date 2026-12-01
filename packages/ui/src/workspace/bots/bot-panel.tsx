'use client';

import type { Bot } from '@kortix/sdk';
import { useUpdateBot, type UseSessionResult } from '@kortix/sdk/react';
import { PencilSimpleIcon } from '@phosphor-icons/react';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { Close } from '../../icons/close';
import { AgentMark } from '../../internal/components/agent-mark';
import { ActionBar, ActionBarDock } from '../../primitives/action-bar';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../primitives/tabs';
import { errorToast } from '../../primitives/toast';
import { BotApps } from './bot-apps';
import { BotEditDetailsDialog } from './bot-edit-details-dialog';
import { BotInbox } from './bot-inbox';
import { BotMedia } from './bot-media';
import { BotRuns } from './bot-runs';
import { BotSettings } from './bot-settings';
import { BotNeedsYouBadge, botMarkSlug } from './bot-status';

export type BotPanelTab = 'needs' | 'work' | 'media' | 'apps' | 'settings';

/** The tabs only a person who can configure the Bot sees. */
const CONFIGURE_TABS: ReadonlySet<BotPanelTab> = new Set(['apps', 'settings']);

/**
 * The Bot's details, on the right of its chat: the Bot's identity (with
 * "Edit details" for a person who can configure it), then Needs you (what
 * the Bot asks the viewer), Work (its runs), Media (what it produced) and,
 * for a person who can configure it, Apps and Settings. The instructions
 * draft is held here, so a tab switch keeps an edit; while it differs from
 * the saved Bot a floating bar offers Discard and Save. Switches and selects
 * save at once.
 */
export function BotPanel({
  projectId,
  bot,
  session,
  tab,
  onTabChange,
  onClose,
  onOpenFile,
}: {
  projectId: string;
  bot: Bot;
  /** The viewer's chat with the Bot, for Media; absent while it opens. */
  session?: UseSessionResult;
  tab: BotPanelTab;
  onTabChange: (tab: BotPanelTab) => void;
  onClose: () => void;
  /** Show a workspace file (an inbox link, a memory path, a result) in the panel's file mode. */
  onOpenFile: (path: string) => void;
}) {
  const t = useTranslations('botPage.panel');
  const tTabs = useTranslations('botPage');
  const update = useUpdateBot(projectId);
  const configure = bot.access.configure;
  // A viewer who cannot configure the Bot has no Apps or Settings tab to land on.
  const current = CONFIGURE_TABS.has(tab) && !configure ? 'needs' : tab;
  const waiting = bot.archived_at ? 0 : bot.open_inbox_count;
  const [editing, setEditing] = useState(false);

  // The draft belongs to one Bot: another Bot's panel starts from its own saved copy.
  const [draft, setDraftState] = useState<{ botId: string; value: string } | null>(null);
  const instructions = draft?.botId === bot.bot_id ? draft.value : bot.instructions;
  const dirty = instructions !== bot.instructions;
  // This hook saves only the instructions; switches and selects save through their own.
  const saving = update.isPending;

  const discard = () => setDraftState(null);
  const save = () => {
    if (!dirty || update.isPending) return;
    update.mutate(
      { botId: bot.bot_id, input: { instructions } },
      { onSuccess: () => setDraftState(null), onError: () => errorToast(t('saveFailed')) },
    );
  };

  return (
    <aside aria-label={t('label', { name: bot.name })} className="bg-background relative flex min-h-0 w-full flex-1 flex-col">
      <div className="kx-titlebar-row border-border relative flex shrink-0 items-center gap-2 border-b px-2">
        <div className="kx-titlebar-tabs flex h-10 min-w-0 flex-1 items-center px-3">
          <h2 className="text-sm font-medium">{t('title')}</h2>
        </div>
        <Hint label={t('close')} side="bottom">
          <Button variant="ghost" size="icon-base" aria-label={t('close')} onClick={onClose}>
            <Close />
          </Button>
        </Hint>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex flex-col items-center gap-2 px-6 pt-6 pb-6 text-center">
          <AgentMark slug={botMarkSlug(bot)} label={bot.name} size={28} />
          {configure ? (
            // A spacer the pencil's size on the left keeps the name on the centre line.
            <div className="flex w-full min-w-0 items-center justify-center gap-1">
              <span aria-hidden className="size-6 shrink-0" />
              <h3 className="min-w-0 truncate text-lg font-semibold">{bot.name}</h3>
              <Hint label={t('editDetails')} side="bottom">
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="text-muted-foreground shrink-0"
                  aria-label={t('editDetails')}
                  onClick={() => setEditing(true)}
                >
                  <PencilSimpleIcon />
                </Button>
              </Hint>
            </div>
          ) : (
            <h3 className="w-full truncate text-lg font-semibold">{bot.name}</h3>
          )}
          {bot.description ? <p className="text-muted-foreground line-clamp-2 text-sm text-pretty">{bot.description}</p> : null}
        </div>
        <Tabs value={current} onValueChange={(next) => onTabChange(next as BotPanelTab)} className="gap-0">
          {/* Small button tabs (the sidebar's secondary tabs) in a bordered row; `px-2.5` on the
              row puts the first label on the panel's content edge, as the header's. */}
          <div className="border-border flex shrink-0 items-center border-b px-2.5 py-2">
            <TabsList variant="secondary" size="sm" className="w-full justify-start gap-0.5 overflow-x-auto">
              <TabsTrigger value="needs" className="w-fit flex-none gap-1.5 px-2.5">
                {tTabs('tabs.needsYou')}
                {waiting > 0 ? <BotNeedsYouBadge count={waiting} /> : null}
              </TabsTrigger>
              <TabsTrigger value="work" className="w-fit flex-none px-2.5">
                {tTabs('tabs.work')}
              </TabsTrigger>
              <TabsTrigger value="media" className="w-fit flex-none px-2.5">
                {tTabs('tabs.media')}
              </TabsTrigger>
              {configure ? (
                <>
                  <TabsTrigger value="apps" className="w-fit flex-none px-2.5">
                    {tTabs('tabs.apps')}
                  </TabsTrigger>
                  <TabsTrigger value="settings" className="w-fit flex-none px-2.5">
                    {tTabs('tabs.settings')}
                  </TabsTrigger>
                </>
              ) : null}
            </TabsList>
          </div>
          <TabsContent value="needs">
            <BotInbox projectId={projectId} bot={bot} onOpenFile={onOpenFile} />
          </TabsContent>
          <TabsContent value="work">
            <BotRuns projectId={projectId} bot={bot} />
          </TabsContent>
          <TabsContent value="media">
            <BotMedia projectId={projectId} bot={bot} session={session} onOpenFile={onOpenFile} />
          </TabsContent>
          {configure ? (
            <>
              <TabsContent value="apps">
                <BotApps projectId={projectId} bot={bot} />
              </TabsContent>
              <TabsContent value="settings" className={dirty ? 'pb-20' : undefined}>
                <BotSettings
                  projectId={projectId}
                  bot={bot}
                  instructions={instructions}
                  onInstructionsChange={(next) => setDraftState({ botId: bot.bot_id, value: next })}
                  saving={saving}
                  onSave={save}
                />
              </TabsContent>
            </>
          ) : null}
        </Tabs>
      </div>
      {configure && dirty ? (
        <ActionBarDock>
          <ActionBar
            title={t('unsaved')}
            busy={saving}
            actions={[
              { id: 'discard', label: t('discard'), onSelect: discard },
              { id: 'save', label: t('save'), emphasis: 'primary', kbd: ['mod', 'Enter'], loading: saving, onSelect: save },
            ]}
          />
        </ActionBarDock>
      ) : null}
      {configure ? <BotEditDetailsDialog projectId={projectId} bot={bot} open={editing} onOpenChange={setEditing} /> : null}
    </aside>
  );
}
