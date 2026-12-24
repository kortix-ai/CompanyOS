'use client';

import {
  ArrowClockwiseIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  DotsThreeIcon,
  DotsThreeVerticalIcon,
  DownloadSimpleIcon,
  FileTextIcon,
  PlusIcon,
  PuzzlePieceIcon,
  SlidersHorizontalIcon,
  StarIcon,
  XIcon,
} from '@phosphor-icons/react';

import { useLocale, useTranslations } from '../../i18n';
import { Kortix } from '../icons/kortix';
import { SolidCheckIcon } from '../icons/solid-check-icon';
import { cn } from '../lib/utils';

/**
 * A session at work in the person's own Chrome: it was asked for the latest
 * invoice, opened the billing page and is about to press Download.
 *
 * One browser window, drawn from tokens so it follows the theme. Words stand
 * where the story is (the request, the row, the button, the control bar);
 * everything else is a quiet bar. The parts that are Kortix's own copy the
 * extension (`apps/chrome-extension/src/overlay.ts`, `pages/`): the blue tab
 * group, the glow around the page, the arrow with its name, the bar with Take
 * over and Stop, and the side panel. Blue marks Kortix and nothing else.
 *
 * The window's foot fades out, so the picture reads as a view of something
 * larger. Narrow, it keeps the page and drops the side panel, then the page's
 * own menu.
 */
const MOCK_URL = 'billing.example.com/invoices';

/** The invoices on the page, newest first: the month (1-12 of 2026) and the amount. */
const INVOICES = [
  { month: 11, amount: 240 },
  { month: 10, amount: 240 },
  { month: 9, amount: 215 },
  { month: 8, amount: 180 },
] as const;

/** A line of placeholder text. */
function Bar({ className }: { className?: string }) {
  return <span className={cn('bg-foreground/8 block h-1.5 rounded-full', className)} />;
}

/** The extension's own arrow, tip at the top left, with the name it carries. */
function KortixCursor({ className }: { className?: string }) {
  return (
    <span className={cn('absolute z-10', className)}>
      <svg width="20" height="20" viewBox="0 0 20 20" className="block drop-shadow-sm">
        <path
          d="M2 1.5 17 9l-6.5 1.8L8 17.5z"
          className="fill-kortix-base stroke-white"
          strokeWidth="1.2"
          strokeLinejoin="round"
        />
      </svg>
      <span className="bg-kortix-base absolute top-4 left-3.5 rounded-full px-2 py-0.5 text-xs font-medium text-white">
        Kortix
      </span>
    </span>
  );
}

function BrowserTabs({ title }: { title: string }) {
  return (
    <div className="bg-muted flex h-10 items-end gap-1.5 pr-3 pl-3.5">
      <span className="mr-2 flex shrink-0 items-center gap-2 self-center">
        <span className="bg-foreground/15 size-2.5 rounded-full" />
        <span className="bg-foreground/15 size-2.5 rounded-full" />
        <span className="bg-foreground/15 size-2.5 rounded-full" />
      </span>
      {/* The session's tab group: its name, and the line that ties its tab to it. */}
      <span className="border-kortix-base flex min-w-0 items-end gap-1.5 border-b-2">
        <span className="bg-kortix-base mb-1.5 flex h-5 shrink-0 items-center rounded-md px-2 text-xs font-medium text-white">
          Kortix
        </span>
        <span className="bg-background flex h-8 w-44 min-w-0 items-center gap-2 rounded-t-lg px-3 text-xs">
          <FileTextIcon weight="fill" className="text-muted-foreground size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{title}</span>
          <XIcon className="text-muted-foreground size-3 shrink-0" />
        </span>
      </span>
      <span className="hidden h-8 w-36 min-w-0 items-center gap-2 px-3 @md:flex">
        <span className="bg-foreground/12 size-3.5 shrink-0 rounded-sm" />
        <Bar className="w-16" />
      </span>
      <PlusIcon className="text-muted-foreground mb-2.5 size-3.5 shrink-0" />
    </div>
  );
}

function Toolbar() {
  return (
    <div className="bg-background flex h-10 items-center gap-3 border-b px-3.5">
      <ArrowLeftIcon className="text-muted-foreground size-4 shrink-0" />
      <ArrowRightIcon className="text-muted-foreground/40 size-4 shrink-0" />
      <ArrowClockwiseIcon className="text-muted-foreground size-4 shrink-0" />
      <span className="bg-muted text-muted-foreground flex h-7 min-w-0 flex-1 items-center gap-2 rounded-full px-3 text-xs">
        <SlidersHorizontalIcon className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{MOCK_URL}</span>
        <StarIcon className="hidden size-3.5 shrink-0 @md:block" />
      </span>
      <span className="bg-kortix-base/15 flex size-7 shrink-0 items-center justify-center rounded-full">
        <Kortix className="size-3.5" />
      </span>
      <PuzzlePieceIcon className="text-muted-foreground hidden size-4 shrink-0 @md:block" />
      <span className="bg-foreground/12 size-5 shrink-0 rounded-full" />
      <DotsThreeVerticalIcon weight="bold" className="text-muted-foreground size-4 shrink-0" />
    </div>
  );
}

function InvoiceRow({ date, amount, download, active }: { date: string; amount: string; download: string; active: boolean }) {
  return (
    <div
      className={cn(
        'relative grid h-11 grid-cols-[minmax(0,1fr)_auto_6.75rem] items-center gap-4 rounded-lg px-3 text-xs',
        active ? 'bg-kortix-base/8' : null,
      )}
    >
      <span className={cn('truncate', active ? 'font-medium' : 'text-muted-foreground')}>{date}</span>
      <span className={cn('text-right tabular-nums', active ? 'font-medium' : 'text-muted-foreground')}>{amount}</span>
      {active ? (
        <span className="bg-background border-kortix-base ring-kortix-base/20 relative flex h-7 items-center justify-center gap-1.5 rounded-md border px-2 font-medium ring-3">
          <DownloadSimpleIcon className="size-3.5 shrink-0" />
          <span className="truncate">{download}</span>
          <KortixCursor className="top-[72%] left-[26%]" />
        </span>
      ) : (
        <DownloadSimpleIcon className="text-muted-foreground size-3.5 justify-self-end" />
      )}
    </div>
  );
}

function ControlBar({ working, takeOver, stop }: { working: string; takeOver: string; stop: string }) {
  return (
    <span className="bg-popover absolute right-4 bottom-16 z-20 flex max-w-[calc(100%-2rem)] items-center gap-1.5 rounded-xl border p-1.5 pl-3 text-xs shadow-lg">
      <span className="bg-kortix-base size-2 shrink-0 rounded-full" />
      <span className="mr-1.5 truncate">{working}</span>
      <span className="flex h-7 shrink-0 items-center rounded-md border px-2.5">{takeOver}</span>
      <span className="bg-primary text-primary-foreground flex h-7 shrink-0 items-center rounded-md px-2.5">{stop}</span>
    </span>
  );
}

function SidePanel({ ask, steps, now, composer }: { ask: string; steps: readonly string[]; now: string; composer: string }) {
  return (
    <div className="bg-background hidden w-56 shrink-0 flex-col border-l @xl:flex">
      <div className="flex h-10 items-center gap-2.5 px-3">
        <Kortix className="size-4 shrink-0" />
        <span className="flex-1 text-xs font-medium">Kortix</span>
        <PlusIcon className="text-muted-foreground size-3.5 shrink-0" />
        <DotsThreeIcon weight="bold" className="text-muted-foreground size-4 shrink-0" />
      </div>
      <div className="flex flex-1 flex-col gap-3.5 px-3 pt-2 text-xs">
        <span className="bg-muted max-w-[90%] self-end rounded-xl rounded-br-sm px-2.5 py-1.5 text-pretty">{ask}</span>
        <span className="flex flex-col gap-2.5">
          {steps.map((step) => (
            <span key={step} className="text-muted-foreground flex items-start gap-2">
              <SolidCheckIcon className="text-kortix-green size-4" />
              <span className="min-w-0 text-pretty">{step}</span>
            </span>
          ))}
          <span className="flex items-start gap-2 font-medium">
            <span className="flex size-4 shrink-0 items-center justify-center">
              <span className="bg-kortix-base ring-kortix-base/20 size-2 rounded-full ring-3" />
            </span>
            <span className="min-w-0 text-pretty">{now}</span>
          </span>
        </span>
      </div>
      <div className="px-3 pb-16">
        <span className="text-muted-foreground flex items-center gap-2 rounded-xl border py-1.5 pr-1.5 pl-3 text-xs">
          <span className="min-w-0 flex-1 truncate">{composer}</span>
          <span className="bg-muted flex size-6 shrink-0 items-center justify-center rounded-full">
            <ArrowUpIcon className="size-3.5" />
          </span>
        </span>
      </div>
    </div>
  );
}

export function ChromeMock({ className }: { className?: string }) {
  const t = useTranslations('appsModal.mock');
  const locale = useLocale();
  const date = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const money = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' });

  return (
    <div
      aria-hidden="true"
      className={cn(
        '@container overflow-hidden rounded-t-xl border border-b-0 select-none mask-b-from-88% mask-b-to-100%',
        className,
      )}
    >
      <BrowserTabs title={t('invoices')} />
      <Toolbar />
      <div className="bg-background flex h-84">
        <div className="relative flex min-w-0 flex-1">
          {/* The page's own menu. */}
          <div className="hidden w-32 shrink-0 flex-col gap-5 border-r px-4 pt-5 @2xl:flex">
            <span className="bg-foreground/12 size-5 rounded-md" />
            <span className="flex flex-col gap-4">
              <Bar className="w-12" />
              <Bar className="bg-foreground/25 w-16" />
              <Bar className="w-10" />
              <Bar className="w-14" />
            </span>
          </div>
          <div className="min-w-0 flex-1 px-4 pt-4 @md:px-5">
            <p className="px-3 text-base font-medium">{t('invoices')}</p>
            <div className="mt-2.5">
              {INVOICES.map(({ month, amount }, index) => (
                <InvoiceRow
                  key={month}
                  date={date.format(Date.UTC(2026, month - 1, 1))}
                  amount={money.format(amount)}
                  download={t('download')}
                  active={index === 0}
                />
              ))}
            </div>
          </div>
          {/* The extension's glow: this tab is in Kortix's hands. */}
          <span className="pointer-events-none absolute inset-0 shadow-[inset_0_0_0_2px_color-mix(in_oklab,var(--kortix-base)_70%,transparent),inset_0_0_40px_color-mix(in_oklab,var(--kortix-base)_22%,transparent)]" />
          <ControlBar working={t('working')} takeOver={t('takeOver')} stop={t('stop')} />
        </div>
        <SidePanel ask={t('ask')} steps={[t('stepOpened'), t('stepFound')]} now={t('stepNow')} composer={t('composer')} />
      </div>
    </div>
  );
}
