import Link from '@/components/site-link';
import { WORKING_SESSION_BOOKING_URL } from '@/features/contact/demo-booking';
import { WorkingSessionCalendar } from '@/features/contact/working-session-calendar';
import { Band, Heading, PageFrame } from '@/features/marketing/kit/page-frame';
import { getTranslations } from '@/i18n/get-translations';
import { marketingMetadataLayout } from '@/lib/seo/metadata';

const { generateMetadata } = marketingMetadataLayout('/working-session');
export { generateMetadata };

export default async function WorkingSessionPage() {
  const t = await getTranslations('workingSessionPage');
  const tTrust = await getTranslations('trustBadges');
  const agenda = [
    [t('step1Title'), t('step1Body')],
    [t('step2Title'), t('step2Body')],
    [t('step3Title'), t('step3Body')],
  ];
  const faq = [
    [t('faq1'), t('answer1')],
    [t('faq2'), t('answer2')],
    [t('faq3'), t('answer3')],
  ];

  return (
    <PageFrame>
      <section
        id="hero"
        className="flex flex-col gap-3 px-8 pt-20 pb-5 sm:gap-4 sm:pb-6 lg:px-28 lg:pt-24"
      >
        <h1 className="text-foreground text-3xl font-medium tracking-tight text-balance sm:text-4xl lg:text-[44px] lg:leading-13">
          {t('title')}
        </h1>
        <p className="text-muted-foreground max-w-3xl text-base leading-relaxed text-pretty sm:text-lg">
          {t('subtitle')}
        </p>
        <ul className="text-muted-foreground grid grid-cols-2 gap-x-3 gap-y-1 text-sm sm:flex sm:flex-wrap sm:gap-x-6">
          <li>
            <Link href="/security" className="hover:underline">
              {t('proofSecurity')}
            </Link>
          </li>
          <li>
            <Link href="/self-hosted" className="hover:underline">
              {t('proofDeployment')}
            </Link>
          </li>
          <li>
            <a href="https://github.com/kortix-ai/CompanyOS" className="hover:underline">
              {t('proofStars')}
            </a>
          </li>
          <li>{t('proofMicrosoft')}</li>
        </ul>
        <p className="text-muted-foreground text-sm text-pretty">{tTrust('scope')}</p>
      </section>

      <section id="book" aria-labelledby="booking-title" className="scroll-mt-24">
        <Band>
          <div className="bg-card px-3 py-5 sm:px-6 lg:px-8">
            <div className="mx-auto flex max-w-7xl flex-col gap-4">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-2 sm:px-0">
                <h2
                  id="booking-title"
                  className="text-foreground text-3xl font-medium tracking-tight"
                >
                  {t('bookingTitle')}
                </h2>
                <a
                  href={WORKING_SESSION_BOOKING_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="text-muted-foreground hover:text-foreground outline-ring rounded-sm py-1 text-sm underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2"
                >
                  {t('openCalendar')}
                </a>
              </div>
              <WorkingSessionCalendar
                title={t('bookingTitle')}
                loading={t('calendarLoading')}
                unavailable={t('calendarUnavailable')}
              />
              <p className="text-muted-foreground px-2 text-sm text-pretty sm:px-0">{t('notes')}</p>
            </div>
          </div>
        </Band>
      </section>

      <section className="flex flex-col gap-6 py-10 lg:py-14">
        <Heading title={t('processTitle')} />
        <Band>
          <ol className="bg-border grid gap-px md:grid-cols-3">
            {agenda.map(([title, body], index) => (
              <li key={title} className="bg-background flex min-w-0 flex-col gap-2 p-6 lg:p-8">
                <span aria-hidden className="text-muted-foreground font-mono text-sm tabular-nums">
                  {index + 1}
                </span>
                <h3 className="text-foreground text-base font-medium">{title}</h3>
                <p className="text-muted-foreground text-base text-pretty">{body}</p>
              </li>
            ))}
          </ol>
        </Band>
      </section>

      <section className="grid gap-6 px-8 pt-4 pb-14 lg:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)] lg:gap-16 lg:px-28 lg:pb-20">
        <h2 className="text-foreground text-xl font-medium tracking-tight md:text-2xl lg:text-3xl">
          {t('faqTitle')}
        </h2>
        <div className="flex min-w-0 flex-col gap-5">
          <div className="border-border divide-border divide-y border-y">
            {faq.map(([question, answer]) => (
              <details key={question}>
                <summary className="text-foreground outline-ring min-h-11 cursor-pointer py-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2">
                  {question}
                </summary>
                <p className="text-muted-foreground pb-4 text-base text-pretty">{answer}</p>
              </details>
            ))}
          </div>
          <p className="text-muted-foreground text-sm">
            {t('contact')}{' '}
            <Link href="/contact" className="text-foreground underline underline-offset-4">
              {t('contactLink')}
            </Link>
          </p>
        </div>
      </section>
    </PageFrame>
  );
}
