'use client';

import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { type AutosizeTextAreaRef, Textarea } from '../../primitives/textarea';

/** `BOT_LIMITS` in `@kortix/api-contract` bots.ts: the agent prompt a Bot's instructions write. */
export const INSTRUCTIONS_MAX = 20_000;
/** The instructions field grows with its text up to this height, then scrolls under a fade. */
const INSTRUCTIONS_MIN_HEIGHT = 200;
const INSTRUCTIONS_MAX_HEIGHT = 420;

/**
 * The Bot's instructions: a field that grows with its text up to
 * `INSTRUCTIONS_MAX_HEIGHT`, then scrolls. While more text sits below the
 * fold, one straight fade from the field's surface to transparent covers its
 * last lines. ⌘Enter / Ctrl+Enter saves; the count shows near the limit.
 */
export function BotInstructionsField({
  id,
  labelledBy,
  value,
  onChange,
  onSave,
  disabled,
  readOnly,
}: {
  id: string;
  labelledBy: string;
  value: string;
  onChange: (value: string) => void;
  onSave: () => void;
  disabled?: boolean;
  /** Shown, never edited: the field takes focus and selection, and ⌘Enter does nothing. */
  readOnly?: boolean;
}) {
  const t = useTranslations('botPage.settings');
  const ref = useRef<AutosizeTextAreaRef>(null);
  const [below, setBelow] = useState(false);

  const measure = useCallback(() => {
    const el = ref.current?.textArea;
    if (!el) return;
    setBelow(el.scrollHeight - el.scrollTop - el.clientHeight > 1);
  }, []);

  // The field resizes itself after a typing pause, so watch its box as well as its scroll.
  useEffect(() => {
    const el = ref.current?.textArea;
    if (!el) return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    el.addEventListener('scroll', measure, { passive: true });
    return () => {
      observer.disconnect();
      el.removeEventListener('scroll', measure);
    };
  }, [measure]);
  useEffect(measure, [value, measure]);

  return (
    <div className="space-y-2">
      <div className="relative">
        <Textarea
          ref={ref}
          id={id}
          aria-labelledby={labelledBy}
          value={value}
          maxLength={INSTRUCTIONS_MAX}
          minHeight={INSTRUCTIONS_MIN_HEIGHT}
          maxHeight={INSTRUCTIONS_MAX_HEIGHT}
          disabled={disabled}
          readOnly={readOnly}
          className="font-normal"
          placeholder={t('instructionsPlaceholder')}
          onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
            if (event.nativeEvent.isComposing) return;
            if (readOnly) return;
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              onSave();
            }
          }}
          onChange={(event) => onChange(event.target.value)}
        />
        {/* Inside the field's 1px border, on its surface colour (`bg-popover`, the input surface): one even ramp to transparent. */}
        <div
          aria-hidden
          className={cn(
            'from-popover pointer-events-none absolute inset-x-px bottom-px h-12 rounded-b-lg bg-gradient-to-t to-transparent',
            below ? 'opacity-100' : 'opacity-0',
          )}
        />
      </div>
      {value.length > INSTRUCTIONS_MAX * 0.8 ? (
        <p className="text-muted-foreground text-right text-xs tabular-nums">
          {value.length.toLocaleString()} / {INSTRUCTIONS_MAX.toLocaleString()}
        </p>
      ) : null}
    </div>
  );
}
