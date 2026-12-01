'use client';

import { CheckIcon, XIcon } from '@phosphor-icons/react';
import { useEffect, useRef } from 'react';

import { isDarkDocument, useIsDark } from '../../../hooks/use-is-dark';
import { useTranslations } from '../../../i18n';
import { useReducedMotion } from '../../../lib/reduced-motion';
import { cn } from '../../../lib/utils';
import { Button } from '../../../primitives/button';
import Hint from '../../../primitives/hint';
import Loading from '../../../primitives/loading';
import { ICON_BUTTON } from './dictation-control';
import type { ComposerDictation } from './use-composer-dictation';

/** One meter bar: 2 px wide with a 2 px gap. */
const BAR_WIDTH = 2;
const BAR_STEP = 4;
/** Below this level a bar is silence and draws at the baseline's opacity. */
const SILENCE = 0.04;
/** The opacity of silence (the dotted baseline); louder bars rise to 1. */
const QUIET_ALPHA = 0.3;
/**
 * Height curve: the meter level saturates on loud speech, so drawn linearly
 * most bars hit the ceiling and read as a flat block. Raising it to this power
 * spreads mid levels out, so a phrase keeps its shape and only peaks reach
 * full height.
 */
const HEIGHT_CURVE = 1.8;
/** Transcribing: one soft light crosses the frozen waveform every 1.6 s. */
const SWEEP_MS = 1600;
/** Half-width (px) of the sweep's light. */
const SWEEP_BAND = 72;
/** A bar's opacity outside the sweep while transcribing. */
const SWEEP_FLOOR = 0.25;

/**
 * The live level as bars across the whole width, newest on the right. Before
 * the take has history, the empty slots are a dotted baseline, so the bar
 * reads as "listening" from the first frame. While the clip transcribes the
 * bars freeze and dim, and a soft light sweeps across them (`processing`):
 * the words being worked on are the progress, so no label is needed.
 */
function LevelMeter({
  levels,
  processing,
  sweep,
}: {
  levels: readonly number[];
  processing: boolean;
  /** Animate the processing light; off under reduced motion. */
  sweep: boolean;
}) {
  const dark = useIsDark();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const levelsRef = useRef(levels);
  /** Where the processing light is (px from the left), or null for none. */
  const sweepRef = useRef<number | null>(null);
  const drawRef = useRef<() => void>(() => {});

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const draw = () => {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const ratio = window.devicePixelRatio || 1;
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
        canvas.width = Math.round(width * ratio);
        canvas.height = Math.round(height * ratio);
      }
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, width, height);
      // The token resolves to a modern color syntax (oklch, color-mix). A
      // canvas that cannot parse it keeps the sentinel: draw in currentColor's
      // nearest plain fallback instead of silent black.
      ctx.fillStyle = '#010203';
      ctx.fillStyle = getComputedStyle(canvas).color;
      if (ctx.fillStyle === '#010203') ctx.fillStyle = isDarkDocument() ? '#ffffff' : '#000000';
      const slots = Math.floor((width + BAR_STEP - BAR_WIDTH) / BAR_STEP);
      const history = levelsRef.current;
      const offset = width - (slots * BAR_STEP - (BAR_STEP - BAR_WIDTH));
      const light = sweepRef.current;
      for (let i = 0; i < slots; i++) {
        const level = history[history.length - slots + i];
        const x = offset + i * BAR_STEP;
        // 1 outside processing; under the sweep's light, up to 1 from the floor.
        const lit =
          light === null ? 1 : SWEEP_FLOOR + (1 - SWEEP_FLOOR) * Math.exp(-(((x - light) / SWEEP_BAND) ** 2));
        if (level === undefined) {
          ctx.globalAlpha = QUIET_ALPHA * lit;
          ctx.beginPath();
          ctx.roundRect(x, height / 2 - 1, BAR_WIDTH, 2, 1);
          ctx.fill();
          continue;
        }
        // Brightness follows loudness: silence is the faint dotted baseline,
        // and each bar brightens with its level up to full contrast at a peak.
        const loudness = level < SILENCE ? 0 : Math.min(1, level);
        ctx.globalAlpha = (QUIET_ALPHA + (1 - QUIET_ALPHA) * loudness) * lit;
        const bar = Math.max(2, Math.round(loudness ** HEIGHT_CURVE * height));
        ctx.beginPath();
        ctx.roundRect(x, (height - bar) / 2, BAR_WIDTH, bar, 1);
        ctx.fill();
      }
    };
    drawRef.current = draw;
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    levelsRef.current = levels;
    drawRef.current();
  }, [levels, processing, dark]);

  // The processing light: one pass left to right per SWEEP_MS, from off the
  // left edge to off the right edge, then again until the text arrives.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!processing || !sweep || !canvas) return;
    let frame = 0;
    const startedAt = performance.now();
    const tick = (now: number) => {
      const span = canvas.clientWidth + SWEEP_BAND * 2;
      sweepRef.current = -SWEEP_BAND + (((now - startedAt) % SWEEP_MS) / SWEEP_MS) * span;
      drawRef.current();
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      sweepRef.current = null;
    };
  }, [processing, sweep]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      className={cn(
        'h-7 min-w-0 flex-1',
        // Both ends fade instead of being cut: the oldest bars on the left,
        // the newest into Done on the right.
        '[mask-image:linear-gradient(to_right,transparent,black_3rem,black_calc(100%-2rem),transparent)]',
        // Reduced motion has no sweep: the frozen bars dim instead.
        processing && !sweep ? 'text-muted-foreground/60' : 'text-foreground',
      )}
    />
  );
}

/**
 * A dictation take in progress. It takes the composer's whole toolbar row:
 * Discard, the live waveform across the full width, and Done. No clock and no
 * status text: the moving waveform says "recording", the light sweeping the
 * frozen waveform says "transcribing", and Done's spinner answers the click.
 * Done (or Enter) puts the words at the caret; Escape discards.
 */
export function DictationBar({ dictation }: { dictation: ComposerDictation }) {
  const t = useTranslations('dictation');
  const reduceMotion = useReducedMotion();
  const transcribing = dictation.phase === 'transcribing';

  return (
    <div
      role="group"
      aria-label={t('recording')}
      className="animate-in fade-in-0 flex w-full min-w-0 items-center gap-2 duration-(--duration-normal) motion-reduce:animate-none"
    >
      <Hint side="top" label={t('discard')}>
        <span className="inline-flex">
          <Button
            type="button"
            variant="ghost"
            size="icon-base"
            aria-label={t('discard')}
            onClick={dictation.cancel}
            className={ICON_BUTTON}
          >
            <XIcon className="size-4" />
          </Button>
        </span>
      </Hint>
      {/* Reduced motion keeps the live level: it is the only sign the mic hears you. */}
      <LevelMeter
        levels={dictation.levels}
        processing={transcribing}
        sweep={!reduceMotion}
      />
      {/* Off screen: the change to transcribing is announced, never shown. */}
      <span role="status" className="sr-only">
        {transcribing ? t('transcribing') : ''}
      </span>
      {transcribing ? (
        <Button
          type="button"
          size="icon-base"
          aria-label={t('transcribing')}
          disabled
          className="shrink-0 rounded-full p-0 hit-area-3"
        >
          <Loading className="size-3.5 shrink-0" />
        </Button>
      ) : (
        <Hint side="top" label={t('finish')}>
          <span className="inline-flex">
            <Button
              type="button"
              size="icon-base"
              aria-label={t('finish')}
              onClick={dictation.finish}
              className="shrink-0 rounded-full p-0 hit-area-3"
            >
              <CheckIcon weight="bold" className="size-4" />
            </Button>
          </span>
        </Hint>
      )}
    </div>
  );
}
