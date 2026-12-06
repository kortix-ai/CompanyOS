import type { Message, Part } from '../core/runtime/runtime-types';
import { ascendingId, useSyncStore } from '../browser/stores/sync-store';

/**
 * Add an optimistic user message and its text part to the sync store: the one
 * stub behind `beginOptimisticSend` (`use-session-send.ts`) and
 * `beginOptimisticPlainTextSend` (`use-session.ts`). A leaf, because
 * `use-session-send.ts` imports FROM `use-session.ts`. Empty/whitespace-only
 * text adds no part; `partId` omitted mints one only for a part that is added.
 */
export function addOptimisticUserMessage(
  sessionId: string,
  messageId: string,
  text: string,
  partId?: string,
): void {
  const parts: Part[] = text.trim()
    ? [
        {
          id: partId ?? ascendingId('prt'),
          sessionID: sessionId,
          messageID: messageId,
          type: 'text' as const,
          text,
        },
      ]
    : [];
  // Minimal optimistic stub — omits `agent`/`model` (required on the real
  // `UserMessage`) since the server fills those in; same stub-message
  // convention used by the sync store's own SSE handlers.
  const info = {
    id: messageId,
    sessionID: sessionId,
    role: 'user',
    // No `time.created`: display order is by the BOX's `time.created`
    // (`compareMessagesForDisplay`), and a stub stamped from the browser's
    // clock sorted ABOVE real messages whenever the box ran behind it. An
    // untimed stub is "the newest thing the user did", on every clock.
    time: {},
  } as unknown as Message;
  useSyncStore.getState().optimisticAdd(sessionId, info, parts);
}
