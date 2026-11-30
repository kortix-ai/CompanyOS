/**
 * An inbound channel message as a workspace event (flag `event_log`, events/log.ts):
 * `<platform>.message.received`, recorded before the message is routed to a
 * session. The subject is the conversation, so a `keyed` trigger can follow a
 * thread with `session_key: "{{ event.subject }}"`. The message's own delivery
 * key is the event's source key: a transport retry returns the stored event.
 */
import type { ChannelEnvelope } from '@kortix/shared';
import type { EventInput } from '../../events/envelope';
import { recordEvent } from '../../events/log';
import { logger } from '../../lib/logger';

export interface ChannelEventTarget {
  platform: string;
  /** The platform's workspace: a Slack team, a Teams tenant, a bot, an inbox. */
  workspaceId: string;
  threadId: string;
  projectId: string;
  messageId?: string;
}

export function channelMessageEvent(
  target: ChannelEventTarget,
  envelope: Pick<ChannelEnvelope, 'sender' | 'where' | 'text'>,
  key: string,
  extra: Record<string, unknown> = {},
): EventInput {
  return {
    type: `${target.platform}.message.received`,
    source: `${target.platform}:${target.workspaceId}`,
    subject: `${target.platform}:${target.workspaceId}:${target.threadId}`,
    data: {
      text: envelope.text,
      sender: envelope.sender,
      where: envelope.where,
      platform: target.platform,
      workspace_id: target.workspaceId,
      thread_id: target.threadId,
      message_id: target.messageId ?? null,
      ...extra,
    },
    actor: { type: 'external', id: envelope.sender },
    dedupKey: `channel:${key}`,
  };
}

/** Record the message; the event id, or null when the log is off or the write failed (the message still routes). */
export async function recordChannelMessage(
  target: ChannelEventTarget,
  envelope: Pick<ChannelEnvelope, 'sender' | 'where' | 'text'>,
  key: string,
  extra?: Record<string, unknown>,
): Promise<string | null> {
  const recorded = await recordEvent(target.projectId, channelMessageEvent(target, envelope, key, extra), (error) =>
    logger.warn('[channel] message event not recorded', {
      platform: target.platform,
      projectId: target.projectId,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  return recorded?.id ?? null;
}
