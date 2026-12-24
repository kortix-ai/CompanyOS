'use client';

import type { Bot } from '@kortix/sdk';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  DotsThreeIcon,
  FolderSimpleIcon,
  PencilSimpleIcon,
  PlusIcon,
  RowsPlusBottomIcon,
  SquaresFourIcon,
  TrashIcon,
} from '@phosphor-icons/react';
import { lazy, Suspense, useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';

import { useMountAfterOpen } from '../../hooks/use-lazy-dialog';
import { useLocale, useTranslations } from '../../i18n';
import { CaretRightSolidIcon } from '../../icons/caret-right-solid';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { HoverPrefetchLink } from '../../internal/components/hover-prefetch-link';
import { isMyKortixBot } from '../../lib/bot-identity';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import Hint from '../../primitives/hint';
import { SidebarMenuButton, SidebarMenuItem, useOptionalSidebar } from '../../primitives/sidebar';
import { Skeleton } from '../../primitives/skeleton';
import { StatusDot } from '../../primitives/status';
import { UiLink as Link } from '../../providers/ui-provider';
import { AgentSectionRows } from './agent-section-nav';
import {
  entryAbove,
  fileAgent,
  headingsOf,
  lineStep,
  moveGroupOnto,
  moveLine,
  placeAgents,
  removeLine,
  removeSection,
  REST_ROW,
  TOP_GROUP,
  updateAgentGroups,
  useAgentGroups,
  useRestFolded,
  type AgentGroup,
  type PlacedAgents,
} from './agent-groups';
import { botRowSignal, type BotRowSignal } from './bot-nav-model';
import { BotRailAgentFilter } from './bot-rail-panel';
import { useBotRailView } from './bot-rail-state';
import { BotRowMenu, plainPreview, useBotOpenIntent } from './bot-sidebar-list';
import { BOT_SIGNAL_TONE, useBotRowPreview } from './bot-status';
import { MyKortixHoverCard } from './my-kortix-hover-card';

const QuickAgentDialog = lazy(() =>
  import('../../customize/agents/quick-agent-dialog').then((m) => ({ default: m.QuickAgentDialog })),
);

/** What a dragged row or section heading carries. The type is all `dragover` may read. */
const AGENT_DRAG = 'application/x-kortix-agent';
const GROUP_DRAG = 'application/x-kortix-agent-group';
const LINE_DRAG = 'application/x-kortix-agent-line';
const NAME_MAX = 40;
/** The radio value of "in no section": no section has it as its id. */
const NO_GROUP = '';

/** Runs a move once the menu it was chosen in has closed: the move takes the row, and its menu, to another section. */
const afterMenuCloses = (run: () => void) => window.setTimeout(run);

/** A state in words, for one row or for the Agents a folded section hides. */
function signalWords(t: ReturnType<typeof useTranslations>, signal: BotRowSignal, bots: readonly Bot[]): string {
  const sum = (count: (bot: Bot) => number) => Math.max(1, bots.reduce((total, bot) => total + count(bot), 0));
  if (signal === 'needs_you') return t('stateWaiting', { count: sum((bot) => bot.needs_you_count ?? 0) });
  if (signal === 'working') return t('stateWorking', { count: sum((bot) => bot.working_count ?? 0) });
  return t('stateReply');
}

/** Every place in the list an Agent can go, top to bottom. */
function placesOf(t: ReturnType<typeof useTranslations>, groups: readonly AgentGroup[]): { value: string; label: string }[] {
  const lines = groups.filter((group) => group.name === '');
  const below = (id: string) => (lines.length > 1 ? `${t('belowDivider')} ${lines.findIndex((line) => line.id === id) + 1}` : t('belowDivider'));
  return [
    { value: TOP_GROUP, label: t('topOfList') },
    ...groups.map((group) => ({ value: group.id, label: group.name || below(group.id) })),
    // Under a last line stand the Agents in none: one place, not two.
    ...(groups[groups.length - 1]?.name ? [{ value: NO_GROUP, label: t('otherAgents') }] : []),
  ];
}

/** How long ago, as short as the language allows: `5m`, `17h`, `2d`, then a date. */
function shortAge(at: string | undefined, locale: string): string | null {
  const then = at ? new Date(at).getTime() : Number.NaN;
  if (Number.isNaN(then)) return null;
  const minutes = Math.max(1, Math.floor((Date.now() - then) / 60_000));
  const unit = (value: number, name: 'minute' | 'hour' | 'day') =>
    new Intl.NumberFormat(locale, { style: 'unit', unit: name, unitDisplay: 'narrow' }).format(value);
  if (minutes < 60) return unit(minutes, 'minute');
  if (minutes < 24 * 60) return unit(Math.floor(minutes / 60), 'hour');
  if (minutes < 30 * 24 * 60) return unit(Math.floor(minutes / (24 * 60)), 'day');
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(then);
}

/**
 * One Agent: its mark with its state on the corner, its name over its last
 * message, and when that was. The state is one plain dot; its words are the
 * row's hint and accessible name, and the Status filter lists all three.
 * Compact view keeps the mark, the state and the name on one line.
 */
function AgentRow({
  projectId,
  bot,
  open,
  entry,
  groups,
  onNewGroup,
}: {
  projectId: string;
  bot: Bot;
  open: boolean;
  /** Where it stands: an entry's id, or `NO_GROUP`. */
  entry: string;
  groups: readonly AgentGroup[];
  onNewGroup: (botId: string) => void;
}) {
  const t = useTranslations('botPage.sidebar');
  const locale = useLocale();
  const { compact } = useBotRailView();
  const sidebar = useOptionalSidebar();
  const intent = useBotOpenIntent(projectId, bot.bot_id);
  const raw = useBotRowPreview(bot);
  const href = uiRoutes().bots?.(projectId, bot.bot_id);
  if (!href) return null;
  const signal = botRowSignal(bot);
  const words = signal ? signalWords(t, signal, [bot]) : null;

  const button = (
    <SidebarMenuButton
      asChild
      isActive={open}
      className={cn(
        'text-sidebar-foreground px-2 select-none [&_[data-slot=agent-mark]>svg]:size-auto!',
        compact ? 'gap-2' : 'h-12 gap-2.5',
      )}
    >
      <HoverPrefetchLink
        {...intent}
        href={href}
        prefetch
        data-bot-row=""
        aria-current={open ? 'page' : undefined}
        aria-label={words ? `${bot.name}, ${words}` : bot.name}
        onDragStart={(event: DragEvent) => {
          event.dataTransfer.setData(AGENT_DRAG, bot.bot_id);
          // A link drag allows only copy and link by default; a drop here is a move.
          event.dataTransfer.effectAllowed = 'all';
        }}
        onClick={() => {
          if (sidebar?.isMobile) sidebar.setOpenMobile(false);
        }}
      >
        <span className="relative flex shrink-0">
          {compact ? (
            <BotMarkTile bot={bot} tile={18} className="-mx-px size-[calc(var(--spacing)*4+2px)]!" />
          ) : (
            <BotMarkTile bot={bot} size={21} tile={28} />
          )}
          {signal ? (
            <span className="bg-sidebar absolute -right-1 -bottom-1 flex rounded-full p-0.5">
              <StatusDot tone={BOT_SIGNAL_TONE[signal]} className="size-2" />
            </span>
          ) : null}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-sm leading-tight">{bot.name}</span>
          {compact ? null : (
            <span className="text-muted-foreground truncate text-xs leading-tight font-normal">
              {raw ? plainPreview(raw) : t('noMessages')}
            </span>
          )}
        </span>
        {/* The row's ⋯ takes the time's place on hover; on a phone it always shows, so the time stands beside it. */}
        <span className="text-muted-foreground flex min-w-4 shrink-0 justify-end text-xs max-md:mr-6 font-normal tabular-nums md:group-focus-within/menu-item:opacity-0 md:group-hover/menu-item:opacity-0 md:group-has-[[aria-expanded=true]]/menu-item:opacity-0">
          {compact ? null : shortAge(bot.last_message?.at, locale)}
        </span>
      </HoverPrefetchLink>
    </SidebarMenuButton>
  );
  return (
    <SidebarMenuItem>
      {isMyKortixBot(bot) ? (
        <MyKortixHoverCard projectId={projectId} botId={bot.bot_id} side="right" align="start">
          {button}
        </MyKortixHoverCard>
      ) : words ? (
        <Hint label={words} side="right">
          {button}
        </Hint>
      ) : (
        button
      )}
      <BotRowMenu
        projectId={projectId}
        bot={bot}
        href={href}
        compact
        extra={
          // Dragging needs a mouse: the same move, for the keyboard and for touch.
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <FolderSimpleIcon />
              {t('moveToSection')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-w-60">
              {groups.length > 0 ? (
                <>
                  <DropdownMenuRadioGroup
                    value={entry}
                    onValueChange={(value) =>
                      afterMenuCloses(() =>
                        updateAgentGroups(projectId, (all) => fileAgent(all, bot.bot_id, value === NO_GROUP ? null : value)),
                      )
                    }
                  >
                    {placesOf(t, groups).map((place) => (
                      <DropdownMenuRadioItem key={place.value} value={place.value}>
                        <span className="truncate">{place.label}</span>
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                  <DropdownMenuSeparator />
                </>
              ) : null}
              <DropdownMenuItem onSelect={() => afterMenuCloses(() => onNewGroup(bot.bot_id))}>
                <PlusIcon />
                {t('newSection')}
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        }
      />
    </SidebarMenuItem>
  );
}

/** The name field of a new or renamed section. Enter or leaving it keeps the name, Escape does not. */
function GroupNameField({ name, onDone }: { name: string; onDone: (name: string | null) => void }) {
  const t = useTranslations('botPage.sidebar');
  const field = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  // The menu that opened it hands its focus back first; the frame after belongs to the field, its name selected so typing replaces it.
  useEffect(() => {
    const frame = requestAnimationFrame(() => field.current?.select());
    return () => cancelAnimationFrame(frame);
  }, []);
  const finish = (value: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(value);
  };
  return (
    <input
      ref={field}
      type="text"
      defaultValue={name}
      maxLength={NAME_MAX}
      placeholder={t('sectionName')}
      aria-label={t('sectionName')}
      onBlur={(event) => finish(event.target.value.trim())}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key !== 'Enter' && event.key !== 'Escape') return;
        // The key ends here: Chrome hangs when its default action outlives the field this removes.
        event.preventDefault();
        finish(event.key === 'Enter' ? event.currentTarget.value.trim() : null);
      }}
      className="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-base outline-hidden md:text-xs"
    />
  );
}

/** Where a drop would land: in an entry, on a section's place, or, for a line, above or below a row. */
type DropPlace = { kind: 'agent' | 'section'; entry: string } | { kind: 'line'; row: string; below: boolean };

const samePlace = (a: DropPlace | null, b: DropPlace | null) => JSON.stringify(a) === JSON.stringify(b);

const LINE_MARK = 'before:bg-foreground/40 before:pointer-events-none before:absolute before:inset-x-2 before:z-10 before:h-0.5 before:rounded-full';
/** The mark of a line about to land on this row's edge. */
const lineMark = (over: DropPlace | null, row: string) =>
  over?.kind === 'line' && over.row === row ? cn(LINE_MARK, over.below ? 'before:-bottom-0.5' : 'before:-top-0.5') : null;

/**
 * One stretch of the list: a heading and the Agents under it, or the Agents at
 * the top. It takes a dropped Agent, a section and a line. The upper half of a
 * line belongs to the stretch above it, so a drop there lands above the line.
 */
function DropBlock({
  entry,
  above,
  over,
  onOver,
  onDropped,
  label,
  empty,
  children,
}: {
  entry: string;
  /** The stretch above, when this one starts with a line. */
  above?: string;
  over: DropPlace | null;
  onOver: (place: DropPlace | null) => void;
  onDropped: (place: DropPlace, id: string) => void;
  label?: string;
  /** It draws nothing: a drop here shows as a mark, not as a fill. */
  empty?: boolean;
  children: ReactNode;
}) {
  const placeOf = (event: DragEvent<HTMLElement>): { place: DropPlace; type: string } | null => {
    const { types } = event.dataTransfer;
    const row = (event.target as HTMLElement).closest<HTMLElement>('[data-list-row]');
    const box = row?.getBoundingClientRect();
    const below = !!box && event.clientY > box.top + box.height / 2;
    const key = row?.dataset.listRow;
    if (types.includes(AGENT_DRAG))
      return { type: AGENT_DRAG, place: { kind: 'agent', entry: above !== undefined && key === entry && !below ? above : entry } };
    if (types.includes(GROUP_DRAG) && entry !== TOP_GROUP && entry !== NO_GROUP) return { type: GROUP_DRAG, place: { kind: 'section', entry } };
    if (!types.includes(LINE_DRAG)) return null;
    // Nothing divides "Other agents": a line stops at its heading.
    if (entry === NO_GROUP) return { type: LINE_DRAG, place: { kind: 'line', row: REST_ROW, below: false } };
    return key ? { type: LINE_DRAG, place: { kind: 'line', row: key, below } } : null;
  };
  const filled = over?.kind === 'agent' && over.entry === entry;
  return (
    <li
      onDragOver={(event) => {
        const hit = placeOf(event);
        if (!hit) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        if (!samePlace(over, hit.place)) onOver(hit.place);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onOver(null);
      }}
      onDrop={(event) => {
        const hit = placeOf(event);
        onOver(null);
        if (!hit) return;
        event.preventDefault();
        onDropped(hit.place, event.dataTransfer.getData(hit.type));
      }}
      className={cn(
        'relative rounded-lg',
        entry !== TOP_GROUP && 'mt-1',
        filled && (empty ? cn(LINE_MARK, 'before:top-0') : 'bg-sidebar-accent'),
        over?.kind === 'section' && over.entry === entry && cn(LINE_MARK, 'before:top-0'),
      )}
    >
      <ul aria-label={label} className="flex flex-col gap-0.5">
        {children}
      </ul>
    </li>
  );
}

/**
 * A section's name: it folds the section. Folded, it stands for the Agents it
 * hides: how many, the state that matters most, and the brighter ink when the
 * open Agent is one of them.
 */
function FoldButton({
  name,
  folded,
  hidden,
  openBotId,
  onFold,
}: {
  name: string;
  folded: boolean;
  /** The section's Agents. */
  hidden: readonly Bot[];
  openBotId: string | null;
  onFold: (folded: boolean) => void;
}) {
  const t = useTranslations('botPage.sidebar');
  const signals = folded ? hidden.map((bot) => botRowSignal(bot)) : [];
  const signal = (['needs_you', 'unread', 'working'] as const).find((entry) => signals.includes(entry));
  return (
    <button
      type="button"
      aria-expanded={!folded}
      aria-label={signal ? `${name}, ${signalWords(t, signal, hidden)}` : name}
      onClick={() => onFold(!folded)}
      className={cn(
        'hover:text-foreground focus-visible:ring-sidebar-ring flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-lg px-2 text-xs outline-hidden select-none focus-visible:ring-2',
        folded && hidden.some((bot) => bot.bot_id === openBotId) ? 'text-foreground' : 'text-muted-foreground',
      )}
    >
      <span className="truncate">{name}</span>
      <CaretRightSolidIcon
        aria-hidden
        className={cn(
          'size-3.5 shrink-0',
          !folded && 'rotate-90 md:opacity-0 md:group-hover/heading:opacity-100 md:group-has-[:focus-visible]/heading:opacity-100',
        )}
      />
      {folded && hidden.length > 0 ? <span className="tabular-nums">{hidden.length}</span> : null}
      {signal ? <StatusDot tone={BOT_SIGNAL_TONE[signal]} className="ml-1 size-2" /> : null}
    </button>
  );
}

/** A section's heading: its name folds it, or a plain line with no name. Dragging it moves it, ⋯ holds the rest. */
function GroupHeading({
  projectId,
  group,
  members,
  openBotId,
  index,
  groups,
  placed,
  mark,
  naming,
  fresh,
  onNaming,
}: {
  projectId: string;
  group: AgentGroup;
  members: readonly Bot[];
  openBotId: string | null;
  index: number;
  /** The headings, in order. */
  groups: readonly AgentGroup[];
  placed: PlacedAgents<Bot>;
  /** The mark of a line about to land here. */
  mark: string | null;
  naming: boolean;
  /** Its first name is being typed: it did not exist before. */
  fresh: boolean;
  onNaming: (id: string | null) => void;
}) {
  const t = useTranslations('botPage.sidebar');
  const name = group.name || t('divider');
  const all = useAgentGroups(projectId);
  const patch = (change: Partial<AgentGroup>) =>
    updateAgentGroups(projectId, (now) => now.map((entry) => (entry.id === group.id ? { ...entry, ...change } : entry)));
  // A section moves with its Agents, past a whole stretch. A line moves alone, past one row, and the Agents stay.
  const isLine = !group.name;
  const stepOf = (down: boolean) =>
    isLine ? lineStep(all, placed, group.id, down) : (groups[index + (down ? 1 : -1)]?.id ?? null);
  const up = stepOf(false);
  const down = stepOf(true);
  const move = (onto: string | null, below: boolean) =>
    onto && updateAgentGroups(projectId, (now) => (isLine ? moveLine(now, placed, group.id, onto, below) : moveGroupOnto(now, group.id, onto)));
  // Rename opens a field where the menu's button was: the menu must not take the focus back.
  const renaming = useRef(false);

  return (
    <SidebarMenuItem
      data-list-row={group.id}
      // Not while its name is typed: the drag would take the pointer from the text.
      draggable={!naming}
      onDragStart={(event) => {
        event.dataTransfer.setData(isLine ? LINE_DRAG : GROUP_DRAG, group.id);
        event.dataTransfer.effectAllowed = 'move';
      }}
      className={cn(
        'group/heading relative flex items-center select-none [&[draggable=true]]:cursor-grab [&[draggable=true]]:active:cursor-grabbing',
        group.name || naming ? 'h-8' : 'h-6',
        mark,
      )}
    >
      {/* Only the name swaps. The menu stays mounted: Rename is chosen in it, and a menu removed while it closes keeps the page's focus. */}
      {naming ? (
        <span className="flex h-full min-w-0 flex-1 items-center px-2">
          <GroupNameField
            name={group.name}
            onDone={(value) => {
              if (value !== null) patch({ name: value });
              // Escape on a section made a moment ago takes it back.
              else if (fresh) updateAgentGroups(projectId, (now) => removeSection(now, group.id));
              onNaming(null);
            }}
          />
        </span>
      ) : group.name ? (
        <FoldButton
          name={name}
          folded={group.folded}
          hidden={members}
          openBotId={openBotId}
          onFold={(folded) => patch({ folded })}
        />
      ) : (
        <span role="separator" className="bg-border mx-2 h-px flex-1 max-md:mr-9" />
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t('sectionOptions', { name })}
            className="text-muted-foreground hover:text-foreground bg-sidebar absolute right-1 md:opacity-0 md:group-hover/heading:opacity-100 md:focus-visible:opacity-100 md:aria-expanded:opacity-100"
          >
            <DotsThreeIcon weight="bold" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side="right"
          align="start"
          onCloseAutoFocus={(event) => {
            if (renaming.current) event.preventDefault();
            renaming.current = false;
          }}
        >
          <DropdownMenuItem
            onSelect={() => {
              renaming.current = true;
              onNaming(group.id);
            }}
          >
            <PencilSimpleIcon />
            {t('renameSection')}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={up === null} onSelect={() => afterMenuCloses(() => move(up, false))}>
            <ArrowUpIcon />
            {t('moveUp')}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={down === null} onSelect={() => afterMenuCloses(() => move(down, true))}>
            <ArrowDownIcon />
            {t('moveDown')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {/* No question first: its Agents stay in the list. */}
          <DropdownMenuItem
            onSelect={() =>
              afterMenuCloses(() =>
                updateAgentGroups(projectId, (now) => (isLine ? removeLine(now, placed, group.id) : removeSection(now, group.id))),
              )
            }
          >
            <TrashIcon />
            {t(isLine ? 'removeDivider' : 'removeSection')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarMenuItem>
  );
}

/** Rows in the loaded shape: the mark, then two lines, or one in Compact view. */
function PendingRows({ count, compact }: { count: number; compact: boolean }) {
  return Array.from({ length: count }, (_, index) => (
    <li
      key={index}
      aria-busy={index === 0 || undefined}
      aria-hidden={index > 0 || undefined}
      className={cn('flex items-center px-2', compact ? 'h-8 gap-2' : 'h-12 gap-2.5')}
    >
      <Skeleton className={cn('shrink-0 py-0', compact ? 'size-4 rounded-md' : 'size-7 rounded-lg')} />
      <span className="flex flex-1 flex-col gap-1.5">
        <Skeleton className={cn('h-3.5 rounded-md py-0', ['w-24', 'w-20', 'w-28'][index % 3])} />
        {compact ? null : <Skeleton className={cn('h-3 rounded-md py-0', ['w-40', 'w-32', 'w-36'][index % 3])} />}
      </span>
    </li>
  ));
}

/**
 * The Agents, where they are the whole sidebar (`kortix_v2_ux` without the icon
 * rail): New agent and the view options, then My Kortix and the pinned Agents,
 * the person's own sections and lines (`agent-groups.ts`), and the Agents in none. Inside
 * a section the order is still the chosen Sort.
 */
export function AgentsSection({
  projectId,
  bots,
  openBotId,
  base,
  pinned,
  pendingRows,
  failed,
  onRetry,
  empty,
}: {
  projectId: string;
  /** The Agents to list, already filtered and sorted. */
  bots: Bot[];
  openBotId: string | null;
  /** The Agents page. */
  base: string;
  pinned: readonly string[];
  /** Rows to hold while the list loads; 0 once it has. */
  pendingRows: number;
  failed: boolean;
  onRetry: () => void;
  /** The filter leaves no Agent. */
  empty: boolean;
}) {
  const t = useTranslations('botPage');
  const { compact, status } = useBotRailView();
  const groups = useAgentGroups(projectId);
  const [restFolded, setRestFolded] = useRestFolded(projectId);
  const [creating, setCreating] = useState(false);
  const createMounted = useMountAfterOpen(creating);
  /** The section whose name is being typed. */
  const [naming, setNaming] = useState<{ id: string; fresh: boolean } | null>(null);
  const headings = headingsOf(groups);
  const placed = placeAgents(bots, groups, pinned, naming?.id);
  /** Where the thing being dragged would land. */
  const [over, setOver] = useState<DropPlace | null>(null);

  // A new section goes first, in view, with its name field open.
  const addGroup = (botId?: string) => {
    const id = crypto.randomUUID();
    updateAgentGroups(projectId, (all) => {
      const next = [{ id, name: '', folded: false, agents: [] }, ...all];
      return botId ? fileAgent(next, botId, id) : next;
    });
    setNaming({ id, fresh: true });
  };
  const rowsOf = (list: Bot[], entry: string) =>
    list.map((bot) => (
      <li key={bot.bot_id} data-list-row={bot.bot_id} className={cn('relative', lineMark(over, bot.bot_id))}>
        <ul className="flex flex-col gap-0.5">
          <AgentRow
            projectId={projectId}
            bot={bot}
            open={bot.bot_id === openBotId}
            entry={entry}
            groups={headings}
            onNewGroup={addGroup}
          />
          {bot.bot_id === openBotId ? <AgentSectionRows projectId={projectId} bot={bot} /> : null}
        </ul>
      </li>
    ));
  const dropped = (place: DropPlace, id: string) =>
    updateAgentGroups(projectId, (all) => {
      if (place.kind === 'line') return moveLine(all, placed, id, place.row, place.below);
      if (place.kind === 'agent') return fileAgent(all, id, place.entry === NO_GROUP ? null : place.entry);
      return moveGroupOnto(all, id, place.entry);
    });
  const drop = { over, onOver: setOver, onDropped: dropped };

  let body: ReactNode;
  if (pendingRows > 0) body = <PendingRows count={pendingRows} compact={compact} />;
  else if (failed)
    body = (
      <li className="text-muted-foreground flex h-8 items-center gap-2 pl-2 text-xs">
        <span className="truncate">{t('sidebar.loadFailed')}</span>
        <Button variant="ghost" className="shrink-0" onClick={onRetry}>
          {t('tryAgain')}
        </Button>
      </li>
    );
  else if (empty) body = <li className="text-muted-foreground flex h-8 items-center px-2 text-sm">{t('sidebar.noMatch')}</li>;
  else if (headings.length === 0) body = rowsOf(placed.rest, NO_GROUP);
  else
    body = (
      <>
        <DropBlock {...drop} entry={TOP_GROUP} empty={placed.lead.length === 0}>
          {rowsOf(placed.lead, TOP_GROUP)}
        </DropBlock>
        {placed.groups.map(({ group, bots: members }, index) =>
          // A status filter that leaves a section empty leaves its heading out too.
          status !== 'all' && members.length === 0 ? null : (
            <DropBlock
              key={group.id}
              {...drop}
              entry={group.id}
              above={group.name ? undefined : entryAbove(groups, group.id)}
              label={group.name || t('sidebar.divider')}
            >
              <GroupHeading
                projectId={projectId}
                group={group}
                members={members}
                openBotId={openBotId}
                index={index}
                groups={headings}
                placed={placed}
                mark={lineMark(over, group.id)}
                naming={naming?.id === group.id}
                fresh={naming?.fresh === true}
                onNaming={(id) => setNaming(id ? { id, fresh: false } : null)}
              />
              {group.folded ? null : rowsOf(members, group.id)}
              {members.length === 0 && group.name && !group.folded ? (
                <li className="text-muted-foreground flex h-8 items-center px-2 text-xs">{t('sidebar.sectionEmpty')}</li>
              ) : null}
            </DropBlock>
          ),
        )}
        {placed.restHeading ? (
          <DropBlock {...drop} entry={NO_GROUP} label={t('sidebar.otherAgents')}>
            {placed.rest.length > 0 || status === 'all' ? (
              <li data-list-row={REST_ROW} className={cn('group/heading relative flex h-8 items-center select-none', lineMark(over, REST_ROW))}>
                {placed.rest.length > 0 ? (
                  <FoldButton
                    name={t('sidebar.otherAgents')}
                    folded={restFolded}
                    hidden={placed.rest}
                    openBotId={openBotId}
                    onFold={setRestFolded}
                  />
                ) : (
                  <span className="text-muted-foreground px-2 text-xs">{t('sidebar.otherAgents')}</span>
                )}
              </li>
            ) : null}
            {restFolded ? null : rowsOf(placed.rest, NO_GROUP)}
          </DropBlock>
        ) : null}
      </>
    );

  return (
    <>
      <li className="flex items-center gap-1 pr-1 pb-1">
        <Button type="button" variant="secondary" className="min-w-0 flex-1" onClick={() => setCreating(true)}>
          <PlusIcon />
          {t('newBot')}
        </Button>
        {pendingRows > 0 ? (
          <span className="size-8 shrink-0" />
        ) : (
          <BotRailAgentFilter
            projectId={projectId}
            extra={
              <>
                <DropdownMenuItem onSelect={() => addGroup()}>
                  <RowsPlusBottomIcon />
                  {t('sidebar.newSection')}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem asChild>
                  <Link href={base} prefetch>
                    <SquaresFourIcon />
                    {t('sidebar.allBots')}
                  </Link>
                </DropdownMenuItem>
              </>
            }
          />
        )}
      </li>
      {body}
      {createMounted ? (
        <Suspense fallback={null}>
          <QuickAgentDialog projectId={projectId} open={creating} onOpenChange={setCreating} />
        </Suspense>
      ) : null}
    </>
  );
}
