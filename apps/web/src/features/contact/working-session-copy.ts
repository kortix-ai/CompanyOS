import { defaultLocale, locales } from '@/i18n/config';
import { useLocale, useTranslations } from '@/i18n/use-translations';

export const WORKING_SESSION_PATH = '/working-session';

const WORKING_SESSION_PAGE = new RegExp(
  `^(?:/(?:${locales.join('|')}))?${WORKING_SESSION_PATH}/?$`,
);

/**
 * Whether `usePathname()` is the booking page. The prerendered HTML sees the
 * internal `/en/working-session`, the browser the public `/working-session`.
 * Comparing either with `useWorkingSessionHref()` breaks hydration.
 */
export function isWorkingSessionPage(pathname: string): boolean {
  return WORKING_SESSION_PAGE.test(pathname);
}

export const workingSessionCopy = {
  cta: 'Book a working session',
  solutions: 'Solutions',
  email: 'Work email',
  continue: 'Continue',
  errorEmail: 'Enter a valid email address.',
  formTitle: 'Tell us about the workflow',
  formDescription: 'Share the process you want to improve. We’ll use it to tailor your session.',
  goal: 'What would you like an agent to do?',
  goalPlaceholder: 'Describe the work in a sentence or two. No sensitive data.',
  errorGoal: 'Tell us what you want the agent to do.',
  skipSize: 'Prefer not to say',
  submit: 'Save and pick a time',
  saveError: 'We couldn’t save your details. They’re still here. Please try again.',
  saved: 'Details received. Pick a time for your call.',
  calendarLoading: 'Loading available times…',
  calendarUnavailable: 'The calendar didn’t load here. Your details are saved.',
  calendarDetails: 'Choose a time for a 30-minute call with the Kortix team.',
  openCalendar: 'Open calendar in a new tab',
  privacyNote: 'We’ll use your details to prepare and follow up on this session.',
  privacyLink: 'Privacy policy',
  intakeTitle: 'Start with your email',
  intakeIntro: 'Share a few details so we can tailor your session, then choose a time.',
} as const;

export function useWorkingSessionCopy() {
  const t = useTranslations('workingSession');
  return (key: keyof typeof workingSessionCopy) =>
    t.has?.(key) ? t(key) : workingSessionCopy[key];
}

export function useWorkingSessionHref() {
  const locale = useLocale();
  return locale === defaultLocale ? WORKING_SESSION_PATH : `/${locale}${WORKING_SESSION_PATH}`;
}
