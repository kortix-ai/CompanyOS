import Link from '@/components/site-link';
import { useTranslations } from '@/i18n/use-translations';

const SOC_TYPES = [
  { type: 'II', messageKey: 'soc2TypeII' },
  { type: 'I', messageKey: 'soc2TypeI' },
] as const;

const LINK_CLASS = 'outline-ring block rounded-md focus-visible:outline-2 focus-visible:outline-offset-2';
const SVG_CLASS = 'text-foreground size-14';
const OUTLINE_CLASS = 'fill-foreground/5 stroke-muted-foreground';

export function TrustBadges({ linkOrigin = '' }: { linkOrigin?: string } = {}) {
  const t = useTranslations('trustBadges');
  const href = `${linkOrigin}/security`;

  return (
    <ul className="flex shrink-0 flex-wrap items-center gap-2">
      {SOC_TYPES.map(({ type, messageKey }) => (
        <li key={type}>
          <Link href={href} aria-label={t(messageKey)} className={LINK_CLASS}>
            <svg viewBox="0 0 56 56" aria-hidden className={SVG_CLASS}>
              <path
                d="M28 3 49 9v17c0 12-9 22-21 27C16 48 7 38 7 26V9Z"
                className={OUTLINE_CLASS}
                strokeLinejoin="round"
              />
              <text x="28" y="25" textAnchor="middle" fontSize="12" fontWeight="600" fill="currentColor">
                {t('soc2Mark')}
              </text>
              <text x="28" y="37" textAnchor="middle" fontSize="9" fontWeight="500" className="fill-muted-foreground">
                {t('typeMark', { type })}
              </text>
            </svg>
          </Link>
        </li>
      ))}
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
