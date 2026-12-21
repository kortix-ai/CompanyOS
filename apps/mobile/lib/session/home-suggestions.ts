/**
 * The project home's suggestions (ChatGPT iOS, Jay 2026-12-21): up to four
 * one-line prompts above the focused composer, built from what the workspace
 * already reaches. A connected connector gives a prompt with its logo; an
 * image on the clipboard gives "Attach copied image". Workspaces with fewer
 * than four fill the rest with everyday work prompts.
 *
 * A tap writes `prompt` into the composer as short markdown (a goal line,
 * then a list), with the cursor at the end; `title` is the short line the row shows.
 */

export type HomeSuggestion =
  | {
      kind: 'connector';
      id: string;
      title: string;
      prompt: string;
      /** The connector's name, for its monogram when the logo fails. */
      name: string;
      iconUrl: string | null;
    }
  | { kind: 'prompt'; id: string; title: string; prompt: string }
  | { kind: 'clipboard-image'; id: string; title: string };

/** What the suggestions read from a connector (`AdminConnector`). */
export interface SuggestionConnector {
  slug: string;
  name: string;
  status: string;
  iconUrl?: string | null;
}

export const MAX_HOME_SUGGESTIONS = 4;

interface Template {
  /** Matched against the connector's slug and name, lowercased, spaces and dashes removed. */
  match: string[];
  title: string;
  prompt: string;
}

/** Most specific first: `googlecalendar` before a bare `google`. */
const CONNECTOR_TEMPLATES: Template[] = [
  {
    match: ['gmail'],
    title: 'Summarize my unread emails',
    prompt: [
      "Summarize my unread emails from the last 24 hours.",
      "",
      "Group them into:",
      "- Needs a reply",
      "- FYI",
      "- Can wait",
      "",
      "For each one that needs a reply, say in one line what the sender wants and draft a short answer.",
    ].join('\n'),
  },
  {
    match: ['outlook'],
    title: 'Triage my Outlook inbox',
    prompt: [
      "Triage my Outlook inbox from the last 24 hours.",
      "",
      "Sort it into:",
      "- Needs a reply today",
      "- FYI",
      "- Can wait",
      "",
      "Draft short replies for the urgent ones.",
    ].join('\n'),
  },
  {
    match: ['googlecalendar', 'calendar'],
    title: 'Plan my day from my calendar',
    prompt: [
      "Plan my day from today's calendar.",
      "",
      "For each meeting:",
      "- Who is in it",
      "- What it is about",
      "- What I should prepare",
      "",
      "Then suggest two focus blocks in the free time.",
    ].join('\n'),
  },
  {
    match: ['slack'],
    title: 'Catch me up on Slack',
    prompt: [
      "Catch me up on Slack from the last day.",
      "",
      "List:",
      "- Threads where I was mentioned or asked something",
      "- Decisions that were made",
      "- Anything that still waits on me",
    ].join('\n'),
  },
  {
    match: ['github'],
    title: 'Review my open pull requests',
    prompt: [
      "Review my open GitHub pull requests and the ones waiting on my review.",
      "",
      "For each pull request:",
      "- Status of checks and reviews",
      "- What has to happen next to merge it",
    ].join('\n'),
  },
  {
    match: ['linear'],
    title: "What's on my plate in Linear",
    prompt: [
      "Show my Linear issues that are in progress or due this week.",
      "",
      "- Order them by priority",
      "- Mark the blocked ones and say why",
    ].join('\n'),
  },
  {
    match: ['jira'],
    title: 'Summarize my Jira tickets',
    prompt: [
      "Summarize my open Jira tickets for this sprint.",
      "",
      "- Order them by priority",
      "- Point out anything blocked or overdue",
    ].join('\n'),
  },
  {
    match: ['notion'],
    title: 'Find my recent Notion notes',
    prompt: [
      "Find the Notion pages I edited this week.",
      "",
      "For each page:",
      "- A two-line summary",
      "- Every open action item, with its owner",
    ].join('\n'),
  },
  {
    match: ['googledrive', 'drive'],
    title: 'Find a file in Drive',
    prompt: [
      "Find the Google Drive files that changed this week in folders I use.",
      "",
      "For each file:",
      "- What changed",
      "- Whether it needs my input",
    ].join('\n'),
  },
  {
    match: ['googlesheets', 'sheets'],
    title: 'Analyze a spreadsheet',
    prompt: [
      "Analyze my most recently edited Google Sheet.",
      "",
      "Tell me:",
      "- What it tracks",
      "- Trends and odd values",
      "- One chart that would explain it best",
    ].join('\n'),
  },
  {
    match: ['hubspot', 'salesforce'],
    title: 'Review my open deals',
    prompt: [
      "Review my open deals and their stage.",
      "",
      "- Point out deals with no activity in the last two weeks",
      "- Draft a short follow-up for each of them",
    ].join('\n'),
  },
  {
    match: ['figma'],
    title: 'Review my latest Figma file',
    prompt: [
      "Review my most recently edited Figma file.",
      "",
      "Cover:",
      "- The screens in it",
      "- Inconsistencies in spacing, type and color",
      "- A fix for each inconsistency",
    ].join('\n'),
  },
];

/** Everyday work prompts that need no connector; a shuffle picks from all of them. */
const GENERAL_PROMPTS: Array<{ id: string; title: string; prompt: string }> = [
  {
    id: 'research-brief',
    title: 'Research a topic and write a brief',
    prompt: [
      "Research a topic and write a one-page brief.",
      "",
      "Topic: ",
      "",
      "Include:",
      "- Key facts",
      "- Main players",
      "- Recent changes",
      "- Three questions worth asking",
      "",
      "Cite your sources.",
    ].join('\n'),
  },
  {
    id: 'weekly-update',
    title: 'Draft my weekly team update',
    prompt: [
      "Help me draft my weekly team update.",
      "",
      "Ask me for:",
      "- What shipped",
      "- What is in progress",
      "- What is blocked",
      "",
      "Then write it as a short, clear update with a headline.",
    ].join('\n'),
  },
  {
    id: 'notes-to-tasks',
    title: 'Turn my notes into a task list',
    prompt: [
      "Turn my meeting notes into a task list.",
      "",
      "- One owner and one due date per task",
      "- Open questions in a separate list",
      "",
      "Notes:",
      "",
    ].join('\n'),
  },
  {
    id: 'build-page',
    title: 'Build a simple web page',
    prompt: [
      "Build a simple, clean one-page website.",
      "",
      "Idea: ",
      "",
      "- Responsive on phone and desktop",
      "- Show me a live preview when it is ready",
    ].join('\n'),
  },
  {
    id: 'email-draft',
    title: 'Write a clear, polite email',
    prompt: [
      "Write a clear, polite email.",
      "",
      "To: ",
      "About: ",
      "",
      "- Short, friendly, to the point",
      "- End with one clear next step",
    ].join('\n'),
  },
  {
    id: 'plan-week',
    title: 'Plan my week around my priorities',
    prompt: [
      "Help me plan my week.",
      "",
      "My top priorities:",
      "- ",
      "",
      "Give each day a focus, put the hardest work first, and leave room for surprises.",
    ].join('\n'),
  },
  {
    id: 'slides-outline',
    title: 'Outline a short presentation',
    prompt: [
      "Outline a short presentation.",
      "",
      "Topic: ",
      "Audience: ",
      "",
      "- 8 to 10 slides",
      "- One idea per slide, with a headline and three points",
    ].join('\n'),
  },
  {
    id: 'explain-simply',
    title: 'Explain something in plain words',
    prompt: [
      "Explain this in plain words, as if to a smart friend outside the field.",
      "",
      "Topic: ",
      "",
      "Use one everyday example and keep it under 200 words.",
    ].join('\n'),
  },
  {
    id: 'meeting-prep',
    title: 'Prepare me for a meeting',
    prompt: [
      "Prepare me for a meeting.",
      "",
      "Meeting: ",
      "With: ",
      "",
      "Give me:",
      "- The goal in one line",
      "- Three points to make",
      "- Questions they may ask, with short answers",
    ].join('\n'),
  },
  {
    id: 'compare-options',
    title: 'Compare options and recommend one',
    prompt: [
      "Compare these options and recommend one.",
      "",
      "Options:",
      "- ",
      "- ",
      "",
      "Weigh cost, effort and risk in a small table, then say which you would pick and why.",
    ].join('\n'),
  },
  {
    id: 'proofread',
    title: 'Proofread and tighten my text',
    prompt: [
      "Proofread and tighten this text. Keep my voice; fix grammar and cut filler.",
      "",
      "Text:",
      "",
    ].join('\n'),
  },
];

/**
 * A small seeded random generator (mulberry32): one seed always gives the
 * same order, so a showing stays still while it is on screen.
 */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates on a copy; the input stays untouched. */
function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/[\s_-]+/g, '');
}

function templateFor(connector: SuggestionConnector): Template | null {
  const keys = [normalize(connector.slug), normalize(connector.name)];
  for (const template of CONNECTOR_TEMPLATES) {
    if (template.match.some((m) => keys.some((k) => k.includes(m)))) return template;
  }
  return null;
}

/**
 * The rows, at most `MAX_HOME_SUGGESTIONS`: the clipboard image first (it is
 * the freshest), then one per active connector with a template (one per
 * template, so two Gmail accounts give one row), then general prompts.
 *
 * With a `seed`, the connector rows and the general prompts are each
 * shuffled, so every showing gives a fresh set. The same seed always gives
 * the same rows. Without one the order is fixed.
 */
export function buildHomeSuggestions(input: {
  connectors: readonly SuggestionConnector[] | undefined;
  clipboardHasImage: boolean;
  seed?: number;
}): HomeSuggestion[] {
  const random = input.seed === undefined ? null : seededRandom(input.seed);
  const rows: HomeSuggestion[] = [];
  if (input.clipboardHasImage) {
    rows.push({ kind: 'clipboard-image', id: 'clipboard-image', title: 'Attach the image you copied' });
  }
  const used = new Set<Template>();
  const connectorRows: HomeSuggestion[] = [];
  for (const connector of input.connectors ?? []) {
    if (connector.status !== 'active') continue;
    const template = templateFor(connector);
    if (!template || used.has(template)) continue;
    used.add(template);
    connectorRows.push({
      kind: 'connector',
      id: `connector:${connector.slug}`,
      title: template.title,
      prompt: template.prompt,
      name: connector.name,
      iconUrl: connector.iconUrl ?? null,
    });
  }
  for (const row of random ? shuffled(connectorRows, random) : connectorRows) {
    if (rows.length >= MAX_HOME_SUGGESTIONS) break;
    rows.push(row);
  }
  for (const general of random ? shuffled(GENERAL_PROMPTS, random) : GENERAL_PROMPTS) {
    if (rows.length >= MAX_HOME_SUGGESTIONS) break;
    rows.push({ kind: 'prompt', id: `prompt:${general.id}`, title: general.title, prompt: general.prompt });
  }
  return rows;
}
