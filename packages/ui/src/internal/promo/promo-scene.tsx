'use client';

import {
  ArrowUpIcon,
  CameraIcon,
  CheckCircleIcon,
  FilePdfIcon,
  FolderSimpleIcon,
  PaperclipIcon,
} from '@phosphor-icons/react';
import type { ReactNode } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { UiImage as Image } from '../../providers/ui-provider';
import { MobileStoreQr } from '../components/mobile-store-qr';
import { Chrome } from '../icons/chrome';
import { Claude } from '../icons/claude';
import { Cursor } from '../icons/cursor';
import { Kortix } from '../icons/kortix';
import { OpenAI } from '../icons/open-ai';
import { cn } from '../lib/utils';
import type { PromoId } from './promo-store';

/* The ground: an ordered dither (4 × 4 Bayer) in the Kortix blue, one shape per picture. */
const COLS = 80;
const ROWS = 40;
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

function dither(level: (x: number, y: number) => number): string {
  let d = '';
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      const threshold = (BAYER[(y % 4) * 4 + (x % 4)]! + 0.5) / 16;
      if (level(x / COLS, y / ROWS) > threshold) d += `M${x} ${y}h.72v.72h-.72z`;
    }
  }
  return d;
}

const GROUNDS: Record<PromoId, string> = {
  desktop: dither((x, y) => 1.05 - Math.hypot(x - 0.5, (y - 1.05) * 0.9) * 1.5),
  phone: dither((x, y) => 1 - Math.hypot(x - 0.1, y - 0.1) * 1.15),
  mcp: dither((x, y) => 1 - Math.hypot(x - 1, y) * 1.05),
  chrome: dither((x, y) => 0.95 - y * 1.2 + Math.sin(x * 7) * 0.16),
  computer: dither((x, y) => 1 - Math.hypot(x, y - 1) * 1.05),
  backup: dither((x, y) => 0.75 - Math.abs(y - 0.5 - Math.sin(x * 6.3) * 0.18) * 2.1),
};

const WINDOW = 'bg-popover text-popover-foreground smooth-shadow-ring absolute';
const MONTHS = [Date.UTC(2026, 10, 1), Date.UTC(2026, 9, 1)];
const FILES = ['Northwind.pdf', 'Fabrikam.pdf', 'Contoso.pdf'];

/** Quick Entry over another app's window. */
function DesktopScene() {
  const t = useTranslations('appsModal.mock');
  const tSidebar = useTranslations('sidebar');
  return (
    <>
      <div className={cn(WINDOW, 'top-4 right-9 left-9 h-36 rounded-xl')}>
        <div className="flex h-6 items-center gap-1.5 border-b px-3">
          {[0, 1, 2].map((dot) => (
            <span key={dot} className="bg-foreground/12 size-2 rounded-full" />
          ))}
        </div>
        <div className="space-y-2 p-3">
          <span className="bg-foreground/8 block h-1.5 w-24 rounded-full" />
          <span className="bg-foreground/8 block h-1.5 w-40 rounded-full" />
        </div>
      </div>
      <div className={cn(WINDOW, 'top-16 right-4 left-4 rounded-2xl px-3.5 pt-3 pb-2.5')}>
        <div className="flex items-center gap-2.5 text-xs font-medium">
          <Kortix className="size-4 shrink-0" />
          <span className="truncate">{t('ask')}</span>
        </div>
        <div className="text-muted-foreground mt-2.5 flex items-center gap-2.5 text-xs">
          <PaperclipIcon className="size-4" />
          <CameraIcon className="size-4" />
          <span className="ml-auto truncate">{tSidebar('newSession')}</span>
          <span className="bg-primary text-primary-foreground flex size-6 items-center justify-center rounded-full">
            <ArrowUpIcon className="size-3.5" />
          </span>
        </div>
      </div>
    </>
  );
}

/** The app's own permission screen, and the code that installs it. */
function PhoneScene() {
  return (
    <>
      <div className="bg-popover smooth-shadow-ring absolute bottom-3 left-3 h-64 w-36 overflow-hidden rounded-3xl">
        {(['light', 'dark'] as const).map((theme) => (
          <Image
            key={theme}
            src={`/images/mobile-app/permission-${theme}.webp`}
            alt=""
            width={603}
            height={1311}
            className={cn('absolute bottom-0 left-0 w-full', theme === 'light' ? 'dark:hidden' : 'hidden dark:block')}
          />
        ))}
      </div>
      <MobileStoreQr className="smooth-shadow-ring absolute top-7 right-3 border-0" />
    </>
  );
}

/** Another AI chat, with a Kortix session's answer in it. */
function McpScene() {
  const t = useTranslations('appsModal.mock');
  const month = useMonth();
  return (
    <>
      <div className={cn(WINDOW, 'top-4 right-3 left-3 space-y-2.5 rounded-xl p-3')}>
        <p className="bg-muted ml-auto w-fit max-w-full truncate rounded-xl px-3 py-1.5 text-xs">{t('ask')}</p>
        <div className="flex items-center gap-2 text-xs">
          <Claude className="size-4 shrink-0" />
          <span className="flex min-w-0 items-center gap-1.5 rounded-lg border px-2 py-1">
            <Kortix className="size-3 shrink-0" />
            <span className="truncate">{t('file', { month: month(MONTHS[0]!) })}</span>
            <CheckCircleIcon weight="fill" className="text-kortix-green size-3.5 shrink-0" />
          </span>
        </div>
      </div>
      <div className="absolute inset-x-0 bottom-3 flex justify-center gap-2">
        {[Claude, OpenAI, Cursor].map((Logo, index) => (
          <span key={index} className="bg-popover smooth-shadow-ring-sm flex size-8 items-center justify-center rounded-lg">
            <Logo className="size-4" />
          </span>
        ))}
      </div>
    </>
  );
}

/** A page in the person's own Chrome, with the Kortix arrow on a button. */
function ChromeScene() {
  const t = useTranslations('appsModal.mock');
  const month = useMonth();
  return (
    <div className={cn(WINDOW, 'top-4 right-3 left-3 h-44 rounded-xl')}>
      <div className="flex h-8 items-center gap-2 border-b px-3">
        <Chrome className="size-4 shrink-0" />
        <span className="bg-muted text-muted-foreground mx-auto rounded-full px-5 py-0.5 text-xs">billing.example.com</span>
      </div>
      <div className="px-3 pt-2.5 text-xs">
        <p className="pb-2 font-medium">{t('invoices')}</p>
        {MONTHS.map((time, index) => (
          <div key={time} className="flex h-9 items-center gap-3 border-t">
            <span className="flex-1 truncate capitalize">{month(time)}</span>
            <span className="tabular-nums">$240</span>
            <span className={cn('bg-secondary relative rounded-md px-2 py-1', index > 0 && 'text-muted-foreground')}>
              {t('download')}
              {index === 0 ? (
                <span className="absolute top-3.5 left-1/2 z-10">
                  <svg viewBox="0 0 20 20" className="block size-5">
                    <path
                      d="M2 1.5 17 9l-6.5 1.8L8 17.5z"
                      className="fill-kortix-base stroke-white"
                      strokeWidth="1.2"
                      strokeLinejoin="round"
                    />
                  </svg>
                </span>
              ) : null}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** A folder on this computer, and the question the person answers first. */
function ComputerScene() {
  const t = useTranslations('hardcodedUi.i18nComplete');
  return (
    <>
      <div className={cn(WINDOW, 'top-4 right-4 w-48 rounded-xl py-1.5')}>
        <FolderSimpleIcon className="text-muted-foreground mx-3 my-1 size-4" />
        {FILES.map((file) => (
          <p key={file} className="text-muted-foreground flex h-7 items-center gap-2 border-t px-3 text-xs">
            <FilePdfIcon className="size-3.5" />
            {file}
          </p>
        ))}
      </div>
      <div className={cn(WINDOW, 'right-8 bottom-4 left-4 max-w-60 rounded-xl p-3 text-xs font-medium')}>
        <p className="text-pretty">{t('textfe1a97562904')}</p>
        <div className="mt-2 flex gap-1.5">
          <span className="bg-secondary rounded-lg px-2.5 py-1">{t('text05a2d7332eb9')}</span>
          <span className="bg-primary text-primary-foreground truncate rounded-lg px-2.5 py-1">
            {t('text74deff8d23bc')}
          </span>
        </div>
      </div>
    </>
  );
}

/** One model gives way, the next one answers. */
function BackupScene() {
  return (
    <>
      <div className={cn(WINDOW, 'top-6 left-6 flex h-12 w-40 items-center gap-2.5 rounded-xl px-3.5 text-xs font-medium')}>
        <Claude className="size-4" />
        Claude
      </div>
      <div className={cn(WINDOW, 'right-6 bottom-6 flex h-12 w-40 items-center gap-2.5 rounded-xl px-3.5 text-xs font-medium')}>
        <OpenAI className="size-4" />
        GPT
        <CheckCircleIcon weight="fill" className="text-kortix-green ml-auto size-4" />
      </div>
    </>
  );
}

function useMonth(): (time: number) => string {
  const locale = useLocale();
  return (time) => new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' }).format(time);
}

const SCENES: Record<PromoId, () => ReactNode> = {
  desktop: DesktopScene,
  phone: PhoneScene,
  mcp: McpScene,
  chrome: ChromeScene,
  computer: ComputerScene,
  backup: BackupScene,
};

/**
 * The picture on a promo: the product doing the thing, on a dithered ground.
 * Drawn from tokens, so it follows the theme, and laid out in whatever width
 * it gets. `thumbnail` scales a `w-80` drawing down.
 */
export function PromoScene({ id, thumbnail = false }: { id: PromoId; thumbnail?: boolean }) {
  const Scene = SCENES[id];
  return (
    <div
      aria-hidden
      className={cn(
        'bg-muted pointer-events-none relative shrink-0 overflow-hidden select-none',
        thumbnail ? 'h-18 w-36 rounded-lg' : 'h-40 w-full',
      )}
    >
      <svg
        viewBox={`0 0 ${COLS} ${ROWS}`}
        preserveAspectRatio="xMidYMid slice"
        shapeRendering="crispEdges"
        className="absolute inset-0 size-full"
      >
        <path d={GROUNDS[id]} fill="var(--kortix-base)" opacity="0.55" />
      </svg>
      <div className={cn('absolute top-0 left-0 h-40', thumbnail ? 'w-80 origin-top-left scale-45' : 'w-full')}>
        <Scene />
      </div>
    </div>
  );
}
