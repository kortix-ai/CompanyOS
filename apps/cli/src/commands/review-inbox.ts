import { parseArgs } from 'node:util';
import type {
  ReviewInboxAction,
  ReviewInboxItem,
  ReviewInboxPart,
  ReviewInboxQuery,
  ReviewInboxSubmission,
} from '@kortix/sdk';
import { kortixFromAuth, withKortixScope } from '../api/sdk.ts';
import { splitHelp } from '../command-argv.ts';
import { emitJson, fail, resolveProjectContext, surfaceApiError } from '../command-helpers.ts';
import { boxFeatureFlags } from '../feature-flags.ts';
import { envWorkspaceId } from '../project-link.ts';
import { terminalName } from '../terminal-text.ts';

export const REVIEW_INBOX_HELP = `
Usage: kortix review <command> --v2 [--workspace <id>] [--host <name>] [--json]

  submit --ask <one line> --subject <stable name> --key <retry key>
         --image <path>@<sha> | --video <path>@<sha> | --capture <path>@<sha>
         [--diff <base>..<head>] [--artifact <Kortix doc id>] [--session <origin id>]
         [--reviewer-id <user id>] [--reviewer-agent <name>] [--require-human]
         [--item <id> --revision <version being replaced>]
  list   [--status open|needs_you|waiting|done|dismissed|expired] [--kind <kind>]
         [--risk none|low|medium|high] [--agent <name>] [--session <id>] [--cursor <token>] [--limit <1-200>]
  show   <id> [--revision <version>]
  act    <id> approve|changes|reject|dismiss|comment --revision <version> --key <retry key> [-m <feedback>]

Submit up to 12 parts in order. The first image, video or capture is the main visual.
Use workspace paths and full commit SHAs. Retry identical requests with the same key.
Use a new key for each revision or decision. Approving an output accepts that version only.
`;

const str = { type: 'string' } as const;
const bool = { type: 'boolean' } as const;
const part = { ...str, multiple: true } as const;
const common = { v2: bool, workspace: str, project: str, host: str, json: bool };
const options = {
  submit: {
    ...common,
    ask: str,
    subject: str,
    key: str,
    item: str,
    revision: str,
    session: str,
    'reviewer-id': str,
    'reviewer-agent': str,
    'require-human': bool,
    image: part,
    video: part,
    capture: part,
    diff: part,
    artifact: part,
  },
  list: { ...common, status: str, kind: str, risk: str, agent: str, session: str, cursor: str, limit: str },
  show: { ...common, revision: str },
  act: { ...common, revision: str, key: str, message: { ...str, short: 'm' } },
} as const;

function positive(value: string | undefined, name: string) {
  if (!value || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`Pass a positive integer for --${name}.`);
  }
  return Number(value);
}

function evidence(type: string, value: string): ReviewInboxPart {
  if (type === 'diff') {
    const match = /^([0-9a-f]{40})\.\.([0-9a-f]{40})$/.exec(value);
    if (!match) throw new Error('Pass --diff <base>..<head> with two full commit SHAs.');
    return { type, base: match[1], head: match[2] };
  }
  if (type === 'artifact') return { type: 'kortix_doc', artifact_id: value };
  const match = /^(.+)@([0-9a-f]{40})$/.exec(value);
  if (!match) throw new Error(`Pass --${type} <path>@<sha> with a full commit SHA.`);
  return { type, path: match[1], ref: match[2] };
}

function parseCommand(argv: string[]) {
  const {
    values: flags,
    positionals,
    tokens,
  } = parseArgs({
    args: argv,
    options: { ...options.submit, ...options.list, ...options.show, ...options.act },
    allowPositionals: true,
    tokens: true,
  });
  const sub = positionals[0] === 'ls' ? 'list' : positionals[0];
  if (sub !== 'submit' && sub !== 'act' && sub !== 'list' && sub !== 'show') {
    throw new Error('Use review submit, list, show or act with --v2.');
  }
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (!Object.hasOwn(options[sub], token.name)) {
      throw new Error(`--${token.name} is not valid for review ${sub}.`);
    }
    if (seen.has(token.name) && !Array.isArray(flags[token.name])) {
      throw new Error(`Pass --${token.name} only once.`);
    }
    seen.add(token.name);
  }
  const count = sub === 'act' ? 3 : sub === 'show' ? 2 : 1;
  if (positionals.length !== count) throw new Error(`Check arguments with 'kortix review ${sub} --v2 --help'.`);
  if (flags.workspace && flags.project) throw new Error('Choose one workspace.');
  const ctx = { projectArg: flags.workspace ?? flags.project, hostArg: flags.host, json: flags.json };
  const id = positionals[1];
  if (sub === 'list') {
    const query: ReviewInboxQuery = {
      status: flags.status as ReviewInboxQuery['status'],
      kind: flags.kind as ReviewInboxQuery['kind'],
      risk: flags.risk as ReviewInboxQuery['risk'],
      agent: flags.agent,
      session_id: flags.session,
      cursor: flags.cursor,
      limit: flags.limit === undefined ? undefined : positive(flags.limit, 'limit'),
    };
    return { ...ctx, sub, query } as const;
  }
  const revision = flags.revision === undefined ? undefined : positive(flags.revision, 'revision');
  if (sub === 'show') return { ...ctx, sub, id, revision } as const;
  if (!flags.key?.trim()) throw new Error('Pass --key to identify retries of this request.');
  if (sub === 'act') {
    const verdict = positionals[2];
    if (!revision || !['approve', 'changes', 'comment', 'reject', 'dismiss'].includes(verdict)) {
      throw new Error('Pass a verdict and --revision for the exact version you inspected.');
    }
    if ((verdict === 'changes' || verdict === 'comment') && !flags.message?.trim()) {
      throw new Error('Pass --message with your feedback.');
    }
    const action: ReviewInboxAction = {
      key: flags.key,
      expected_revision: revision,
      verdict: verdict as ReviewInboxAction['verdict'],
      feedback: flags.message,
    };
    return { ...ctx, sub, id, action } as const;
  }
  if (
    !flags.ask?.trim() ||
    flags.ask.length > 200 ||
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(flags.ask) ||
    !flags.subject?.trim()
  ) {
    throw new Error('Pass --subject and a one-line --ask of up to 200 characters.');
  }
  if (Boolean(flags.item) !== Boolean(revision)) throw new Error('Resubmit with both --item and --revision.');
  // parseArgs groups repeated options by name. Preserve mixed file order from the command line.
  const parts: ReviewInboxPart[] = [];
  for (const token of tokens) {
    if (token.kind === 'option' && ['image', 'video', 'capture', 'diff', 'artifact'].includes(token.name)) {
      parts.push(evidence(token.name, token.value!));
    }
  }
  const main = parts.findIndex((p) => ['image', 'video', 'capture'].includes(p.type));
  if (main < 0 || parts.length > 12) throw new Error('Pass up to 12 parts including an image, video or capture.');
  const input: ReviewInboxSubmission = {
    kind: 'output',
    key: flags.key,
    subject_key: flags.subject,
    ask: flags.ask,
    main_index: main,
    parts,
    review_item_id: flags.item,
    expected_revision: revision,
    origin_session_id: flags.session,
    reviewer_id: flags['reviewer-id'],
    reviewer_agent: flags['reviewer-agent'],
    require_human: flags['require-human'],
  };
  return { ...ctx, sub, input } as const;
}

function printItem(item: ReviewInboxItem) {
  const revision = item.revision ?? item.current_revision;
  const visual = item.main_visual;
  console.log(
    terminalName(
      `${item.id}  v${revision}  ${item.status}  ${item.ask}  ${visual.path ?? visual.label ?? visual.type}`,
    ),
  );
  for (const part of item.parts ?? []) {
    const ref = part.path
      ? `${part.path}@${part.ref}`
      : (part.artifact_id ?? (part.base && part.head ? `${part.base}..${part.head}` : ''));
    if (ref) console.log(terminalName(`  ${part.type}  ${ref}`));
  }
  for (const event of item.events ?? []) {
    console.log(terminalName(`  v${event.revision}  ${event.event_type}  ${event.body ?? ''}`));
  }
}

export async function runReviewInbox(argv: string[]): Promise<number> {
  const box = boxFeatureFlags();
  if (box && !box.has('review_v2')) return fail('Review v2 is disabled in this workspace.');
  const help = splitHelp(argv, REVIEW_INBOX_HELP);
  if (help !== null) return help;
  let command;
  try {
    command = parseCommand(argv);
  } catch (error) {
    return fail(terminalName((error as Error).message));
  }
  const ctx = await resolveProjectContext(command);
  if (!ctx) return 1;
  const review = kortixFromAuth(ctx.auth).project(ctx.projectId).review;
  try {
    return await withKortixScope(ctx.auth, async () => {
      if (command.sub === 'list') {
        const page = await review.inbox(command.query);
        if (command.json) emitJson(page);
        else {
          page.items.forEach(printItem);
          if (page.next_cursor) console.log(`Next page  --cursor ${terminalName(page.next_cursor)}`);
        }
        return 0;
      }
      const workspace = envWorkspaceId();
      if (command.sub === 'submit' && (!workspace || workspace === ctx.projectId)) {
        command.input.origin_session_id ??= process.env.KORTIX_SESSION_ID;
      }
      const result =
        command.sub === 'submit'
          ? await review.v2.submit(command.input)
          : command.sub === 'act'
            ? await review.v2.act(command.id, command.action)
            : await review.v2.get(command.id, command.revision);
      if (command.json) emitJson(result);
      else printItem(result.item);
      return 0;
    });
  } catch (error) {
    return surfaceApiError(error);
  }
}
