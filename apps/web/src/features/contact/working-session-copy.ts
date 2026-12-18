import { useTranslations } from '@/i18n/use-translations';

export const WORKING_SESSION_PATH = '/working-session';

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
  title: 'Scope your first AI pilot.',
  subtitle:
    'Bring one workflow your team runs today. We’ll map what agents could handle across your tools, where your team would sign off, and what it would take to run a pilot.',
  bookingTitle: 'Work with our team',
  bookingMeta: '30-minute video call with the Kortix team.',
  intakeTitle: 'Start with your email',
  intakeIntro: 'Share a few details so we can tailor your session, then choose a time.',
  intakeNote: 'Next: tell us what you want to run, then pick a time.',
  proofSecurity: 'SOC 2 Type I verified',
  proofDeployment: 'Cloud, VPC or on-prem',
  processTitle: 'What we’ll cover',
  step1Title: 'Your workflow and tools',
  step1Body:
    'Identify the steps to hand off and the systems the agent would need to read or update.',
  step2Title: 'What IT needs to sign off',
  step2Body:
    'Discuss identity, permissions, approval steps, the audit trail, and where Kortix would run.',
  step3Title: 'What makes a pilot worth running',
  step3Body: 'Decide what to pilot, who should own it, and what to measure before expanding.',
  faqTitle: 'Before the session',
  faq1: 'Do we need to connect our tools first?',
  answer1:
    'No. Bring a description or a sanitized example. Don’t include credentials or sensitive data in the form.',
  faq2: 'Who should join?',
  answer2:
    'Bring the person who knows the workflow. If access or deployment is the main question, bring whoever owns those decisions.',
  faq3: 'Can we discuss deployment or pricing?',
  answer3: 'Yes. Tell us what matters to your team and we’ll make time for it in the session.',
  contact: 'Need support instead?',
  contactLink: 'Contact Kortix',
} as const;

export function useWorkingSessionCopy() {
  const t = useTranslations('workingSession');
  return (key: keyof typeof workingSessionCopy) =>
    t.has?.(key) ? t(key) : workingSessionCopy[key];
}
