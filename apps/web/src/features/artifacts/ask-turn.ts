/**
 * Follow one Ask from the artifact page through the chat's transcript: the message the page sent
 * carries a marker line, and the turn that answers it ends when the session is idle and the last
 * answer after the marker is complete. Framework-free; reads the `useSession` messages.
 */

/** The last line of an Ask's message: finds that message in the transcript. */
export const askMarker = (id: number | string) => `kortix-ask:${id}`;

interface LooseMessage {
  info?: { role?: string; time?: { completed?: number } } | null;
  parts?: readonly unknown[] | null;
}

interface LoosePart {
  type?: string;
  text?: string;
  synthetic?: boolean;
}

/** The words a person reads: text parts, not reasoning, tools or system notices. */
function wordsOf(message: LooseMessage): string {
  return (message.parts ?? [])
    .map((p) => (p ?? {}) as LoosePart)
    .filter((p) => p.type === 'text' && !p.synthetic && typeof p.text === 'string')
    .map((p) => p.text!.trim())
    .filter(Boolean)
    .join('\n\n');
}

export interface TurnOutcome {
  /** The message with the marker is in the transcript. */
  sent: boolean;
  /** The turn that answers it ended. */
  done: boolean;
  /** The last answer's words after the marker (before the next person message), or null. */
  reply: string | null;
}

export function turnOutcome(messages: readonly unknown[], marker: string, busy: boolean): TurnOutcome {
  const list = messages as readonly LooseMessage[];
  let at = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m?.info?.role === 'user' && wordsOf(m).includes(marker)) {
      at = i;
      break;
    }
  }
  if (at < 0) return { sent: false, done: false, reply: null };
  let reply: string | null = null;
  let last: LooseMessage | null = null;
  for (let i = at + 1; i < list.length; i++) {
    const m = list[i];
    const role = m?.info?.role;
    if (role === 'user') break;
    if (role !== 'assistant') continue;
    last = m;
    const words = wordsOf(m);
    if (words) reply = words;
  }
  const done = !busy && !!last && typeof last.info?.time?.completed === 'number';
  return { sent: true, done, reply };
}
