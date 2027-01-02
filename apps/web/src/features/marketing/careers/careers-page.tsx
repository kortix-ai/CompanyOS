'use client';

import { CopyRow, LinkRow } from '@/features/marketing/kit/copy-row';
import { MarketingButton } from '@/features/marketing/kit/marketing-button';
import { Band, Block, Heading, PageFrame, PageHero } from '@/features/marketing/kit/page-frame';
import { useTranslations } from '@/i18n/use-translations';
import Link from '@/components/site-link';
import { useState, type ReactNode } from 'react';
import { ApplyModal } from './apply-modal';
import { getLocalizedCareersContent } from './content';

type CareersContent = ReturnType<typeof getLocalizedCareersContent>;

/** The field `linkApply` renders. Every Apply button on the page moves focus to it. */
export const WORK_LINK_ID = 'work-link';

/**
 * The board, in a band (after Linear's and Runway's open-roles lists on
 * Mobbin): one row per opening with the role and its full name, its location and
 * Apply. No disclosure and no summary: each opening is one row on purpose.
 */
function Board({
  hero,
  openings,
  apply,
  onApply,
}: Pick<CareersContent, 'hero' | 'openings' | 'apply'> & { onApply: () => void }): ReactNode {
  return (
    <Band>
      <div className="px-6 lg:px-11">
        <div aria-hidden className="text-muted-foreground hidden grid-cols-12 border-b py-4 text-sm lg:grid">
          <span className="col-span-6 pr-8">{hero.roleLabel}</span>
          <span className="col-span-6">{hero.locationLabel}</span>
        </div>
        <ul className="divide-y">
          {openings.map((opening) => (
            <li key={opening.id} className="grid grid-cols-1 items-center gap-y-3 py-6 lg:grid-cols-12">
              <span className="flex flex-col gap-1 lg:col-span-6 lg:pr-8">
                <span className="text-xl font-medium tracking-tight">{opening.name}</span>
                <span className="text-muted-foreground text-sm">{opening.full}</span>
              </span>
              <span className="flex items-center justify-between gap-4 lg:col-span-6">
                <span className="text-foreground text-base">{opening.location}</span>
                <MarketingButton size="md" variant="secondary" className="hit-area-y-1" onClick={onApply}>
                  {apply.cta}
                </MarketingButton>
              </span>
            </li>
          ))}
        </ul>
      </div>
    </Band>
  );
}

/** The label each direct link row carries. */
const LINK_LABELS: Record<string, string> = { email: 'Email', x: 'X', linkedin: 'LinkedIn' };

/**
 * `/careers`: a board, not an essay. In the landing page's frame
 * (`kit/page-frame.tsx`) like /security and /about: the hero, the openings in
 * a band, the bar as hairline cells, and how to apply. Applications go
 * through `ApplyModal` into the same lead pipeline as "Book your demo". The
 * accuracy gate (locations, no invented comp) lives in `content.ts`.
 *
 * `linkApply` replaces the hero actions and `ApplyModal` with the one-link form
 * (`link-apply.tsx`). Only the gate in the route passes it.
 */
export function CareersPage({ linkApply }: { linkApply?: ReactNode }): ReactNode {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const { hero, openings, bar, apply } = getLocalizedCareersContent(tI18nComplete);
  const [applyOpen, setApplyOpen] = useState(false);
  const openApply = () =>
    linkApply ? document.getElementById(WORK_LINK_ID)?.focus() : setApplyOpen(true);

  return (
    <PageFrame>
      <section id="openings" className="scroll-mt-16">
        <PageHero
          title={hero.title}
          titleMuted={hero.lead}
          sub={hero.description}
          actions={
            linkApply ?? (
              <>
                <MarketingButton size="md" className="hit-area-y-1" variant="secondary" asChild>
                  <Link href={hero.ctaSecondaryHref}>{hero.ctaSecondary}</Link>
                </MarketingButton>
                <MarketingButton size="md" className="hit-area-y-1" onClick={openApply}>
                  {hero.ctaPrimary}
                </MarketingButton>
              </>
            )
          }
        />
        <Board hero={hero} openings={openings} apply={apply} onApply={openApply} />
      </section>

      {/* The bar: three cells, and the fourth is the way in. */}
      <Block id="what-we-look-for">
        <Heading title={bar.title} titleMuted={bar.titleMuted} sub={bar.lead} />
        <Band className="mt-12">
          <ul className="bg-border grid grid-cols-1 gap-px sm:grid-cols-2 lg:grid-cols-4">
            {bar.items.map((item, i) => (
              <li key={item.id} className="bg-background flex flex-col gap-3 p-6 lg:p-8">
                <span className="text-muted-foreground font-mono text-xs tabular-nums">
                  {String(i + 1).padStart(2, '0')}
                </span>
                <h3 className="text-foreground text-base font-medium text-pretty">{item.title}</h3>
                <p className="text-muted-foreground text-sm text-pretty">{item.body}</p>
              </li>
            ))}
            <li className="bg-card flex flex-col justify-end gap-4 p-6 lg:p-8">
              <p className="text-foreground text-base font-medium text-pretty">{apply.titleMuted}</p>
              <MarketingButton size="md" className="hit-area-y-1 self-start" onClick={openApply}>
                {apply.cta}
              </MarketingButton>
            </li>
          </ul>
        </Band>
      </Block>

      {/* How to apply: the founder's note, then the direct lines as rows. */}
      <Block id="apply">
        <Heading
          title={apply.title}
          titleMuted={apply.titleMuted}
          sub={linkApply ? undefined : apply.body}
          actions={
            <MarketingButton size="md" className="hit-area-y-1" onClick={openApply}>
              {apply.cta}
            </MarketingButton>
          }
        />
        <Band className="mt-12">
          <div className="px-6 py-2 lg:px-11">
            <p className="text-muted-foreground border-b py-4 text-sm">{apply.directLead}</p>
            <ul className="divide-y">
              {apply.links.map((link) => (
                <li key={link.id}>
                  {link.external ? (
                    <LinkRow label={LINK_LABELS[link.id] ?? link.id} value={link.label} href={link.href} />
                  ) : (
                    <CopyRow label={LINK_LABELS[link.id] ?? link.id} value={link.label} />
                  )}
                </li>
              ))}
            </ul>
          </div>
        </Band>
      </Block>

      {linkApply ? null : <ApplyModal open={applyOpen} onOpenChange={setApplyOpen} />}
    </PageFrame>
  );
}
