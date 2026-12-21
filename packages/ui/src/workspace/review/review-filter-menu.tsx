'use client';

import { useState, type ReactNode } from 'react';
import type { DateRange } from 'react-day-picker';
import {
  ArrowsDownUpIcon, CalendarDotsIcon, CheckCircleIcon, CircleDashedIcon,
  FileCodeIcon, FileDocIcon, FileIcon, FilePdfIcon, FileTextIcon, FilmStripIcon,
  FunnelSimpleIcon as FunnelSimple, GearIcon, GitMergeIcon, GlobeIcon,
  ImageIcon, PresentationChartIcon, SquaresFourIcon, TableIcon, WarningIcon, XIcon,
} from '@phosphor-icons/react';
import { useTranslations } from '../../i18n';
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
import { Calendar } from '../../primitives/calendar';
import { nextRangeDraft } from '../../primitives/date-range-picker';
import { RiskGlyph } from '../../files/project/components/risk-badge';
import { outputKind } from './output-shape';
import { reviewDay, ALL_DATES, REVIEW_ORDERS, type ReviewOrder, type ReviewDates } from './review-order';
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

function ReviewCalendar({ dates, setDates }: { dates: ReviewDates; setDates: (dates: ReviewDates) => void }) {
  const common = useTranslations('common');
  const [draft, setDraft] = useState<DateRange>();
  const parse = (day: string) => day ? new Date(day + 'T00:00:00') : undefined;
  const selected = draft ?? { from: parse(dates.from), to: parse(dates.to) };
  const dayLabel = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  return (
    <div onKeyDown={(event) => {
      if (event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation();
    }}>
      <Calendar
        mode="range"
        initialFocus
        defaultMonth={selected.from}
        selected={selected}
        onSelect={(_, day) => {
          const step = nextRangeDraft(draft, day);
          if (step.kind === 'pending') return setDraft(step.draft);
          setDraft(undefined);
          setDates({ from: reviewDay(step.from), to: reviewDay(step.to) });
        }}
      />
      {selected.from && (
        <div className="flex items-center justify-between gap-2 border-t px-3 py-1.5">
          <span aria-live="polite" className="text-muted-foreground text-xs">
            {selected.to ? dayLabel.formatRange(selected.from, selected.to) : dayLabel.format(selected.from)}
          </span>
          <Button size="sm" variant="ghost" onClick={() => {
            setDraft(undefined);
            setDates(ALL_DATES);
          }}>
            {common('clear')}
          </Button>
        </div>
      )}
    </div>
  );
}

export function ReviewFilterMenu({
  items,
  facets,
  onChange,
  onClose,
  queue,
}: {
  queue?: {
    questions: boolean;
    order: ReviewOrder;
    setOrder: (value: ReviewOrder) => void;
    kind: ReviewKind | 'all';
    types: { value: ReviewKind | 'all'; label: string }[];
    setKind: (value: ReviewKind | 'all') => void;
    dates: ReviewDates;
    setDates: (dates: ReviewDates) => void;
  };
  /** The view's items before this filter. */
  items: ReviewItem[];
  facets: ReviewFacets;
  onChange: (next: ReviewFacets) => void;
  /** The menu closed: the page may now open the first match. */
  onClose?: () => void;
}) {
  const t = useTranslations('hardcodedUi.reviewPage.filter');
  const active = facetCount(facets) + (queue ? Number(queue.kind !== 'all') + Number(!!(queue.dates.from || queue.dates.to)) : 0);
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
    <DropdownMenu onOpenChange={(open) => !open && onClose?.()}>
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
      <DropdownMenuContent align="end" className="w-52">
        {queue && (
          <>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger><ArrowsDownUpIcon />{t('sort')}</DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup value={queue.order} onValueChange={(v) => queue.setOrder(v as ReviewOrder)}>
                  {REVIEW_ORDERS.filter((key) => !queue.questions || (key !== 'lowest' && key !== 'highest')).map((key) => (
                    <DropdownMenuRadioItem key={key} value={key}>{t(key)}</DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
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
            {(risks.length + states.length + outputs.length > 0) && <DropdownMenuSeparator />}
          </>
        )}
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
            <DropdownMenuItem data-testid="review-filter-clear" onSelect={() => {
              onChange(NO_FACETS);
              queue?.setKind('all');
              queue?.setDates(ALL_DATES);
            }}>
              <XIcon />{t('clear')}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
