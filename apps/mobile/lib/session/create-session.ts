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
const CREATE_RETRY_WINDOW_MS = 10 * 60_000;

/** Each project's last create that got no answer: the server may hold its session and first prompt. */
const unansweredCreates = new Map<string, { create: string; id: string; at: number }>();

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
  const create = JSON.stringify(body);
  const unanswered = unansweredCreates.get(projectId);
  const isRetry = unanswered?.create === create && Date.now() - unanswered.at < CREATE_RETRY_WINDOW_MS;
  const id = isRetry ? unanswered.id : mintedId;
  const isCommitted = (attempts?: number) =>
    confirmCommitted(async () => Boolean(await deps.read(id)), { attempts, sleep: deps.sleep });

  if (!isRetry || !(await isCommitted(1))) {
    unansweredCreates.set(projectId, { create, id, at: Date.now() });
    try {
      await deps.create({ ...body, session_id: id });
    } catch (error) {
      const code = errorCode(error);
      if (code === 'session_already_exists') {
        // The id is this create's own, so an earlier request of it committed:
        // the phone's HTTP client replayed the POST after a cut connection, or
        // the first send landed after the read above. Only a 404 says the
        // person deleted that session since: the prompt then needs a new id.
        try {
          await deps.read(id);
        } catch (readError) {
          if (!isRetry || !(readError instanceof ApiError && readError.status === 404)) throw readError;
          unansweredCreates.delete(projectId);
          return createSessionCommitted(projectId, deps, input);
        }
      } else if (!isAmbiguousCreateFailure(code) || !(await isCommitted())) {
        // The server answered no, so it holds no session for this create. A
        // refused retry says nothing about the create before it.
        const isRefused = error instanceof ApiError && error.status !== undefined && error.status < 500;
        if (isRefused && !isRetry) unansweredCreates.delete(projectId);
        throw error;
      }
    }
  }
  unansweredCreates.delete(projectId);
  return id;
}
