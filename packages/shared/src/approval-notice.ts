import { parseBotSender } from './bot-chat-markers';

/**
 * What a decided connector approval tells its session, as a prompt. The API
 * writes it (`approvalResumeText`, `heldRunResumeText`) for the agent, with the
 * call's arguments and the app's raw answer; a client reads it back
 * (`parseApprovalNotice`) to draw one status row, not a turn the person typed.
 * `apps/api/src/connectors/approval-notice-text.test.ts` holds the two together.
 */

/**
 * `approved`: a person said yes and the call has not run. `succeeded`, `failed`:
 * it ran. `unknown`: it may have run. `not_run`: approved, then refused before
 * it ran.
 */
export type ApprovalNoticeState = 'approved' | 'denied' | 'succeeded' | 'failed' | 'unknown' | 'not_run';

/** Why a call failed or did not run, when the text says so in a way a client can word itself. */
export type ApprovalNoticeReason =
  | 'permission'
  | 'sign_in'
  | 'rate_limited'
  | 'no_answer'
  | 'app_error'
  | 'content_changed'
  | 'expired';

export interface ApprovalNotice {
  state: ApprovalNoticeState;
  /** The connector tool path, e.g. `gmail.create_filter`. */
  action: string;
  reason: ApprovalNoticeReason | null;
  /** The app's own error when it is a sentence a person can read; never a response body. */
  message: string | null;
  /** What the approver wrote with the decision. */
  note: string | null;
}

/** `approved — continue` is the wording before 2026-10; saved transcripts keep it. */
const HEAD =
  /^Your (?:pending approval to run ([^\s.]+\.\S+) was approved(?:\. It has not run yet| — continue)|request to run ([^\s.]+\.\S+) was denied(?:\.| — continue)|approved call ([^\s.]+\.\S+) (ran once\.|ran, but failed: |may have run: |did not run: ))/;
const RUN_STATE: Record<string, ApprovalNoticeState> = {
  'ran once.': 'succeeded',
  'ran, but failed: ': 'failed',
  'may have run: ': 'unknown',
  'did not run: ': 'not_run',
};
/** What the API writes after the error, for the agent. */
const AFTER_ERROR = ['. Check its effect before you repeat it.', '. Repeat the call to ask for approval again.'];
const NOTE = 'Message from the approver:\n';

/**
 * The first match names the failure. A wrapped answer can carry an outer 502
 * around the app's own 403, so an `upstream_5xx` counts only without a body.
 */
const FAILURES: ReadonlyArray<[RegExp, ApprovalNoticeReason]> = [
  [/\bupstream_403\b|\bforbidden\b|\binsufficient[^.]{0,40}(?:scope|permission)|\b(?:permission|access)[_ ]denied\b/i, 'permission'],
  [/\bupstream_401\b|\bunauthori[sz]ed\b|\bunauthenticated\b|\binvalid_grant\b|\bcredential_rejected\b/i, 'sign_in'],
  [/\bupstream_429\b|\btoo many requests\b|\brate[_ ]limit/i, 'rate_limited'],
  [/\bupstream_timeout\b|\btimed out\b|^upstream_5\d\d$|\bservice unavailable\b/i, 'no_answer'],
];

/** A sentence, not a code, a URL or a piece of a response body. */
function readable(error: string): string | null {
  return error.length <= 200 && /\s/.test(error) && !/[{}[\]<>\\]|:\/\/|\bupstream_|^unknown error$/.test(error) ? error : null;
}

/** The approval outcome a prompt carries, or undefined for any other text. Linear time. */
export function parseApprovalNotice(rawText: string | null | undefined): ApprovalNotice | undefined {
  // An agent chat stamps the approver's sender line in front.
  const text = parseBotSender(rawText?.trimStart() ?? '').body;
  const head = HEAD.exec(text);
  if (!head) return undefined;
  const [whole, approved, denied, ran, outcome] = head;
  const action = (approved ?? denied ?? ran)!;
  if (!outcome) {
    // Only a decision carries a note: in a run's result the same words would be the app's.
    const at = text.indexOf(NOTE);
    const note = at < 0 ? '' : text.slice(at + NOTE.length).trim();
    return { state: approved ? 'approved' : 'denied', action, reason: null, message: null, note: note || null };
  }
  const state = RUN_STATE[outcome]!;
  const notice: ApprovalNotice = { state, action, reason: null, message: null, note: null };
  if (state !== 'failed' && state !== 'not_run') return notice;
  const rest = text.slice(whole.length);
  const end = AFTER_ERROR.map((tail) => rest.indexOf(tail)).find((at) => at >= 0);
  const error = rest.slice(0, end).trim();
  if (state === 'not_run') {
    if (error.startsWith('the content changed after approval')) return { ...notice, reason: 'content_changed' };
    if (error === 'run_window_passed') return { ...notice, reason: 'expired' };
    return { ...notice, message: readable(error) };
  }
  const known = FAILURES.find(([pattern]) => pattern.test(error))?.[1];
  if (known) return { ...notice, reason: known };
  const message = readable(error);
  return message ? { ...notice, message } : { ...notice, reason: 'app_error' };
}
