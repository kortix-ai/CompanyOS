'use client';

import {
  DotsThreeIcon,
  GithubLogoIcon,
  GoogleLogoIcon,
  type Icon,
  LinkedinLogoIcon,
  RedditLogoIcon,
  SparkleIcon,
  TiktokLogoIcon,
  UsersIcon,
  XLogoIcon,
  YoutubeLogoIcon,
} from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';

import { useTranslations } from '@/i18n/use-translations';
import { track } from '@/lib/track';
import { Button } from '@kortix/ui/button';
import { StepNav } from '@kortix/ui/internal/auth/auth-primitives';
import { OnboardingOptions, USE_CASE_ICONS } from '@kortix/ui/workspace/home/onboarding-options';
import { useCases } from '@kortix/ui/workspace/home/workspace-onboarding-steps';

import {
  HEARD_FROM,
  readSignupAnswers,
  rememberSignupAnswers,
  type HeardFrom,
  type SignupAnswers,
} from './signup-answers';

const HEARD_FROM_ICONS: Record<HeardFrom, Icon> = {
  youtube: YoutubeLogoIcon,
  x: XLogoIcon,
  linkedin: LinkedinLogoIcon,
  tiktok: TiktokLogoIcon,
  reddit: RedditLogoIcon,
  github: GithubLogoIcon,
  google_search: GoogleLogoIcon,
  ai_assistant: SparkleIcon,
  friend_or_colleague: UsersIcon,
  other: DotsThreeIcon,
};

/** Product names read the same in every language; the rest come from the catalog. */
const HEARD_FROM_NAMES: Partial<Record<HeardFrom, string>> = {
  youtube: 'YouTube',
  x: 'X (Twitter)',
  linkedin: 'LinkedIn',
  tiktok: 'TikTok',
  reddit: 'Reddit',
  github: 'GitHub',
};

const QUESTIONS = ['heard_from', 'use_case'] as const;

/**
 * The two questions between the new account and the trial Checkout: where the
 * person heard about Kortix, and what they will use it for. One click each,
 * and each can be skipped. Every answer is one `signup_question_answered`
 * event, sent on the click: most people who leave do so on the Checkout right
 * after this, and their answers are the ones worth reading.
 */
export function SignupQuestions({ onDone }: { onDone: () => void }) {
  const t = useTranslations('signupQuestions');
  const tSetup = useTranslations('workspaceOnboarding');
  const [answers, setAnswers] = useState<SignupAnswers>(readSignupAnswers);
  const [index, setIndex] = useState(answers.heard_from ? 1 : 0);
  const question = QUESTIONS[index]!;

  // A new question moves focus to its heading, so a screen reader reads the
  // screen that replaced the old one. Not on first paint: the page just loaded.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);
  useEffect(() => {
    if (moved.current) headingRef.current?.focus();
  }, [index]);
  const go = (next: number) => {
    moved.current = true;
    setIndex(next);
  };

  const answer = (given: SignupAnswers) => {
    const next = { ...answers, ...given };
    setAnswers(next);
    rememberSignupAnswers(next);
    track(
      'signup_question_answered',
      { question, answer: given[question] ?? 'skipped' },
      { beforeNavigation: true },
    );
    if (index < QUESTIONS.length - 1) go(index + 1);
    else onDone();
  };

  const title = question === 'heard_from' ? t('heardFrom.title') : tSetup('profile.title');
  const progress = (step: number) => tSetup('progress', { current: step + 1, total: QUESTIONS.length });

  return (
    // `sm:-mx-6` takes back the page column's padding: the grid is then as wide
    // as the workspace wizard's, and the longest answer fits on one line.
    <div className="flex flex-col items-center gap-8 sm:-mx-6" data-testid="signup-questions">
      <StepNav
        className="w-40"
        current={index}
        total={QUESTIONS.length}
        label={progress(index)}
        stepLabel={progress}
        onSelect={go}
      />
      <h1
        ref={headingRef}
        tabIndex={-1}
        className="text-foreground text-center text-2xl font-medium tracking-tight text-balance outline-none"
      >
        {title}
      </h1>
      <div className="w-full">
        {question === 'heard_from' ? (
          <OnboardingOptions
            label={title}
            options={HEARD_FROM.map((id) => ({
              id,
              label: HEARD_FROM_NAMES[id] ?? t(`heardFrom.${id}`),
              mark: HEARD_FROM_ICONS[id],
            }))}
            value={answers.heard_from === 'skipped' ? undefined : answers.heard_from}
            onPick={(id) => answer({ heard_from: id })}
          />
        ) : (
          <OnboardingOptions
            label={title}
            options={useCases.map((id) => ({ id, label: tSetup(`useCases.${id}`), mark: USE_CASE_ICONS[id] }))}
            value={answers.use_case === 'skipped' ? undefined : answers.use_case}
            onPick={(id) => answer({ use_case: id })}
          />
        )}
      </div>
      <Button
        type="button"
        variant="link"
        className="text-muted-foreground hover:text-foreground hit-area-2 no-underline hover:no-underline"
        onClick={() => answer({ [question]: 'skipped' })}
      >
        {tSetup('skip')}
      </Button>
    </div>
  );
}
