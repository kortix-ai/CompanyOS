/**
 * create-session — `POST /projects/:id/sessions` with a client-minted
 * `session_id` (COR-185, web parity with
 * `packages/ui/src/internal/hooks/projects/use-new-project-session.ts`).
 *
 * The client owns the id, so a create that got no answer is resolved by
 * reading that id back: a row means the create committed and holds the first
 * prompt. A timeout, a server deadline or a taken id is read back at once.
 * After any other lost answer (a dropped connection) the send fails, and the
 * same create sent again reuses the id: it opens the session the lost answer
 * created instead of creating a second one (KRTX-6003). A refusal (a 402, a
 * validation error) rethrows at once, without a read.
 *
 * Injectable, so it is unit-tested with plain fakes.
 */
import { ApiError } from '@kortix/sdk';
import { confirmCommitted, errorCode, isAmbiguousCreateFailure } from '@kortix/shared';
import type { CreateProjectSessionInput } from '@/lib/projects/projects-client';

export interface CreateSessionDeps {
  create: (input: CreateProjectSessionInput & { session_id: string }) => Promise<unknown>;
  /** Reads the session row; resolves falsy (or throws) when it does not exist. */
  read: (id: string) => Promise<unknown>;
  /** Test hook for `confirmCommitted`'s wait between reads. */
  sleep?: (ms: number) => Promise<void>;
}

/** How long the same create sent again is a retry. After it, the same words are a new session. */
const UNANSWERED_CREATE_MS = 10 * 60_000;

/** The id of each create the server has not answered, by project and request body. */
const unansweredCreates = new Map<string, { id: string; at: number }>();

/** No response, or a gateway/server failure: the create may still have committed. */
function gotNoAnswer(error: unknown): boolean {
  return !(error instanceof ApiError) || error.status === undefined || error.status >= 500;
}

async function sessionExists(deps: CreateSessionDeps, id: string): Promise<boolean> {
  try {
    return Boolean(await deps.read(id));
  } catch (error) {
    if (gotNoAnswer(error)) throw error;
    return false;
  }
}

/**
 * Resolves the created session id, or rethrows the create's error. The id is
 * `input.session_id`, or the earlier one when this create repeats one that got
 * no answer.
 */
export async function createSessionCommitted(
  projectId: string,
  deps: CreateSessionDeps,
  input: CreateProjectSessionInput & { session_id: string },
): Promise<string> {
  const { session_id: mintedId, ...body } = input;
  const key = JSON.stringify([projectId, body]);
  const earlier = unansweredCreates.get(key);
  const isRetry = earlier !== undefined && Date.now() - earlier.at < UNANSWERED_CREATE_MS;
  const id = isRetry ? earlier.id : mintedId;
  unansweredCreates.set(key, { id, at: Date.now() });
  if (isRetry && (await sessionExists(deps, id))) {
    unansweredCreates.delete(key);
    return id;
  }
  try {
    await deps.create({ ...body, session_id: id });
  } catch (error) {
    // The id is this create's own, so a taken id means an earlier request of it
    // committed: the phone's HTTP client replayed the POST after a cut
    // connection, or the first send landed after the read above.
    const isTaken = errorCode(error) === 'session_already_exists';
    const committed = isTaken
      ? await sessionExists(deps, id)
      : isAmbiguousCreateFailure(errorCode(error)) &&
        (await confirmCommitted(
          async () => Boolean(await deps.read(id)),
          deps.sleep ? { sleep: deps.sleep } : {},
        ));
    if (!committed) {
      if (!gotNoAnswer(error)) unansweredCreates.delete(key);
      // The person deleted that session. It keeps its id, so the prompt needs a new one.
      if (isTaken && isRetry) return createSessionCommitted(projectId, deps, input);
      throw error;
    }
  }
  unansweredCreates.delete(key);
  return id;
}
