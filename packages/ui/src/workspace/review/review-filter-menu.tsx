'use client';

import type { ReactNode } from 'react';
import {
  ArrowsDownUpIcon, CalendarDotsIcon, ChatsIcon, CheckCircleIcon, CircleDashedIcon,
  FileCodeIcon, FileDocIcon, FileIcon, FilePdfIcon, FileTextIcon, FilmStripIcon,
  FunnelSimpleIcon as FunnelSimple, GearIcon, GitMergeIcon, GlobeIcon,
  ImageIcon, PresentationChartIcon, RobotIcon, RowsIcon, SquaresFourIcon, TableIcon, WarningIcon, XIcon,
} from '@phosphor-icons/react';
import { agentDisplayName } from '@kortix/shared';
import { useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { cn } from '../../internal/lib/utils';
import { Button } from '../../primitives/button';
import { CountBadge } from '../../primitives/count-badge';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { Hint } from '../../primitives/hint';
import { RiskGlyph } from '../../files/project/components/risk-badge';
import { ReviewCalendar } from './review-calendar';
import { outputKind } from './output-shape';
import { REVIEW_ORDERS, type ReviewOrder, type ReviewDates } from './review-order';
import type { ReviewGrouping } from './review-rows';
import type { ReviewKind, ReviewItem } from './types';

export type ReviewRiskFacet = 'high' | 'medium' | 'low' | 'none';
export type ReviewStateFacet = 'conflict' | 'ready' | 'nothing';
export type ReviewOutputFacet =
  | 'pdf'
  | 'doc'
  | 'sheet'
  | 'slides'
  | 'web'
  | 'image'
  | 'video'
  | 'code'
  | 'config'
  | 'other';

/** Review's filter: each facet narrows the list; an empty facet narrows nothing. */
export interface ReviewFacets {
  risk: ReviewRiskFacet[];
  state: ReviewStateFacet[];
  output: ReviewOutputFacet[];
}

export const NO_FACETS: ReviewFacets = { risk: [], state: [], output: [] };

const RISKS: ReviewRiskFacet[] = ['high', 'medium', 'low', 'none'];
const STATES: ReviewStateFacet[] = ['conflict', 'ready', 'nothing'];
const OUTPUTS: ReviewOutputFacet[] = ['pdf', 'doc', 'sheet', 'slides', 'web', 'image', 'video', 'code', 'config', 'other'];

export function facetCount(f: ReviewFacets): number {
  return f.risk.length + f.state.length + f.output.length;
}

/** The merge state of a change the server rated; null for anything else. */
function stateOf(item: ReviewItem): ReviewStateFacet | null {
  if (item.kind !== 'change') return null;
  const blocked = item.detail.blocked?.code;
  if (blocked === 'conflict') return 'conflict';
  if (blocked === 'nothing_to_merge') return 'nothing';
  return item.detail.ready ? 'ready' : null;
}

function outputsOf(item: ReviewItem): ReviewOutputFacet[] {
  if (item.kind === 'change') return item.detail.fileKinds ?? [];
  if (item.kind !== 'output') return [];
  return (item.detail.work?.files ?? item.detail.files ?? []).map(({ path }) => {
    if (/\.pdf$/i.test(path)) return 'pdf';
    if (/\.(pptx?|odp)$/i.test(path)) return 'slides';
    if (/\.(xlsx?|ods|csv)$/i.test(path)) return 'sheet';
    const kind = outputKind(path);
    return kind === 'document' ? 'doc' : kind === 'page' ? 'web' : kind;
  });
}

/** True when the item passes every facet that has a value. */
export function matchesFacets(item: ReviewItem, f: ReviewFacets): boolean {
  if (f.risk.length > 0 && !f.risk.includes(item.risk as ReviewRiskFacet)) return false;
  if (f.state.length > 0) {
    const state = stateOf(item);
    if (!state || !f.state.includes(state)) return false;
  }
  if (f.output.length > 0 && !outputsOf(item).some((k) => f.output.includes(k))) return false;
  return true;
}

const facetIcons = {
  ready: CheckCircleIcon, conflict: WarningIcon, nothing: CircleDashedIcon,
  pdf: FilePdfIcon, doc: FileDocIcon, sheet: TableIcon, slides: PresentationChartIcon,
  web: GlobeIcon, image: ImageIcon, video: FilmStripIcon, code: FileCodeIcon,
  config: GearIcon, other: FileIcon,
};

function FacetIcon({ value }: { value: ReviewRiskFacet | ReviewOutputFacet | ReviewStateFacet }) {
  if (value === 'high' || value === 'medium' || value === 'low' || value === 'none') {
    return <RiskGlyph level={value} className={value === 'high' ? 'text-kortix-red size-4' : 'size-4'} />;
  }
  const Icon = facetIcons[value];
  return <Icon />;
}

function FilterGroup({ icon, label, count, children }: {
  icon: ReactNode;
  label: string;
  count: number;
  children: ReactNode;
}) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        {icon}
        {label}
        {count > 0 && <CountBadge count={count} />}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-h-80 min-w-48 overflow-y-auto">{children}</DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

export function ReviewFilterMenu({
  items,
  facets,
  onChange,
  onOpen,
  onClose,
  onClear,
  active,
  queue,
}: {
  queue: {
    order: ReviewOrder;
    setOrder: (value: ReviewOrder) => void;
    kind: ReviewKind | 'all';
    types: { value: ReviewKind | 'all'; label: string }[];
    setKind: (value: ReviewKind | 'all') => void;
    dates: ReviewDates;
    setDates: (dates: ReviewDates) => void;
    agent: string | 'all';
    agents: string[];
    setAgent: (value: string | 'all') => void;
    session: string | 'all';
    sessions: { id: string; title: string | null }[];
    setSession: (value: string | 'all') => void;
    group: ReviewGrouping;
    setGroup: (value: ReviewGrouping) => void;
  };
  /** The view's items before this filter. */
  items: ReviewItem[];
  facets: ReviewFacets;
  onChange: (next: ReviewFacets) => void;
  /** How many filters narrow the list. */
  active: number;
  onClear: () => void;
  /** The menu opened: the page reads more of the list, so the choices are whole. */
  onOpen?: () => void;
  /** The menu closed: the page may now open the first match. */
  onClose?: () => void;
}) {
  const t = useTranslations('hardcodedUi.reviewPage.filter');
  const tPage = useTranslations('hardcodedUi.reviewPage');
  // One agent or one session is no choice; a filter in effect always shows, so it can be undone.
  const agents = queue.agents.length > 1 || queue.agent !== 'all' ? queue.agents : [];
  const sessions = queue.sessions.length > 1 || queue.session !== 'all' ? queue.sessions : [];
  const count = (pred: (i: ReviewItem) => boolean) => items.filter(pred).length;
  const toggle = <K extends keyof ReviewFacets>(key: K, value: ReviewFacets[K][number]) => {
    const list = facets[key] as string[];
    const next = list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
    onChange({ ...facets, [key]: next });
  };
  // A row that would keep nothing is hidden, unless it is checked.
  const risks = RISKS.filter((r) => count((i) => i.risk === r) > 0 || facets.risk.includes(r));
  const states = STATES.filter((s) => count((i) => stateOf(i) === s) > 0 || facets.state.includes(s));
  const outputs = OUTPUTS.filter((k) => count((i) => outputsOf(i).includes(k)) > 0 || facets.output.includes(k));

  const row = <K extends keyof ReviewFacets>(key: K, value: ReviewFacets[K][number], n: number) => (
    <DropdownMenuCheckboxItem
      reverse
      indicator="check"
      key={value}
      data-facet={`${key}:${value}`}
      checked={(facets[key] as string[]).includes(value)}
      onCheckedChange={() => toggle(key, value)}
      onSelect={(e) => e.preventDefault()}
    >
      <FacetIcon value={value} />
      {t(`${key}.${value}` as never)}
      <span className="text-muted-foreground ml-auto pl-4 text-xs tabular-nums">{n > 99 ? '99+' : n}</span>
    </DropdownMenuCheckboxItem>
  );

  return (
    <DropdownMenu onOpenChange={(open) => (open ? onOpen?.() : onClose?.())}>
      <Hint label={t('title')} side="bottom">
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            data-testid="review-filter"
            aria-label={active > 0 ? t('active', { count: active }) : t('title')}
            className={cn(
              'data-[state=open]:bg-accent relative shrink-0',
              active > 0 ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <FunnelSimple className="size-4" />
            {active > 0 ? <span aria-hidden className="bg-kortix-blue absolute end-0.5 top-0.5 size-1.5 rounded-full" /> : null}
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end">
        <DropdownMenuSub>
          <DropdownMenuSubTrigger><ArrowsDownUpIcon />{t('sort')}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup value={queue.order} onValueChange={(v) => queue.setOrder(v as ReviewOrder)}>
              {REVIEW_ORDERS.map((key) => (
                <DropdownMenuRadioItem key={key} value={key}>{t(key)}</DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger><RowsIcon />{t('group')}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup value={queue.group} onValueChange={(v) => queue.setGroup(v as ReviewGrouping)}>
              <DropdownMenuRadioItem value="none">{t('noGroup')}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="agent">{t('agent')}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="session">{t('session')}</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        {agents.length > 0 && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-testid="review-filter-agent">
              <RobotIcon />{t('agent')}
              {queue.agent !== 'all' && <CountBadge count={1} />}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-80 overflow-y-auto">
              <DropdownMenuRadioGroup value={queue.agent} onValueChange={queue.setAgent}>
                <DropdownMenuRadioItem value="all">{t('allAgents')}</DropdownMenuRadioItem>
                {agents.map((slug) => (
                  <DropdownMenuRadioItem key={slug} value={slug} data-agent={slug}>
                    <AgentMark slug={slug} hint={false} />{agentDisplayName(slug)}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {sessions.length > 0 && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-testid="review-filter-session">
              <ChatsIcon />{t('session')}
              {queue.session !== 'all' && <CountBadge count={1} />}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-80 max-w-72 overflow-y-auto">
              <DropdownMenuRadioGroup value={queue.session} onValueChange={queue.setSession}>
                <DropdownMenuRadioItem value="all">{t('allSessions')}</DropdownMenuRadioItem>
                {sessions.map(({ id, title }) => (
                  <DropdownMenuRadioItem key={id} value={id} data-session={id}>
                    <span className="min-w-0 truncate">{title ?? tPage('untitledSession')}</span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <SquaresFourIcon />{t('type')}
            {queue.kind !== 'all' && <CountBadge count={1} />}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup value={queue.kind} onValueChange={(v) => queue.setKind(v as ReviewKind | 'all')}>
              {queue.types.map(({ value, label }) => <DropdownMenuRadioItem key={value} value={value}>{label}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <CalendarDotsIcon />{t('dates')}
            {(queue.dates.from || queue.dates.to) && <CountBadge count={1} />}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-auto p-0">
            <ReviewCalendar dates={queue.dates} setDates={queue.setDates} />
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {risks.length > 0 && (
          <FilterGroup icon={<RiskGlyph level="medium" className="size-4" />} label={t('risk.title')} count={facets.risk.length}>
            {risks.map((r) => row('risk', r, count((i) => i.risk === r)))}
          </FilterGroup>
        )}
        {states.length > 0 && (
          <FilterGroup icon={<GitMergeIcon />} label={t('state.title')} count={facets.state.length}>
            {states.map((s) => row('state', s, count((i) => stateOf(i) === s)))}
          </FilterGroup>
        )}
        {outputs.length > 0 && (
          <FilterGroup icon={<FileTextIcon />} label={t('output.title')} count={facets.output.length}>
            {outputs.map((k) => row('output', k, count((i) => outputsOf(i).includes(k))))}
          </FilterGroup>
        )}
        {active > 0 ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem data-testid="review-filter-clear" onSelect={onClear}>
              <XIcon />{t('clear')}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
