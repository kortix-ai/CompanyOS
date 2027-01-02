/**
 * Synthetic content for the `LinkApply` review build. Nothing here opens a
 * link: `summarizeSample` answers from this file after a short delay, and only
 * for the sample links below. Harbor Notes does not exist.
 */
export type WorkSummary = {
  title: string;
  link: string;
  /** Each fact names the part of the supplied work it comes from. */
  facts: readonly { text: string; source: string }[];
};

export const SAMPLE_LINKS = [
  { label: 'Use the summary sample', href: 'https://example.com/harbor-notes' },
  { label: 'Use the retry sample', href: 'https://example.com/harbor-notes?fail=once' },
] as const;

const HARBOR_NOTES = [
  {
    text: 'A notes app for small harbor teams, released as open source.',
    source: 'README, Overview',
  },
  { text: 'Tide tables stay readable offline from a local cache.', source: 'README, Offline use' },
  { text: 'The changelog lists 4 releases from March to June 2026.', source: 'CHANGELOG' },
] as const;

const DELAY_MS = 1200;
let failNext = true;

/** Throws for every link that is not a sample, and on each first try of the failing sample. */
export async function summarizeSample(link: string): Promise<WorkSummary> {
  await new Promise((resolve) => setTimeout(resolve, DELAY_MS));
  const sample = SAMPLE_LINKS.find(({ href }) => href === link);
  const fails = sample === SAMPLE_LINKS[1] && failNext;
  if (sample === SAMPLE_LINKS[1]) failNext = !failNext;
  if (!sample || fails) throw new Error('No sample summary');
  return { title: 'Harbor Notes', link, facts: HARBOR_NOTES };
}
