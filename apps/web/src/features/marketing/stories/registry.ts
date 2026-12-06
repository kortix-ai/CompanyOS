/**
 * The scroll stories: one campaign page each, at `/stories/<slug>`, and the
 * index at `/stories`. Each story is its own route folder under
 * `app/[locale]/(public)/stories/`; this list holds what the index, the
 * metadata and the sitemap read, in index order.
 *
 * Add a story: a record here, a folder `stories/<slug>/page.tsx`, its copy in
 * `<slug>/content.ts`, its scene under `art/`, and its poster and share card
 * in `public/marketing/stories/`. The middleware already serves every path
 * under `/stories`.
 */
export type Story = {
  slug: string;
  /** The page title and the index card title. The site template adds "| Kortix". */
  title: string;
  /** The meta description: 155 characters or fewer. */
  description: string;
  /** The index card's one line: the premise, not the pitch. */
  logline: string;
};

export const STORIES = [
  {
    slug: 'go-home',
    title: 'Tonight, go home',
    description:
      'Hand it an outcome, AI agents run it 24/7. A short story about one evening at the office, lived twice.',
    logline: '11:48 p.m. One window is still lit. Then the evening runs again, differently.',
  },
] as const satisfies readonly Story[];

export type StorySlug = (typeof STORIES)[number]['slug'];

export const storyPath = (slug: StorySlug) => `/stories/${slug}`;

/** A still from the story, 1600 × 1000, for the index card. */
export const storyPoster = (slug: StorySlug) => `/marketing/stories/${slug}-poster.webp`;

/** The share card: the symbol and the story title, 1200 × 630 (art-direction.md, OG and share cards). */
export const storyShareImage = (slug: StorySlug, title: string) => ({
  url: `/marketing/stories/${slug}-og.png`,
  width: 1200,
  height: 630,
  alt: title,
});

export function getStory(slug: StorySlug): Story {
  const story = STORIES.find((s) => s.slug === slug);
  if (!story) throw new Error(`Unknown story: ${slug}`);
  return story;
}

/** The call to action every story shares: the bar and the last frame. */
export const storyActions = {
  start: 'Start for free',
  call: 'Book a call',
} as const;

/** The index page's own words. */
export const storiesIndex = {
  title: 'Stories',
  description:
    'Short scroll stories about work, and what changes when you hand it an outcome and AI agents run it 24/7.',
  lead: 'Short stories about work, told by scroll. Each one ends the same way: you hand it an outcome, and you decide what lands.',
} as const;
