'use client';

/**
 * /debug/scroll-to-latest — the session chat's scroll-to-latest button, every
 * state, with no session and no sandbox.
 *
 * A fake transcript scrolls like the real one: scroll up and the button
 * appears; click it and it scrolls to the end. The state bar (or keys 1–4)
 * switches what the agent is doing below, so the caret, the working glyph and
 * the amber pills can be compared and their morph watched. Theme: the /debug
 * toggle, or press `D`.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { Tabs, TabsList, TabsTrigger } from '@kortix/ui/tabs';
import {
  ScrollToLatestButton,
  type ScrollToLatestStatus,
} from '@kortix/ui/session/thread/scroll-to-latest-button';

const STATES: { value: ScrollToLatestStatus; label: string }[] = [
  { value: 'idle', label: 'Idle' },
  { value: 'working', label: 'Working' },
  { value: 'question', label: 'Question' },
  { value: 'decision', label: 'Decision' },
];

const COUNTS = [1, 3] as const;

// The same "away from the end" rule the chat uses, in px from the bottom.
const AWAY_PX = 80;

const PARAGRAPHS = Array.from(
  { length: 40 },
  (_, i) =>
    `Step ${i + 1}. The agent reads the pricing page, compares the tiers, and writes down what each one includes so the summary can cite it.`,
);

export default function DebugScrollToLatestPage() {
  const [status, setStatus] = useState<ScrollToLatestStatus>('question');
  const [count, setCount] = useState<(typeof COUNTS)[number]>(1);
  const [away, setAway] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setAway(el.scrollHeight - el.scrollTop - el.clientHeight > AWAY_PX);
  }, []);

  const scrollToEnd = useCallback(() => {
    const el = scrollRef.current;
    el?.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, []);

  // Open scrolled up, so the button shows on the first paint.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight / 3;
    onScroll();
  }, [onScroll]);

  // 1–4 pick a state; the D key stays the theme toggle's.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const next = STATES[Number(event.key) - 1];
      if (next) setStatus(next.value);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div className="flex h-dvh flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b px-4 py-3">
        <Tabs value={status} onValueChange={(value) => setStatus(value as ScrollToLatestStatus)}>
          <TabsList variant="segmented">
            {STATES.map((state, index) => (
              <TabsTrigger key={state.value} value={state.value}>
                {state.label}
                <kbd className="text-muted-foreground ms-1.5 font-mono text-xs">{index + 1}</kbd>
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <Tabs value={String(count)} onValueChange={(value) => setCount(Number(value) as (typeof COUNTS)[number])}>
          <TabsList variant="segmented">
            {COUNTS.map((n) => (
              <TabsTrigger key={n} value={String(n)}>
                {n === 1 ? '1 question' : `${n} questions`}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <span className="text-muted-foreground text-xs">Scroll the transcript up to show the button.</span>
      </div>

      <div className="relative min-h-0 flex-1">
        <div ref={scrollRef} onScroll={onScroll} className="h-full overflow-y-auto">
          <div className="text-foreground mx-auto max-w-2xl space-y-4 px-4 py-8 text-sm leading-6">
            {PARAGRAPHS.map((text) => (
              <p key={text}>{text}</p>
            ))}
          </div>
        </div>
        <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center">
          <ScrollToLatestButton
            visible={away}
            status={status}
            questionCount={count}
            sessionId="debug-scroll-to-latest"
            onClick={scrollToEnd}
          />
        </div>
      </div>
    </div>
  );
}
