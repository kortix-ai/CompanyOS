'use client';

import Footer from '@/components/home/footer';
import { cn } from '@kortix/ui';
import type { CSSProperties, ReactNode, Ref } from 'react';

import type { StorySlug } from './registry';
import { StoryActions, StoryBar } from './story-chrome';

export type StoryTheme = 'dark' | 'light';

/** The words every story carries. Each story keeps its own in `<slug>/content.ts`. */
export type StoryCopy = {
  /** One line per beat, in story order. The timeline says when each shows. */
  captions: readonly { line: string; sub?: string }[];
  /** The last frame: the title (the page's h1), one line under it, and the trust line under the actions. */
  final: { title: string; lead: string; trust: string };
  hint: string;
};

/**
 * The frame every scroll story shares: a section `screens + 1` viewports tall
 * whose stage sticks to the viewport, the bar, the captions, the progress
 * dots, a status line (bottom left, the scene writes it), the last frame with
 * both actions, and the site footer after it. The story puts its art in
 * `children`, under the captions, and mounts its scene on `ref` with
 * `mountScrollStory` (engine/scroll-story.ts), which looks these parts up by
 * `data-part`.
 *
 * `theme` paints the words and buttons: `dark` takes the dark tokens, `light`
 * the light ones, whatever the visitor's own theme. The footer below follows
 * the visitor's theme.
 */
export function ScrollStory({
  ref,
  slug,
  label,
  screens,
  copy,
  theme,
  finalBackdrop,
  className,
  children,
}: {
  ref: Ref<HTMLElement>;
  slug: StorySlug;
  /** The section's accessible name, e.g. "Tonight, go home: a short story". */
  label: string;
  /** Screens of scroll: the timeline's `screens`. */
  screens: number;
  copy: StoryCopy;
  theme: StoryTheme;
  /** Drawn behind the last frame's words, so they read over the scene. */
  finalBackdrop?: ReactNode;
  /** Classes for the stage, e.g. its background before the scene paints. */
  className?: string;
  children: ReactNode;
}) {
  return (
    <>
      <div className={cn(theme === 'dark' && 'dark')} data-theme-preview={theme === 'light' ? 'pure-light' : undefined}>
        <section
          ref={ref}
          aria-label={label}
          style={{ '--story-screens': screens + 1 } as CSSProperties}
          className="relative h-[calc(var(--story-screens)*100vh)] supports-[height:100svh]:h-[calc(var(--story-screens)*100svh)]"
        >
          <div data-part="stage" className={cn('bg-background sticky top-0 h-svh overflow-hidden', className)}>
            <StoryBar source={`story-${slug}`} />
            {children}

            <ol className="m-0 list-none p-0">
              {copy.captions.map((c) => (
                <li
                  key={c.line}
                  data-part="caption"
                  className="pointer-events-none absolute inset-x-4 bottom-20 mx-auto max-w-3xl text-center opacity-0 sm:bottom-24"
                >
                  <p className="text-foreground text-3xl font-medium tracking-tight text-balance transition-colors duration-slower md:text-5xl">
                    {c.line}
                  </p>
                  {c.sub ? (
                    <p className="text-muted-foreground mt-3 text-base text-balance transition-colors duration-slower md:text-lg">
                      {c.sub}
                    </p>
                  ) : null}
                </li>
              ))}
            </ol>

            <div
              data-part="final"
              inert
              className="invisible absolute inset-x-4 top-1/3 isolate mx-auto max-w-3xl -translate-y-1/2 text-center opacity-0"
            >
              {finalBackdrop}
              <h1 className="text-foreground text-5xl font-medium tracking-tight text-balance md:text-7xl">{copy.final.title}</h1>
              <p className="text-muted-foreground mx-auto mt-4 max-w-md text-base text-balance md:text-lg">{copy.final.lead}</p>
              <StoryActions source={`story-${slug}`} place="end" className="mt-7 flex-col justify-center sm:flex-row" />
              <p className="text-muted-foreground mt-5 text-xs text-balance md:text-sm">{copy.final.trust}</p>
            </div>

            <span
              data-part="status"
              aria-hidden
              className="text-muted-foreground absolute bottom-5 left-4 text-sm whitespace-nowrap tabular-nums sm:left-6"
            />
            <span
              data-part="hint"
              className="text-muted-foreground absolute bottom-5 left-1/2 hidden -translate-x-1/2 text-sm whitespace-nowrap sm:block"
            >
              {copy.hint} ↓
            </span>
            <div aria-hidden className="absolute top-1/2 right-2 grid -translate-y-1/2 gap-2.5 sm:right-4">
              {Array.from({ length: copy.captions.length + 1 }, (_, i) => (
                <i
                  key={i}
                  data-part="dot"
                  className="bg-muted-foreground data-[on=true]:bg-foreground block size-1.5 rounded-full opacity-40 transition-[opacity,background-color] duration-normal data-[on=true]:opacity-100"
                />
              ))}
            </div>
          </div>
        </section>
      </div>
      <Footer />
    </>
  );
}
