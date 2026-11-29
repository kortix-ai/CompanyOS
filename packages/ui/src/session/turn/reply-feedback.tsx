'use client';

/**
 * 👍 / 👎 on an agent's reply (flag `channels`). Each is a reaction on the
 * reply (`reply:<turn id>`): it never starts a turn, the agent reads it on its
 * next turn, and it counts toward the agent's feedback. A second click takes
 * it back. Nothing renders while the flag is off.
 */
import { reactionsOn, replyMessageKey } from '@kortix/sdk';
import { useFeatureFlag, useMessageReactions, useReactToMessage } from '@kortix/sdk/react';
import { ThumbsDownIcon, ThumbsUpIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { errorToast } from '../../primitives/toast';
import { useUiViewerId } from '../../providers/ui-provider';

const UP = '👍';
const DOWN = '👎';

export function ReplyFeedback({
  projectId,
  sessionId,
  turnId,
  inToolbar = false,
}: {
  projectId: string | undefined;
  sessionId: string | undefined;
  turnId: string;
  /** Inside a message row's toolbar: 14px glyphs, as the toolbar's other icons. */
  inToolbar?: boolean;
}) {
  const enabled = useFeatureFlag(projectId ?? '', 'channels').enabled && !!projectId && !!sessionId;
  const viewerId = useUiViewerId() ?? null;
  const ids = sessionId ? [sessionId] : [];
  const list = useMessageReactions(projectId ?? '', ids, { enabled });
  const react = useReactToMessage(projectId ?? '', viewerId);
  const t = useTranslations('spaces.reactions');
  if (!enabled || !sessionId) return null;
  const key = replyMessageKey(turnId);
  const mine = new Set(reactionsOn(list.data ?? [], sessionId, key, viewerId).reactions.filter((r) => r.mine).map((r) => r.emoji));
  const toggle = (emoji: string) => {
    const add = !mine.has(emoji);
    react.mutate(
      { sessionId, messageKey: key, emoji, add },
      { onError: () => errorToast(t('reactFailed')) },
    );
    // One verdict per reply: choosing the other one takes this one back.
    const other = emoji === UP ? DOWN : UP;
    if (add && mine.has(other)) react.mutate({ sessionId, messageKey: key, emoji: other, add: false });
  };
  const glyph = inToolbar ? 'size-3.5' : 'size-[1.05rem]';
  return (
    <>
      {([
        [UP, ThumbsUpIcon, t('goodResponse')],
        [DOWN, ThumbsDownIcon, t('badResponse')],
      ] as const).map(([emoji, Icon, label]) => (
        <Hint key={emoji} label={label} side="top">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            aria-pressed={mine.has(emoji)}
            onClick={() => toggle(emoji)}
            className={cn('hit-area-3', mine.has(emoji) && 'bg-foreground/8')}
          >
            <Icon weight={mine.has(emoji) ? 'fill' : undefined} className={cn(glyph, mine.has(emoji) ? 'text-foreground' : 'text-muted-foreground')} />
          </Button>
        </Hint>
      ))}
    </>
  );
}
