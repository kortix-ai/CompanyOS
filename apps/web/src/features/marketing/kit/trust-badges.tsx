import Link from '@/components/site-link';
import { useTranslations } from '@/i18n/use-translations';
import Image from 'next/image';

const LINK_CLASS = 'outline-ring block rounded-md focus-visible:outline-2 focus-visible:outline-offset-2';
const SVG_CLASS = 'text-foreground size-14';
const OUTLINE_CLASS = 'fill-foreground/5 stroke-muted-foreground';
const SEAL_TILE = 'bg-white';

export function TrustBadges({ linkOrigin = '' }: { linkOrigin?: string } = {}) {
  const t = useTranslations('trustBadges');
  const href = `${linkOrigin}/security`;

  return (
    <ul className="flex shrink-0 flex-wrap items-center gap-2">
      <li>
        {/* The AICPA seal authorization expires 18 Dec 2027. Renew or remove it by then.
            The official PNG must be served unchanged and link directly to AICPA. */}
        <a href="https://www.aicpa.org/soc4so" target="_blank" rel="noopener noreferrer" className={`${LINK_CLASS} grid size-14 place-items-center`}>
          {/* The square fits inside the circle without clipping the registration mark. */}
          <span className={`grid size-12 place-items-center rounded-full ${SEAL_TILE}`}>
            <Image
              src="/marketing/trust/aicpa-soc2-seal-black.png"
              alt={t('soc2TypeII')}
              width={32}
              height={32}
              className="size-8"
              unoptimized
            />
          </span>
        </a>
      </li>
      <li>
        <Link href={href} aria-label={t('gdpr')} className={LINK_CLASS}>
          <svg viewBox="0 0 56 56" aria-hidden className={SVG_CLASS}>
            <circle cx="28" cy="28" r="24" className={OUTLINE_CLASS} />
            {Array.from({ length: 12 }, (_, index) => (
              <path
                key={index}
                d="m28 7.5.6 1.8h1.9L29 10.4l.6 1.8L28 11.1l-1.6 1.1.6-1.8-1.5-1.1h1.9Z"
                transform={`rotate(${index * 30} 28 28)`}
                className="fill-muted-foreground"
              />
            ))}
            <text x="28" y="32" textAnchor="middle" fontSize="11" fontWeight="600" fill="currentColor">
              {t('gdprMark')}
            </text>
          </svg>
        </Link>
      </li>
    </ul>
  );
}
