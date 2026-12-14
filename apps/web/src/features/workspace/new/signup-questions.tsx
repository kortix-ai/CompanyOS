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
import { useState } from 'react';

import { useTranslations } from '@/i18n/use-translations';
import { track } from '@/lib/track';
import { useAuth } from '@/features/providers/auth-provider';
import { OnboardingFrame, SkipButton, StepActions } from '@kortix/ui/workspace/home/onboarding-frame';
import { OnboardingOptions, USE_CASE_ICONS } from '@kortix/ui/workspace/home/onboarding-options';
import {
  readOnboardingChat,
  readSignupSolo,
  useCases,
  visibleOnboardingSteps,
} from '@kortix/ui/workspace/home/workspace-onboarding-steps';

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
 * The first two steps of a new person's setup: where they heard about Kortix,
 * and what they will use it for. One click each, and each can be skipped.
 * They are asked before there is a workspace: it is created while they answer
 * (`onFirstAnswer`), and its setup wizard goes on from the third step, on the
 * same screen with the same step bar (`OnboardingFrame`). Every answer is one
 * `signup_question_answered` event, sent on the click.
 */
export function SignupQuestions({ onFirstAnswer, onDone }: { onFirstAnswer: () => void; onDone: () => void }) {
  const t = useTranslations('signupQuestions');
  const tSetup = useTranslations('workspaceOnboarding');
  const { signOut } = useAuth();
  const [answers, setAnswers] = useState<SignupAnswers>(readSignupAnswers);
  const [index, setIndex] = useState(answers.heard_from ? 1 : 0);
  const question = QUESTIONS[index]!;
  // The wizard's own count, plus the question only this screen asks.
  const [total] = useState(
    () =>
      1 +
      visibleOnboardingSteps({
        current: 'profile',
        modelReady: false,
        chat: readOnboardingChat(),
        invite: !readSignupSolo(),
      }).length,
  );

  const answer = (given: SignupAnswers) => {
    const next = { ...answers, ...given };
    setAnswers(next);
    rememberSignupAnswers(next);
    track(
      'signup_question_answered',
      { question, answer: given[question] ?? 'skipped' },
      { beforeNavigation: true },
    );
    onFirstAnswer();
    if (index < QUESTIONS.length - 1) setIndex(index + 1);
    else onDone();
  };

  const title = question === 'heard_from' ? t('heardFrom.title') : tSetup('profile.title');

  return (
    <OnboardingFrame
      data-testid="signup-questions"
      step={question}
      title={title}
      progress={{ current: index, total, onSelect: setIndex }}
      onSignOut={() => void signOut()}
    >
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
      <StepActions>
        <SkipButton onClick={() => answer({ [question]: 'skipped' })} />
      </StepActions>
    </OnboardingFrame>
  );
}
