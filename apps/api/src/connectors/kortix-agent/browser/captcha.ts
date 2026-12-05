/**
 * CAPTCHA solving in every Kortix browser: Platinum's `captcha: {solve: "auto"}`
 * (granted per Platinum org; ./platinum.ts createBrowser drops it when Platinum
 * refuses it, and remembers the refusal for 10 minutes).
 *
 *   create   every browser asks for `auto`, capped at what the session has left of
 *            {@link SESSION_CAPTCHA_SOLVES} (Platinum's own per-browser cap stays the backstop)
 *   close    the browser's solves are added to its session's count ({@link recordCaptchaSolves})
 *   ask      `agent-browser plugin run kortix captcha.solve`: one pass now, on the session's
 *            browser (./session.ts solveSessionCaptcha)
 *
 * The session's count lives in its metadata (`browser_captcha_solves`), so a
 * new browser in the same session (an idle one was deleted, an account was
 * opened) starts from what is left. An account with no credits gets no browser
 * at all (the billing gate at create), so it never solves.
 */
import { projectSessions } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../../../shared/db';
import * as platinum from './platinum';

/** Solves one session may use across all its browsers. */
export const SESSION_CAPTCHA_SOLVES = 25;
const SOLVES_KEY = 'browser_captcha_solves';

/**
 * `auto`: the browser solves what it meets. `off`: this session used its {@link SESSION_CAPTCHA_SOLVES}.
 * `unavailable`: Platinum does not solve for this deployment (not granted, or older). Off and
 * unavailable: a CAPTCHA that stays up goes to the person (request_human).
 */
export type CaptchaMode = 'auto' | 'off' | 'unavailable';

export interface CaptchaView {
  mode: CaptchaMode;
  /** Solves this session used, its browsers before this one included. */
  solved: number;
  limit: number;
  /** The latest challenge this browser met: its type and `solved`, `passed`, `pending` or `failed` (with its code). */
  last: platinum.CaptchaReport['last'];
}

/** The solves the session used in browsers that closed. */
export async function sessionCaptchaSolves(sessionId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number | null>`(${projectSessions.metadata}->>${SOLVES_KEY})::int` })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  return Math.max(0, Number(row?.n ?? 0) || 0);
}

/** The create field: `auto`, capped at what the session has left; nothing once it used them all. */
export async function captchaCreateField(sessionId: string | null): Promise<Record<string, unknown>> {
  const left = SESSION_CAPTCHA_SOLVES - (sessionId ? await sessionCaptchaSolves(sessionId) : 0);
  return left > 0 ? { captcha: { solve: 'auto', max_solves: left } } : {};
}

/** Whether Platinum created this browser with CAPTCHA solving on. */
export function captchaOn(browser: Pick<platinum.PlatinumBrowser, 'captcha'> | null | undefined): boolean {
  return browser?.captcha?.solve === 'auto';
}

/**
 * What a closing browser solved, read before it is deleted (a deleted browser has no report).
 * Null for a browser without CAPTCHA solving: nothing to add.
 */
export async function captchaSolvesBeforeClose(browser: Pick<platinum.PlatinumBrowser, 'id' | 'captcha'> | null): Promise<number | null> {
  if (!browser || !captchaOn(browser)) return null;
  return (await platinum.captchaReport(browser.id))?.solved ?? null;
}

/** Add a closed browser's solves to its session's count. */
export async function recordCaptchaSolves(sessionId: string | null, solved: number | null): Promise<void> {
  if (!sessionId || !solved || solved <= 0) return;
  await db
    .update(projectSessions)
    .set({
      metadata: sql`coalesce(${projectSessions.metadata}, '{}'::jsonb) || jsonb_build_object(${SOLVES_KEY}::text,
        coalesce((${projectSessions.metadata}->>${SOLVES_KEY})::int, 0) + ${Math.round(solved)}::int)`,
    })
    .where(eq(projectSessions.sessionId, sessionId));
}

/** The session's CAPTCHA state for its open browser: the mode it was created with, the solves so far, the latest challenge. */
export async function sessionCaptchaView(sessionId: string, browser: Pick<platinum.PlatinumBrowser, 'id' | 'captcha'>): Promise<CaptchaView> {
  const on = captchaOn(browser);
  const [before, report] = await Promise.all([sessionCaptchaSolves(sessionId), on ? platinum.captchaReport(browser.id) : null]);
  const solved = before + (report?.solved ?? 0);
  const mode: CaptchaMode = on ? 'auto' : solved >= SESSION_CAPTCHA_SOLVES ? 'off' : 'unavailable';
  return { mode, solved, limit: SESSION_CAPTCHA_SOLVES, last: report?.last ?? null };
}

/**
 * The CAPTCHA fields of the connector's `open` and `status` answers: what the agent reads, as text
 * (it cannot see the page's images). Nothing while the session has no running browser.
 */
export function captchaForAgent(view: CaptchaView | null): Record<string, unknown> {
  if (!view) return {};
  const note =
    view.mode === 'auto'
      ? `The browser solves captchas itself, billed per solve (${view.solved} of ${view.limit} used this session). When one shows, wait up to 30 s and look again; if it stays up, call request_human.`
      : view.mode === 'off'
        ? `This session used its ${view.limit} captcha solves: a captcha that stays up goes to the person (request_human).`
        : 'Captchas are not solved in this browser: one that stays up goes to the person (request_human).';
  return {
    captcha: view.mode,
    captcha_note: note,
    ...(view.last ? { captcha_last: { type: view.last.type, status: view.last.status, ...(view.last.code ? { code: view.last.code } : {}) } } : {}),
  };
}
