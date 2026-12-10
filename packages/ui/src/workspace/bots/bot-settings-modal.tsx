'use client';

import type { Bot, BotUpdateInput } from '@kortix/sdk';
import { useProjectAccountId, useUpdateBot } from '@kortix/sdk/react';
import { GearSixIcon, LightningIcon, PencilSimpleIcon, SquaresFourIcon, UsersThreeIcon } from '@phosphor-icons/react';
import { type ComponentType, type KeyboardEvent, type ReactNode, type Ref, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

import { useTranslations } from '../../i18n';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { uiRoutes } from '../../lib/routes';
import { hasOpenFloatingLayer } from '../../lib/z-stack';
import { cn } from '../../lib/utils';
import { ActionBar, ActionBarDock } from '../../primitives/action-bar';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import Hint from '../../primitives/hint';
import { Input } from '../../primitives/input';
import { Modal, ModalContent, ModalTitle } from '../../primitives/modal';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../primitives/tabs';
import { errorToast } from '../../primitives/toast';
import { UiLink as Link } from '../../providers/ui-provider';
import { BotApps } from './bot-apps';
import { BotAccessPane } from './bot-modal-access';
import { BotCapabilitiesPane, useAvailableCapabilities } from './bot-modal-capabilities';
import { BotDriveRows } from './bot-modal-drive';
import { BotGeneralRows } from './bot-modal-general';
import { BotInstructionsField } from './bot-settings';
import { BOT_SETTINGS_CARD, BotSettingsRow } from './bot-settings-section';
import { BotMarkTile } from './bot-status';

/** `BOT_LIMITS` in `@kortix/api-contract` bots.ts. */
const NAME_MAX = 80;
const DESCRIPTION_MAX = 500;

/** The name and description fields that differ from the saved Bot, as a PATCH body. Pure. */
export function detailsChanges(bot: Pick<Bot, 'name' | 'description'>, draft: { name: string; description: string }): BotUpdateInput {
  return {
    ...(draft.name.trim() !== bot.name ? { name: draft.name.trim() } : {}),
    ...(draft.description.trim() !== bot.description ? { description: draft.description.trim() } : {}),
  };
}

export const BOT_SETTINGS_PANES = ['general', 'access', 'apps', 'capabilities'] as const;
export type BotSettingsPane = (typeof BOT_SETTINGS_PANES)[number];

/**
 * The panes of the built-in My Kortix: its prompt and model belong to the
 * platform, so General only shows them.
 */
const BUILTIN_PANES: readonly BotSettingsPane[] = ['general', 'capabilities'];

/**
 * The panes a viewer may open, in `BOT_SETTINGS_PANES` order. Every pane needs
 * `configure` (the Personal Bot's owner, or a person who may write agents);
 * without it there is none and the page shows no gear. The built-in My Kortix
 * offers General (read only) and Capabilities. Capabilities shows only while
 * a capability flag is on in the workspace (`capabilities`, default on). Apps
 * shows only to a viewer who may write agents (`apps`, default on): the
 * connector grant is the agent's, so a Personal Bot's owner without that
 * right would get a pane of locked switches. The Drive folder and the link
 * to the full agent page are rows of General. Pure.
 */
export function botSettingsPanes(
  bot: Pick<Bot, 'access' | 'builtin'>,
  { capabilities = true, apps = true }: { capabilities?: boolean; apps?: boolean } = {},
): BotSettingsPane[] {
  if (!bot.access.configure) return [];
  const panes = bot.builtin ? BOT_SETTINGS_PANES.filter((pane) => BUILTIN_PANES.includes(pane)) : [...BOT_SETTINGS_PANES];
  return panes.filter((pane) => (pane !== 'capabilities' || capabilities) && (pane !== 'apps' || apps));
}

/**
 * One rail row: the workspace Settings rail's recipe (32px, `px-2`, medium
 * label, `bg-hover` / `bg-active`), as Space settings draws it.
 */
const RAIL_ROW =
  'h-8 flex-none gap-2 rounded-md border-0 px-2 has-[>svg]:px-2 text-sm font-medium transition-none max-lg:w-auto lg:w-full lg:justify-start ' +
  'data-[state=inactive]:text-sidebar-foreground data-[state=active]:bg-active data-[state=active]:text-foreground hover:data-[state=inactive]:bg-hover [&_svg]:size-4';

type Icon = ComponentType<{ className?: string }>;

/**
 * The Bot modal: the agent's own configuration, agent first. A rail of panes
 * on the left, the open pane on the right.
 *
 * - General: the mark, name and description (each edited in place, saved at
 *   once), color and model (saved at once), the instructions, which are
 *   the agent's own prompt, then the Bot's Drive folder (`BotDriveRows`) and
 *   the link to the full agent page. The instructions draft lives here, above the
 *   panes, so a pane switch keeps it; while it differs from the saved Bot a
 *   floating bar offers Discard and Save (⌘Enter in the field saves too), and
 *   closing asks before the draft is lost.
 * - Access: Personal or Team, and sharing (`BotAccessPane`).
 * - Apps: the agent's connector grant (`BotApps`).
 * - Capabilities: per-Bot switches behind workspace flags (`BotCapabilitiesPane`),
 *   only while one of those flags is on.
 *
 * My Kortix (`builtin`): General shows its identity without a field, and only
 * Capabilities changes anything.
 */
export function BotSettingsModal({
  projectId,
  bot,
  pane,
  onPaneChange,
  onOpenChange,
}: {
  projectId: string;
  bot: Bot;
  /** The open pane; null: the dialog is closed. */
  pane: BotSettingsPane | null;
  onPaneChange: (pane: BotSettingsPane) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('botPage.modal');
  const tModal = useTranslations('bots.modal');
  const tPanel = useTranslations('botPage.panel');
  const update = useUpdateBot(projectId);
  const instructionsId = useId();
  const open = pane !== null;
  // While the flags load the pane stays, so the rail does not drop a row and add it back.
  const capabilities = useAvailableCapabilities(projectId);
  const accountId = useProjectAccountId(projectId);
  // Unknown while the permission loads: the pane stays until the answer is no.
  const writesAgents = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_AGENT_WRITE, { accountId }).allowed !== false;
  const allowed = botSettingsPanes(bot, {
    capabilities: capabilities.loading || capabilities.available.length > 0,
    apps: writesAgents,
  });
  const shown: BotSettingsPane = pane && allowed.includes(pane) ? pane : (allowed[0] ?? 'general');
  const builtin = !!bot.builtin;

  // The draft belongs to one Bot and one opening: a fresh draft each time the dialog opens.
  const [draft, setDraft] = useState<{ botId: string; value: string } | null>(null);
  const [openedFor, setOpenedFor] = useState<[boolean, string]>([open, bot.bot_id]);
  if (openedFor[0] !== open || openedFor[1] !== bot.bot_id) {
    setOpenedFor([open, bot.bot_id]);
    setDraft(null);
  }
  // The API could not read the agent's prompt file: the field shows what it has, read-only, and never sends instructions.
  const instructionsUnavailable = bot.instructions_unavailable === true;
  const instructions = draft?.botId === bot.bot_id && !instructionsUnavailable ? draft.value : bot.instructions;
  const dirty = !builtin && !instructionsUnavailable && instructions !== bot.instructions;
  const saving = update.isPending;
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // An inline field (name, description) is open: Escape cancels it, not the dialog.
  const inlineEditing = useRef(false);

  const save = () => {
    if (!dirty || saving) return;
    update.mutate(
      { botId: bot.bot_id, input: { instructions } },
      { onSuccess: () => setDraft(null), onError: () => errorToast(tPanel('saveFailed')) },
    );
  };
  // Every way out (the close button, Escape, a click outside) asks before an unsaved draft is lost.
  const requestClose = () => {
    if (saving) return;
    if (dirty) setConfirmDiscard(true);
    else onOpenChange(false);
  };

  const allPanes: Array<{ id: BotSettingsPane; label: string; icon: Icon }> = [
    { id: 'general', label: t('navGeneral'), icon: GearSixIcon },
    { id: 'access', label: tModal('nav.access'), icon: UsersThreeIcon },
    { id: 'apps', label: t('navApps'), icon: SquaresFourIcon },
    { id: 'capabilities', label: tModal('nav.capabilities'), icon: LightningIcon },
  ];
  const panes = allPanes.filter((entry) => allowed.includes(entry.id));

  const paneTitle = panes.find((entry) => entry.id === shown)?.label ?? t('navGeneral');
  const subtitles: Partial<Record<BotSettingsPane, string>> = {
    access: tModal('subtitle.access', { name: bot.name }),
    apps: tModal('subtitle.apps', { name: bot.name }),
    capabilities: tModal('subtitle.capabilities', { name: bot.name }),
  };
  const subtitle = subtitles[shown];
  const agentHref = uiRoutes().admin(projectId, `agents/${encodeURIComponent(bot.bot_id)}`);
  // Focus lands on the pane's title when the dialog opens, not on the first rail row.
  const titleRef = useRef<HTMLHeadingElement>(null);

  return (
    <>
      <Modal open={open} onOpenChange={(next) => (next ? onOpenChange(true) : requestClose())}>
        {/* The built-in × closes through `onOpenChange`, so it asks before an unsaved draft is lost too. */}
        <ModalContent
          variant="base"
          closeLabel={t('close')}
          aria-describedby={undefined}
          onEscapeKeyDown={(event: { preventDefault: () => void }) => {
            if (hasOpenFloatingLayer() || inlineEditing.current) event.preventDefault();
          }}
          onOpenAutoFocus={(event: Event) => {
            event.preventDefault();
            titleRef.current?.focus();
          }}
          className={cn(
            'flex flex-col space-y-0 overflow-hidden p-0',
            'max-lg:h-[92dvh] lg:h-[min(40rem,85vh)] lg:max-w-4xl',
            'lg:grid lg:grid-cols-[13rem_minmax(0,1fr)] lg:grid-rows-1',
          )}
        >
          <Tabs value={shown} onValueChange={(next) => onPaneChange(next as BotSettingsPane)} orientation="vertical" className="contents">
            {/* The rail: whose settings these are, then the panes. One left edge for the Bot row and every row's icon (px-2 inside a px-3 column). */}
            <aside className="bg-sidebar flex min-w-0 shrink-0 flex-col gap-4 border-b px-3 pt-5 pb-3 lg:border-r lg:border-b-0">
              <div className="flex h-8 shrink-0 items-center gap-2 px-2">
                <BotMarkTile bot={bot} />
                <ModalTitle className="text-foreground min-w-0 truncate text-sm font-medium">{bot.name}</ModalTitle>
              </div>
              <nav aria-label={t('title')} className="flex min-h-0 flex-row overflow-x-auto lg:flex-1 lg:flex-col lg:overflow-y-auto">
                <TabsList orientation="vertical" className="gap-px max-lg:w-auto max-lg:flex-row">
                  {panes.map(({ id, label, icon: PaneIcon }) => (
                    <TabsTrigger key={id} value={id} className={RAIL_ROW}>
                      <PaneIcon className="text-muted-foreground" />
                      {label}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </nav>
            </aside>

            <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
              {/* One header over every pane: its name and one line of fact when it has one. `pr-12` clears the dialog's ×. */}
              <header className="shrink-0 px-6 pt-6 pr-12 pb-4">
                <h2 ref={titleRef} tabIndex={-1} className="text-foreground truncate text-lg font-medium outline-none">
                  {paneTitle}
                </h2>
                {subtitle ? <p className="text-muted-foreground mt-1 text-sm text-pretty">{subtitle}</p> : null}
              </header>

              {allowed.includes('general') ? (
                <TabsContent value="general" className="min-h-0 flex-1 overflow-y-auto">
                  {/* Bottom room for the floating Save bar, so it never covers the last row. */}
                  <div className="space-y-6 px-6 pb-24">
                    <IdentityHero
                      projectId={projectId}
                      bot={bot}
                      readOnly={builtin}
                      onEditingChange={(editing) => (inlineEditing.current = editing)}
                    />
                    {builtin ? (
                      <p className="text-muted-foreground text-sm text-pretty">{tModal('builtinNote', { name: bot.name })}</p>
                    ) : (
                      <>
                        <BotGeneralRows projectId={projectId} bot={bot} />
                        <section className="space-y-2" aria-labelledby={`${instructionsId}-label`}>
                          <h3 id={`${instructionsId}-label`} className="text-foreground text-sm font-medium">
                            {t('instructions')}
                          </h3>
                          <BotInstructionsField
                            id={instructionsId}
                            labelledBy={`${instructionsId}-label`}
                            value={instructions}
                            onChange={(value) => setDraft({ botId: bot.bot_id, value })}
                            onSave={save}
                            disabled={saving}
                            readOnly={instructionsUnavailable}
                          />
                          {instructionsUnavailable ? (
                            <p className="text-muted-foreground text-xs text-pretty">{t('instructionsUnavailable')}</p>
                          ) : null}
                        </section>
                        <div className={BOT_SETTINGS_CARD}>
                          <BotDriveRows projectId={projectId} bot={bot} />
                          <BotSettingsRow label={tModal('advanced.title')} description={tModal('advanced.hint', { name: bot.name })}>
                            {agentHref ? (
                              <Button asChild variant="secondary" size="sm">
                                <Link href={agentHref}>{tModal('advanced.open')}</Link>
                              </Button>
                            ) : null}
                          </BotSettingsRow>
                        </div>
                      </>
                    )}
                  </div>
                </TabsContent>
              ) : null}
              {allowed.includes('access') ? (
                <PaneContent value="access">
                  <BotAccessPane projectId={projectId} bot={bot} />
                </PaneContent>
              ) : null}
              {allowed.includes('apps') ? (
                <PaneContent value="apps">
                  <BotApps projectId={projectId} bot={bot} />
                </PaneContent>
              ) : null}
              {allowed.includes('capabilities') ? (
                <PaneContent value="capabilities">
                  <BotCapabilitiesPane projectId={projectId} bot={bot} />
                </PaneContent>
              ) : null}

              {/* Save shows only while there is something to save, over whichever pane is open. */}
              {dirty ? (
                <ActionBarDock>
                  <ActionBar
                    title={tPanel('unsaved')}
                    busy={saving}
                    actions={[
                      { id: 'discard', label: tPanel('discard'), onSelect: () => setDraft(null) },
                      { id: 'save', label: tPanel('save'), emphasis: 'primary', kbd: ['mod', 'Enter'], loading: saving, onSelect: save },
                    ]}
                  />
                </ActionBarDock>
              ) : null}
            </div>
          </Tabs>
        </ModalContent>
      </Modal>
      <ConfirmDialog
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title={t('discardTitle')}
        description={t('discardDescription')}
        confirmLabel={tPanel('discard')}
        confirmVariant="destructive"
        onConfirm={() => {
          setConfirmDiscard(false);
          setDraft(null);
          onOpenChange(false);
        }}
      />
    </>
  );
}

/** A pane that scrolls on its own, on the header's inset. */
function PaneContent({ value, children }: { value: BotSettingsPane; children: ReactNode }) {
  return (
    <TabsContent value={value} className="min-h-0 flex-1 overflow-y-auto">
      <div className="px-6 pb-8">{children}</div>
    </TabsContent>
  );
}

/**
 * The Bot's face: its mark large on a soft fill, then its name and its one-line
 * description (the agent's `title` and `description`). Each opens in place as
 * a field on click (or the pencil): Enter or leaving the field saves at once,
 * Escape cancels. `readOnly` (My Kortix) shows both as plain text.
 */
function IdentityHero({
  projectId,
  bot,
  readOnly,
  onEditingChange,
}: {
  projectId: string;
  bot: Bot;
  readOnly: boolean;
  onEditingChange: (editing: boolean) => void;
}) {
  const t = useTranslations('botPage.modal');
  const tDetails = useTranslations('botPage.details');
  const update = useUpdateBot(projectId);
  const [editing, setEditingState] = useState<'name' | 'description' | null>(null);
  // A field closed from the keyboard hands focus back to its value. The value must be on
  // the page and focused before the dialog sees focus fall to the page body: it then
  // moves focus to the whole dialog and draws a ring around it.
  const nameValue = useRef<HTMLButtonElement>(null);
  const descriptionValue = useRef<HTMLButtonElement>(null);
  const setEditing = (next: 'name' | 'description' | null) => {
    setEditingState(next);
    onEditingChange(next !== null);
  };

  const close = (field: 'name' | 'description', byKey: boolean) => {
    if (!byKey) return setEditing(null);
    flushSync(() => setEditing(null));
    (field === 'name' ? nameValue : descriptionValue).current?.focus();
  };

  const commit = (field: 'name' | 'description', value: string, byKey: boolean) => {
    close(field, byKey);
    if (field === 'name' && !value.trim()) {
      errorToast(tDetails('nameRequired'));
      return;
    }
    const changes = detailsChanges(bot, {
      name: field === 'name' ? value : bot.name,
      description: field === 'description' ? value : bot.description,
    });
    if (Object.keys(changes).length === 0) return;
    update.mutate({ botId: bot.bot_id, input: changes }, { onError: () => errorToast(tDetails('failed')) });
  };

  return (
    <div className="bg-muted flex flex-col items-center gap-3 rounded-md px-6 pt-6 pb-5 text-center">
      <BotMarkTile bot={bot} size={42} />
      <div className="flex w-full max-w-md min-w-0 flex-col items-center gap-1">
        {editing === 'name' ? (
          <InlineField
            initial={bot.name}
            maxLength={NAME_MAX}
            label={tDetails('nameLabel')}
            className="h-9 text-center text-xl font-medium"
            onCommit={(value, byKey) => commit('name', value, byKey)}
            onCancel={(byKey) => close('name', byKey)}
          />
        ) : (
          <InlineText
            label={t('editName')}
            disabled={readOnly}
            ref={nameValue}
            className="text-foreground h-9 text-xl font-medium"
            onEdit={() => setEditing('name')}
          >
            {bot.name}
          </InlineText>
        )}
        {editing === 'description' ? (
          <InlineField
            initial={bot.description}
            maxLength={DESCRIPTION_MAX}
            label={tDetails('descriptionLabel')}
            placeholder={tDetails('descriptionPlaceholder')}
            className="h-8 text-center text-sm"
            onCommit={(value, byKey) => commit('description', value, byKey)}
            onCancel={(byKey) => close('description', byKey)}
          />
        ) : (
          <InlineText
            label={t('editDescription')}
            disabled={readOnly}
            ref={descriptionValue}
            className="text-muted-foreground h-8 text-sm"
            onEdit={() => setEditing('description')}
          >
            {bot.description || t('addDescription')}
          </InlineText>
        )}
      </div>
    </div>
  );
}

/** A value that turns into a field on click: the text, then a pencil that says so. */
function InlineText({
  ref,
  label,
  disabled,
  className,
  onEdit,
  children,
}: {
  ref?: Ref<HTMLButtonElement>;
  label: string;
  disabled?: boolean;
  className?: string;
  onEdit: () => void;
  children: ReactNode;
}) {
  if (disabled) {
    return <p className={cn('flex max-w-full min-w-0 items-center px-2', className)}><span className="truncate">{children}</span></p>;
  }
  return (
    <Hint label={label} side="bottom">
      <button
        ref={ref}
        type="button"
        onClick={onEdit}
        className={cn(
          'hover:bg-hover focus-visible:ring-ring duration-fast flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-2 transition-colors outline-none focus-visible:ring-2',
          className,
        )}
      >
        <span className="sr-only">{label}: </span>
        <span className="truncate">{children}</span>
        <PencilSimpleIcon aria-hidden className="text-muted-foreground size-4 shrink-0" />
      </button>
    </Hint>
  );
}

/** The field an `InlineText` turns into. Enter or blur commits; Escape cancels. */
function InlineField({
  initial,
  maxLength,
  label,
  placeholder,
  className,
  onCommit,
  onCancel,
}: {
  initial: string;
  maxLength: number;
  label: string;
  placeholder?: string;
  className?: string;
  /** `byKey`: closed with Enter or Escape, so focus goes back to the value. */
  onCommit: (value: string, byKey: boolean) => void;
  onCancel: (byKey: boolean) => void;
}) {
  const [value, setValue] = useState(initial);
  // Escape cancels, and the blur that follows must not save.
  const done = useRef(false);
  const finish = (save: boolean, byKey: boolean) => {
    if (done.current) return;
    done.current = true;
    if (save) onCommit(value, byKey);
    else onCancel(byKey);
  };
  return (
    <Input
      autoFocus
      autoComplete="off"
      aria-label={label}
      value={value}
      maxLength={maxLength}
      placeholder={placeholder}
      className={cn('w-full', className)}
      onFocus={(event) => event.currentTarget.select()}
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => finish(true, false)}
      onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          finish(true, true);
        } else if (event.key === 'Escape') {
          // The field's Escape, not the dialog's.
          event.preventDefault();
          event.stopPropagation();
          finish(false, true);
        }
      }}
    />
  );
}
