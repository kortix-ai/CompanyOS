/**
 * `kortix_browser`: the Browser connector, the agent's one way to a Platinum
 * browser. `open` with no account opens the session's own browser: fresh, no
 * saved login (./session.ts openOwnSessionBrowser, the browser agent-browser in
 * the session launches into). `open` with an account opens that account's
 * saved sign-in (./accounts.ts). `create_account` adds an account for the
 * person the agent works for (./accounts.ts createForCaller); `status` and
 * `report_signed_out` act on one account (the account the gateway resolved:
 * `--account`, the session's binding, or the only one). The account and the
 * caller come from the per-call token (./call-token.ts), never from the
 * arguments.
 *
 * Risk: `open` with an account is a write (it acts as the person on the site):
 * in a workspace whose tool rules follow risk it asks a person first, and
 * "allow for this session" covers the rest of the session. With no account the
 * gateway runs it as a read: it reaches no one's identity. The other tools,
 * `create_account` included, manage only Kortix's own accounts, lease and
 * state, never the site, so they run as reads.
 *
 * The CDP URL goes back under `caller_only`: `kortix connectors call …
 * --secrets-to <file>` writes it to a 0600 file and the transcript keeps only
 * the path.
 */
import { CALLER_ONLY_KEY } from '../../args-preview';
import { type AgentTool, b, i, READ, s, schema, ToolInputError, WRITE } from '../tool';
import {
  BrowserAccountError,
  closeForCaller,
  createForCaller,
  openForCaller,
  reportSignedOut,
  statusForCaller,
  type BrowserCaller,
} from './accounts';
import { type OwnBrowserNetwork, SessionBrowserError, closeOwnSessionBrowser, openOwnSessionBrowser, parkOwnSessionBrowser } from './session';

export interface BrowserToolState {
  projectId: string;
  connectionId: string;
  caller: BrowserCaller;
}

/** A refusal the agent can act on, as the tool error text. */
async function run<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof BrowserAccountError || error instanceof SessionBrowserError) {
      const held = typeof error.details.held_until === 'string' ? ` (held until ${error.details.held_until})` : '';
      const retry = typeof error.details.retry_after_seconds === 'number' ? ` (retry after ${error.details.retry_after_seconds} s)` : '';
      throw new ToolInputError(`${error.code}: ${error.message}${held}${retry}`);
    }
    throw error;
  }
}

type Ctx = Parameters<AgentTool['run']>[1];

/** The calling session, for a call that names no account: the session's own browser. */
function ownBrowserCaller(ctx: Ctx): { projectId: string; sessionId: string; userId: string | null } | null {
  const state = ctx.state as unknown as { projectId: string; connectionId: string };
  if (state.connectionId) return null;
  const caller = (ctx as Ctx & { caller?: BrowserCaller }).caller;
  if (caller?.actingAs) {
    throw new ToolInputError('browser_account_acting_as: a browser cannot be opened while acting as a customer.');
  }
  if (!caller?.sessionId) {
    throw new ToolInputError('browser_account_required: with no agent session, name the account with --account "<label>" (kortix connectors accounts kortix-browser).');
  }
  return { projectId: state.projectId, sessionId: caller.sessionId, userId: caller.userId };
}

/** `network` of `open` with no account; absent keeps the workspace's default. */
function ownNetwork(value: unknown): OwnBrowserNetwork | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (value === 'direct' || value === 'residential') return value;
  throw new ToolInputError('browser_network_invalid: network is "direct" or "residential".');
}

function target(ctx: Ctx, writes = true): BrowserToolState {
  const state = ctx.state as unknown as { projectId: string; connectionId: string };
  if (!state.connectionId) {
    throw new ToolInputError('browser_account_required: name the account with --account "<label>" (kortix connectors accounts kortix-browser), or add one with create_account.');
  }
  const caller = (ctx as Ctx & { caller?: BrowserCaller }).caller;
  if (!caller || (!caller.sessionId && !caller.userId)) {
    throw new ToolInputError('browser_account_no_caller: call the Browser connector through the Kortix connector gateway (kortix connectors call).');
  }
  if (writes && caller.actingAs) {
    throw new ToolInputError('browser_account_acting_as: Browser accounts cannot be changed while acting as a customer. Only status is available.');
  }
  return { projectId: state.projectId, connectionId: state.connectionId, caller };
}

export const BROWSER_TOOLS: readonly AgentTool[] = [
  {
    name: 'create_account',
    title: 'Add a Browser account',
    description:
      'Add a Browser account for a site that needs the person’s sign-in, private to them; never send them to Settings for it. Reuse an account that fits first (kortix connectors accounts kortix-browser). The answer carries person_url: post it in the chat; the person signs in there and presses Done. Call status with --account until state is "connected", then open --account. A site that needs no sign-in needs no account: call open with no --account.',
    inputSchema: schema({
      site_url: s('The site’s sign-in page, e.g. https://www.example.com/login.'),
      label: s('The account’s name, e.g. "Example (alice)". Default: the site’s host.'),
      country: s('ISO country of the browser and its managed proxy exit (default US).'),
      display: s('"headless" (default) or "headful" (only when a person must watch it live).'),
      os: s('"auto" (default), "linux", "windows" or "mac".'),
      proxy: s('"managed" (default: a stable residential address in country) or "none" (the browser’s own datacenter address).'),
      idle_minutes: i('Pause the browser after this many idle minutes (0: never).'),
      max_minutes: i('The longest one open keeps its browser, in minutes.'),
    }),
    annotations: READ,
    async run(args, ctx) {
      const { projectId } = ctx.state as unknown as { projectId: string };
      const caller = (ctx as Ctx & { caller?: BrowserCaller }).caller;
      if (!caller) throw new ToolInputError('browser_account_no_caller: call the Browser connector through the Kortix connector gateway (kortix connectors call).');
      return run(() => createForCaller({ projectId, caller, args }));
    },
  },
  {
    name: 'open',
    title: 'Open a Platinum browser',
    description:
      'Open a Platinum browser the person can watch live and take over. No --account: a fresh browser with no saved login, for any site that needs no sign-in; it leaves through the datacenter network (fastest). network "residential" only for a site that blocks datacenter IPs (a block page, 403 or "unusual traffic" on the direct network): it reopens the fresh browser on a residential address. --account "<label>": that account’s saved sign-in, on its own residential address. Run it with --secrets-to <file> (the CDP URL is written there, never print it), then drive it with agent-browser open <url>: agent-browser in this session drives this browser. Calling open again returns the same browser. Close it when done.\n\nCaptchas: this browser does not solve them yet (no setting turns it on). A reCAPTCHA image challenge or a Cloudflare \'verify you are human\' page needs a person: ask them to take control in the Cloud browser panel, then continue. Headful does not change this.',
    inputSchema: schema({
      minutes: i('With an account: how long to hold it, 5 to 240 minutes. Default 30. Calling open again extends it.'),
      network: s('No account: "direct" (default, the datacenter network) or "residential" (only for a site that blocks datacenter IPs).'),
    }),
    annotations: WRITE,
    async run(args, ctx) {
      const own = ownBrowserCaller(ctx);
      if (own) {
        const network = ownNetwork(args.network);
        const opened = await run(() => openOwnSessionBrowser({ ...own, network }));
        return {
          browser: 'fresh',
          headful: opened.headful,
          signed_in: 'no: a fresh browser with no saved login',
          next: 'agent-browser open <url>: agent-browser in this session drives this browser',
          [CALLER_ONLY_KEY]: { cdp_url: opened.cdp_url },
        };
      }
      const t = target(ctx);
      const opened = await run(() => openForCaller({ ...t, minutes: args.minutes }));
      // agent-browser in the session holds the session's own browser: park it, so its next command launches into the account.
      if (t.caller.sessionId) await parkOwnSessionBrowser(t.caller.sessionId);
      const { cdp_url, cdp_url_expires_at, ...rest } = opened;
      return {
        ...rest,
        signed_in: rest.state === 'connected' ? 'expected: confirm on the account’s own page, never by loading the login page' : 'no: the account is signed out; call close, then send the person status.person_url to connect it again',
        next: 'agent-browser open <url>: agent-browser in this session drives this browser',
        [CALLER_ONLY_KEY]: { cdp_url, cdp_url_expires_at },
      };
    },
  },
  {
    name: 'close',
    title: 'Close the browser',
    description:
      'Close the browser when the task is done. No --account: the fresh browser is deleted. --account "<label>": what changed (cookies, site storage) is saved into the account first; save: false skips the save (after the site signed you out).',
    inputSchema: schema({ save: b('With an account, false: close without saving. Default true.') }),
    annotations: READ,
    async run(args, ctx) {
      const own = ownBrowserCaller(ctx);
      if (own) return run(() => closeOwnSessionBrowser(own));
      const t = target(ctx);
      return run(() => closeForCaller({ ...t, save: args.save !== false }));
    },
  },
  {
    name: 'status',
    title: 'Account status',
    description:
      'The account’s site and country, whether it is signed in (state: connected, signed_out, connecting: poll it after create_account until the person has signed in), whether its browser is open and by whom, and person_url: the Kortix page where a person connects it again.',
    inputSchema: schema({}),
    annotations: READ,
    async run(_args, ctx) {
      return run(() => statusForCaller(target(ctx, false)));
    },
  },
  {
    name: 'report_signed_out',
    title: 'Report that the site signed the account out',
    description:
      'Call when the site shows its sign-in page instead of the account. The account is marked signed out and you get person_url: close the browser with save: false, then tell the person to connect the account again there. Never type a password for the account.',
    inputSchema: schema({ note: s('What you saw, e.g. "redirected to /login". At most 300 characters.') }),
    annotations: READ,
    async run(args, ctx) {
      const t = target(ctx);
      return run(() => reportSignedOut({ ...t, note: args.note }));
    },
  },
];
