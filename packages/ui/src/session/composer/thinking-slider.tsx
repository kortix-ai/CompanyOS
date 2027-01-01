'use client';

/**
 * Thinking effort as a slider: Auto, then each level. The phone form of
 * `ReasoningEffortPane`, and the web twin of the mobile app's `ThinkingSlider`
 * (`apps/mobile/components/session/ThinkingSlider.tsx`): keep the two in step.
 *
 * The thumb follows the finger 1:1, stretches with speed and springs onto the
 * nearest stop with the finger's velocity. Stops near the thumb swell and the
 * level's name rolls in the direction of travel. The fill heats up with the
 * position itself: blue for the everyday levels, amber for xhigh, ember with
 * drifting sparks for max.
 *
 * Only transform, colour and opacity change, written straight to the elements,
 * so a drag renders nothing but the name. Reduced motion: no spring, no
 * stretch, no swell, still sparks. A vertical drag stays the drawer's.
 */

import { animate, motion, useMotionValue } from 'motion/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

import { useTranslations } from '../../i18n';
import { useReducedMotion } from '../../lib/reduced-motion';
import { cn } from '../../lib/utils';
import { effortLabel } from './reasoning-effort-selector';

const TRACK_HEIGHT = 44;
/** The thumb's slot is as wide as the track is tall; the knob sits inside it. */
const THUMB_SIZE = TRACK_HEIGHT;
const DOT_SIZE = 5;
/** Release and tap: keeps the drag's velocity and lands with a small give. */
const SNAP_SPRING = { type: 'spring', visualDuration: 0.36, bounce: 0.28 } as const;
const SQUASH_SPRING = { type: 'spring', visualDuration: 0.32, bounce: 0.45 } as const;
/** A pick made elsewhere (another model, the keyboard). */
const FOLLOW = { duration: 0.24, ease: [0.23, 1, 0.32, 1] } as const;
/** Pixels per second at which the knob is fully stretched. */
const STRETCH_VELOCITY = 1800;
/** A finger this far along is a drag; this far across first, it is a scroll. */
const DRAG_START = 6;
const DRAG_FAIL = 12;

const CLEAR = 'rgb(127 127 127 / 0.25)';
const BLUE = 'var(--kortix-blue)';
const AMBER = '#ff9a1f'; // audit:allow xhigh, the mobile slider's warm amber
const EMBER = '#ff5630'; // audit:allow max, the mobile slider's hot ember

type Heat = 0 | 1 | 2;
function heatOf(level: string | null): Heat {
  const name = (level ?? '').toLowerCase().replace(/[\s_-]/g, '');
  if (name === 'max' || name === 'ultra') return 2;
  if (name === 'xhigh' || name === 'extrahigh') return 1;
  return 0;
}
const HEAT_FILL = [BLUE, AMBER, EMBER] as const;
const HEAT_TEXT = ['text-kortix-blue', 'text-kortix-orange', 'text-kortix-red'] as const;

const clamp = (value: number, max: number) => Math.min(max, Math.max(0, value));

/** The stop closest to a thumb offset. Offsets outside the track clamp to the ends. Pure. */
export function nearestStop(offset: number, travel: number, count: number): number {
  if (count < 2 || travel <= 0) return 0;
  return clamp(Math.round((offset / travel) * (count - 1)), count - 1);
}

export interface ThinkingSliderProps {
  /** `reasoningEffortChoices(...)` for the selected model. Empty = render nothing. */
  choices: readonly string[];
  /** The current variant, or null = model default. */
  selectedVariant: string | null | undefined;
  onVariantChange: (variant: string | null) => void;
  title: string;
  className?: string;
}

export function ThinkingSlider(props: ThinkingSliderProps) {
  return props.choices.length > 0 ? <Slider {...props} /> : null;
}

function Slider({ choices, selectedVariant, onVariantChange, title, className }: ThinkingSliderProps) {
  const t = useTranslations('threads');
  const reducedMotion = useReducedMotion();
  // Keyed by content: the picker passes a new array on every render.
  const key = choices.join('\n');
  const stops = useMemo<(string | null)[]>(() => [null, ...key.split('\n')], [key]);
  const count = stops.length;
  const selectedIndex = Math.max(0, stops.indexOf(selectedVariant ?? null));
  const maxIndex = stops.findIndex((level) => heatOf(level) === 2);

  // The stop under the thumb: the name, the passed dots and the sparks read it.
  const [live, setLive] = useState({ index: selectedIndex, from: selectedIndex });
  const showStop = useCallback((index: number) => setLive((prev) => (prev.index === index ? prev : { index, from: prev.index })), []);
  const level = stops[live.index] ?? null;
  const heat = heatOf(level);
  const nameOf = (stop: string | null) => (stop === null ? t('auto') : effortLabel(stop));

  const track = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLDivElement>(null);
  const knob = useRef<HTMLDivElement>(null);
  const fill = useRef<HTMLDivElement>(null);
  const sparks = useRef<HTMLDivElement>(null);
  const dots = useRef<(HTMLSpanElement | null)[]>([]);

  const [width, setWidth] = useState(0);
  const travel = Math.max(0, width - THUMB_SIZE);
  useLayoutEffect(() => {
    const el = track.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const offset = useMotionValue(0);
  /** 0 at rest, 1 fully stretched along the track. */
  const stretch = useMotionValue(0);

  useLayoutEffect(() => {
    const step = travel / (count - 1);
    const fills = stops.map((stop) => (stop === null ? CLEAR : HEAT_FILL[heatOf(stop)]));
    const paint = () => {
      // The spring may overshoot; the knob and the fill stay inside the track.
      const x = clamp(offset.get(), travel);
      if (thumb.current) thumb.current.style.transform = `translateX(${x}px)`;
      const at = step > 0 ? x / step : 0;
      const low = Math.min(count - 2, Math.floor(at));
      if (fill.current) {
        fill.current.style.transform = `translateX(${x - travel}px)`;
        fill.current.style.backgroundColor = `color-mix(in srgb, ${fills[low]}, ${fills[low + 1]} ${((at - low) * 100).toFixed(1)}%)`;
      }
      if (sparks.current) sparks.current.style.opacity = maxIndex < 0 ? '0' : String(clamp(1 + at - maxIndex, 1));
      dots.current.forEach((dot, index) => {
        if (!dot) return;
        const near = reducedMotion ? 0 : Math.max(0, 1 - Math.abs(x - index * step) / (THUMB_SIZE * 1.6));
        dot.style.transform = `translateX(${index * step}px) scale(${1 + near})`;
      });
    };
    const squash = () => {
      const s = stretch.get();
      if (knob.current) knob.current.style.transform = `scale(${1 + 0.2 * s}, ${1 - 0.14 * s})`;
    };
    paint();
    squash();
    const offs = [offset.on('change', paint), stretch.on('change', squash)];
    return () => offs.forEach((off) => off());
  }, [stops, count, travel, maxIndex, reducedMotion, offset, stretch]);

  const drag = useRef<{ id: number; x: number; y: number; from: number; on: boolean; lastX: number; lastT: number; speed: number } | null>(null);
  // The first layout snaps; a level or model changed elsewhere eases there. The
  // slider's own pick is already on its way (`settling`) and keeps its spring.
  const laidOut = useRef({ travel: 0, count });
  const settling = useRef<number | null>(null);
  useLayoutEffect(() => {
    const same = laidOut.current.travel === travel && laidOut.current.count === count;
    laidOut.current = { travel, count };
    const own = same && settling.current === selectedIndex;
    settling.current = null;
    if (own || drag.current?.on) return;
    showStop(selectedIndex);
    const target = (selectedIndex * travel) / (count - 1);
    if (same && travel > 0 && !reducedMotion) animate(offset, target, FOLLOW);
    else offset.jump(target);
  }, [selectedIndex, travel, count, reducedMotion, offset, showStop]);
  useEffect(
    () => () => {
      offset.stop();
      stretch.stop();
    },
    [offset, stretch],
  );

  const settle = (index: number, velocity: number) => {
    const target = (index * travel) / (count - 1);
    if (reducedMotion) offset.jump(target);
    else animate(offset, target, { ...SNAP_SPRING, velocity });
    showStop(index);
    if (index === selectedIndex) return;
    settling.current = index;
    onVariantChange(stops[index] ?? null);
  };
  const relax = () => {
    if (!reducedMotion) animate(stretch, 0, SQUASH_SPRING);
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, from: 0, on: false, lastX: event.clientX, lastT: event.timeStamp, speed: 0 };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== event.pointerId) return;
    if (!d.on) {
      if (Math.abs(event.clientY - d.y) > DRAG_FAIL) {
        drag.current = null;
        return;
      }
      if (Math.abs(event.clientX - d.x) < DRAG_START) return;
      // From here, so the thumb does not jump by the distance that started the drag.
      offset.stop();
      Object.assign(d, { on: true, x: event.clientX, from: clamp(offset.get(), travel), lastX: event.clientX, lastT: event.timeStamp });
      return;
    }
    const dt = event.timeStamp - d.lastT;
    if (dt > 0) {
      // Eased toward the speed: a raw velocity flickers from event to event.
      d.speed += (((event.clientX - d.lastX) / dt) * 1000 - d.speed) * 0.5;
      d.lastX = event.clientX;
      d.lastT = event.timeStamp;
    }
    offset.set(clamp(d.from + event.clientX - d.x, travel));
    if (!reducedMotion) {
      stretch.stop();
      stretch.set(stretch.get() + (Math.min(1, Math.abs(d.speed) / STRETCH_VELOCITY) - stretch.get()) * 0.3);
    }
    showStop(nearestStop(offset.get(), travel, count));
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== event.pointerId) return;
    drag.current = null;
    if (d.on) {
      // A finger that stopped before it lifted throws nothing.
      settle(nearestStop(offset.get(), travel, count), event.timeStamp - d.lastT > 80 ? 0 : d.speed);
      relax();
      return;
    }
    if (!reducedMotion) void animate(stretch, 0.8, { duration: 0.09 }).then(relax);
    settle(nearestStop(event.clientX - event.currentTarget.getBoundingClientRect().left - THUMB_SIZE / 2, travel, count), 0);
  };
  /** The browser took the touch (a scroll): back to the level in force. */
  const onPointerCancel = () => {
    const wasOn = drag.current?.on;
    drag.current = null;
    if (!wasOn) return;
    settle(selectedIndex, 0);
    relax();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Inside cmdk's root, which would move and pick a model row with these keys.
    // Escape, Tab and Mod+1..9 still bubble, as in `ReasoningEffortPane`.
    if (event.key === 'Escape' || event.key === 'Tab') return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    event.stopPropagation();
    const next = {
      ArrowRight: selectedIndex + 1,
      ArrowUp: selectedIndex + 1,
      ArrowLeft: selectedIndex - 1,
      ArrowDown: selectedIndex - 1,
      Home: 0,
      End: count - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const index = clamp(next, count - 1);
    if (index !== selectedIndex) onVariantChange(stops[index] ?? null);
  };

  return (
    <div className={cn('flex flex-col gap-2', className)}>
      <div className="flex items-baseline justify-between overflow-hidden text-sm">
        <span className="text-muted-foreground">{title}</span>
        <motion.span
          key={level ?? ''}
          aria-hidden
          className={cn('font-medium', level === null ? 'text-foreground' : HEAT_TEXT[heat])}
          initial={live.index === live.from || reducedMotion ? false : { opacity: 0, y: live.index > live.from ? 9 : -9 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.18, ease: [0.215, 0.61, 0.355, 1] }}
        >
          {nameOf(level)}
        </motion.span>
      </div>
      <div
        ref={track}
        role="slider"
        tabIndex={0}
        aria-label={t('thinkingEffort')}
        aria-valuemin={0}
        aria-valuemax={count - 1}
        aria-valuenow={selectedIndex}
        aria-valuetext={nameOf(stops[selectedIndex] ?? null)}
        // The offsets count from the left in every language.
        dir="ltr"
        // A sideways drag is the slider's; a vertical one still scrolls or closes the drawer.
        data-base-ui-swipe-ignore="x"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onKeyDown={onKeyDown}
        className="focus-visible:ring-ring relative w-full cursor-pointer touch-pan-y rounded-full outline-none select-none focus-visible:ring-2"
        style={{ height: TRACK_HEIGHT }}
      >
        <div className="bg-active absolute inset-0 overflow-hidden rounded-full">
          {/* One track-wide pill slides out from the left edge up to the thumb's far side. */}
          <div ref={fill} className={cn('absolute inset-0 overflow-hidden rounded-full', width === 0 && 'invisible')}>
            {heat === 2 ? (
              <div ref={sparks} className="absolute inset-0" style={{ opacity: 0 }}>
                <ThinkingSparkles width={width} still={reducedMotion} />
              </div>
            ) : null}
          </div>
          {stops.map((stop, index) => (
            <span
              key={stop ?? ''}
              ref={(node) => {
                dots.current[index] = node;
              }}
              className={cn('absolute rounded-full', index < live.index ? 'bg-white/70' : 'bg-muted-foreground/40')}
              style={{ width: DOT_SIZE, height: DOT_SIZE, top: (TRACK_HEIGHT - DOT_SIZE) / 2, left: (THUMB_SIZE - DOT_SIZE) / 2 }}
            />
          ))}
        </div>
        <div ref={thumb} className="pointer-events-none absolute top-0 left-0 p-1" style={{ width: THUMB_SIZE, height: THUMB_SIZE }}>
          <div ref={knob} className="size-full rounded-full bg-white shadow-md" />
        </div>
      </div>
    </div>
  );
}

const SPARK_COUNT = 14;
/** How long a spark takes to drift across the track (every third one takes half). */
const SPARK_DRIFT_MS = 5200;
const SPARK_FRAMES = 20;

/** Fades at both ends, so the loop has no seam; twinkles between them. */
function sparkOpacity(seed: number, at: number): number {
  const twinkle = 0.55 + 0.45 * Math.sin((at * (3 + (seed % 4)) + seed * 0.618) * Math.PI * 2);
  return Math.min(1, at * 8, (1 - at) * 8) * twinkle;
}

/** The fill at max: amber to ember with a few sparks drifting to the right. */
function ThinkingSparkles({ width, still }: { width: number; still: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const running = [...(root.current?.children ?? [])].map((node, seed) => {
      const spark = node as HTMLElement;
      const start = (seed * 0.618) % 1;
      spark.style.transform = `translateX(${start * width}px)`;
      spark.style.opacity = String(sparkOpacity(seed, start));
      if (still || typeof spark.animate !== 'function') return undefined;
      const duration = seed % 3 === 0 ? SPARK_DRIFT_MS / 2 : SPARK_DRIFT_MS;
      const frames = Array.from({ length: SPARK_FRAMES + 1 }, (_, i) => {
        const at = i / SPARK_FRAMES;
        return { transform: `translateX(${at * width}px)`, opacity: sparkOpacity(seed, at) };
      });
      return spark.animate(frames, { duration, iterations: Infinity, delay: -start * duration });
    });
    return () => running.forEach((animation) => animation?.cancel());
  }, [width, still]);
  return (
    <div ref={root} className="absolute inset-0" style={{ background: `linear-gradient(to right, ${AMBER}, ${EMBER})` }}>
      {Array.from({ length: SPARK_COUNT }, (_, seed) => {
        const size = 2 + (seed % 3) * 0.8;
        return (
          <span
            key={seed}
            className="absolute left-0 rounded-full bg-white"
            style={{ width: size, height: size, top: 5 + ((seed * 0.377) % 1) * (TRACK_HEIGHT - 10 - size) }}
          />
        );
      })}
    </div>
  );
}
