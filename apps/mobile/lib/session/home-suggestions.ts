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

/** Everyday work prompts that need no connector. */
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
];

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
 */
export function buildHomeSuggestions(input: {
  connectors: readonly SuggestionConnector[] | undefined;
  clipboardHasImage: boolean;
}): HomeSuggestion[] {
  const rows: HomeSuggestion[] = [];
  if (input.clipboardHasImage) {
    rows.push({ kind: 'clipboard-image', id: 'clipboard-image', title: 'Attach the image you copied' });
  }
  const used = new Set<Template>();
  for (const connector of input.connectors ?? []) {
    if (rows.length >= MAX_HOME_SUGGESTIONS) break;
    if (connector.status !== 'active') continue;
    const template = templateFor(connector);
    if (!template || used.has(template)) continue;
    used.add(template);
    rows.push({
      kind: 'connector',
      id: `connector:${connector.slug}`,
      title: template.title,
      prompt: template.prompt,
      name: connector.name,
      iconUrl: connector.iconUrl ?? null,
    });
  }
  for (const general of GENERAL_PROMPTS) {
    if (rows.length >= MAX_HOME_SUGGESTIONS) break;
    rows.push({ kind: 'prompt', id: `prompt:${general.id}`, title: general.title, prompt: general.prompt });
  }
  return rows;
}
