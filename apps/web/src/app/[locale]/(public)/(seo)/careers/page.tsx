import { CareersPage as CareersPageContent } from '@/features/marketing/careers/careers-page';
import { CANONICAL_ORIGIN } from '@kortix/ui/internal/lib/site-metadata';
import type { Metadata } from 'next';
import { languageAlternates, localePath, metaDescription, requestLocale } from '@/lib/seo/metadata';
import { getTranslations } from '@/i18n/get-translations';

const DESCRIPTION =
  'Open positions at Kortix — FDE, GTM and MTS. Belgrade, Serbia and the US. We hire for prolonged ownership.';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('hardcodedUi.i18nComplete');
  const title = t.raw('text7e658675b5ca');
  const socialTitle = t.raw('text47f57c0ab829');
  const description = metaDescription(t.raw('text0f4827ef74ea'));
  return {
    title,
    description,
    keywords:
      'Kortix careers, Kortix jobs, AI startup jobs, open AGI platform, agent engineering, New York AI jobs, San Francisco AI jobs, Belgrade AI jobs, startup hiring',
    openGraph: {
      title: socialTitle,
      description,
      url: `${CANONICAL_ORIGIN}/careers`,
      images: [
        {
          url: '/images/careers/shackleton.png',
          width: 380,
          height: 253,
          alt: t.raw('text206d4796597e'),
        },
      ],
    },
    twitter: {
      card: 'summary_large_image',
      title: socialTitle,
      description,
      images: ['/images/careers/shackleton.png'],
    },
    alternates: {
      canonical: `${CANONICAL_ORIGIN}${localePath(await requestLocale(), '/careers')}`,
      languages: languageAlternates('/careers'),
    },
  };
}

/**
 * The one-link form is for local review only. `next dev` with
 * `CAREERS_LINK_APPLY=true` shows it. A build inlines `NODE_ENV`, so it drops
 * this branch and no deployed environment can turn the form on.
 */
export default async function CareersPage() {
  if (process.env.NODE_ENV === 'development' && process.env.CAREERS_LINK_APPLY === 'true') {
    const { LinkApply } = await import('@/features/marketing/careers/link-apply');
    return <CareersPageContent linkApply={<LinkApply />} />;
  }
  return <CareersPageContent />;
}
