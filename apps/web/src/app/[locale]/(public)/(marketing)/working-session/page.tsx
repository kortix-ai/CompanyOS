import Link from '@/components/site-link';
import { useWorkingSessionCopy } from '@/features/contact/working-session-copy';
import { WorkingSessionEntry } from '@/features/contact/working-session-entry';
import { PageFrame } from '@/features/marketing/kit/page-frame';
import { marketingMetadataLayout } from '@/lib/seo/metadata';
import { ArrowUpRightIcon } from '@phosphor-icons/react/dist/ssr';

const { generateMetadata } = marketingMetadataLayout('/working-session');
export { generateMetadata };

export default function WorkingSessionPage() {
  const t = useWorkingSessionCopy();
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
      <section className="mx-auto grid max-w-7xl items-center gap-6 px-8 pt-24 pb-10 sm:px-12 sm:pt-36 sm:pb-16 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)] lg:gap-x-16 lg:gap-y-4 lg:px-28 lg:pt-40 lg:pb-20">
        <div className="flex min-w-0 flex-col items-start gap-5 sm:gap-7">
          <h1 className="text-foreground max-w-3xl text-5xl leading-none font-medium tracking-tighter text-balance sm:text-7xl xl:text-8xl">
            {t('title')}
          </h1>
          <p className="text-muted-foreground max-w-xl text-base leading-relaxed text-pretty sm:text-xl">
            {t('subtitle')}
          </p>
        </div>

        <section
          id="book"
          aria-labelledby="booking-title"
          className="bg-kortix-base row-start-2 scroll-mt-24 rounded-xl px-5 py-7 text-black sm:px-8 sm:py-9 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:px-10 lg:py-12"
        >
          <div className="flex flex-col gap-2">
            <h2
              id="booking-title"
              className="text-2xl leading-tight font-medium tracking-tight text-balance sm:text-4xl"
            >
              {t('bookingTitle')}
            </h2>
            <p className="text-sm sm:text-base">{t('bookingMeta')}</p>
          </div>
          <div className="mt-6 sm:mt-8">
            <WorkingSessionEntry source="working-session" />
            <p className="mt-3 text-sm leading-relaxed text-pretty">{t('intakeNote')}</p>
          </div>
        </section>

        <ul className="flex flex-wrap gap-x-5 text-sm font-medium lg:col-start-1 lg:row-start-2">
          <li>
            <Link
              href="/security"
              className="text-foreground inline-flex min-h-11 items-center gap-1.5 underline-offset-4 hover:underline"
            >
              {t('proofSecurity')}
              <ArrowUpRightIcon aria-hidden className="size-3.5" />
            </Link>
          </li>
          <li>
            <Link
              href="/self-hosted"
              className="text-foreground inline-flex min-h-11 items-center gap-1.5 underline-offset-4 hover:underline"
            >
              {t('proofDeployment')}
              <ArrowUpRightIcon aria-hidden className="size-3.5" />
            </Link>
          </li>
        </ul>
      </section>

      <section className="border-border border-y">
        <div className="mx-auto flex max-w-7xl flex-col gap-8 px-8 py-10 sm:px-12 sm:py-14 lg:px-28">
          <h2 className="text-foreground text-3xl leading-tight font-medium tracking-tight sm:text-4xl">
            {t('processTitle')}
          </h2>
          <ol className="border-border grid min-w-0 divide-y border-y md:grid-cols-3 md:divide-x md:divide-y-0">
            {agenda.map(([title, body]) => (
              <li key={title} className="min-w-0 space-y-2 py-5 md:px-6 md:first:ps-0 md:last:pe-0">
                <h3 className="text-foreground text-base font-medium">{title}</h3>
                <p className="text-muted-foreground max-w-sm text-sm leading-relaxed text-pretty">
                  {body}
                </p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section className="mx-auto grid max-w-7xl gap-6 px-8 py-12 sm:px-12 lg:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)] lg:gap-16 lg:px-28">
        <h2 className="text-foreground text-2xl font-medium tracking-tight sm:text-3xl">
          {t('faqTitle')}
        </h2>
        <div className="min-w-0">
          <div className="border-border divide-y border-y">
            {faq.map(([question, answer]) => (
              <details key={question}>
                <summary className="text-foreground min-h-11 cursor-pointer py-3 text-sm font-medium">
                  {question}
                </summary>
                <p className="text-muted-foreground max-w-xl pb-4 text-sm leading-relaxed text-pretty">
                  {answer}
                </p>
              </details>
            ))}
          </div>
          <p className="text-muted-foreground mt-5 text-sm">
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
