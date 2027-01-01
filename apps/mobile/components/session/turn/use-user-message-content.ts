import { useMemo } from 'react';
import type { SessionLogTurn } from '@kortix/sdk';
import { channelPromptTail, parseApprovalNotice, parseChannelMessage, parsePeerMessagePrompt, parseReminderPrompt, parseTriggerEvent } from '@kortix/shared';
import { agentNoticeOf } from '@/lib/session/agent-notice';
import { detectCommandFromText } from '@/lib/session/detect-command';
import type { Command } from '@/lib/session/runtime-data';
import { commandMessageText, messageAttachments, parseUserMessageBlocks, parseUserMessageText } from '@/lib/session/user-message';

/** What a prompt says and who sent it (web `useTurnUserContent`). `UserMessage` picks the row it draws. */
export function useUserMessageContent(message: SessionLogTurn['user'], commands?: Command[]) {
  const parsed = useMemo(() => parseUserMessageBlocks(message.blocks), [message.blocks]);

  const { rawText, content, attachments } = parsed;

  const commandInfo = useMemo(() => detectCommandFromText(rawText, commands), [rawText, commands]);
  // Command args arrive raw; `commandMessageText` strips their quote blocks,
  // which the bubble already draws once from `content.quotes`.
  const commandText = commandInfo ? commandMessageText(commandInfo.name, commandInfo.args) : null;
  const bodyText = commandText ? commandText.body : content.text;

  /** The text the editor starts from and Copy writes. */
  const promptText = commandText ? commandText.prompt : content.text;

  // Both parsers are linear in the prompt: a channel or a webhook chooses this
  // text, and a regex version of each froze the JS thread on a crafted prompt.
  const channelMessageInfo = useMemo(() => parseChannelMessage(rawText), [rawText]);
  // Its files: the `<file>` tags Kortix wrote after the sender's text, and nothing else. A tag the sender
  // typed is text; the image block pi records for a tag repeats it, and names no path when the sender typed one.
  const channelAttachments = useMemo(
    () =>
      channelMessageInfo
        ? messageAttachments([], parseUserMessageText(channelPromptTail(rawText, channelMessageInfo.platform)))
        : [],
    [channelMessageInfo, rawText],
  );
  const triggerEventInfo = useMemo(() => parseTriggerEvent(rawText), [rawText]);
  // A reminder fire: platform-written `[REMINDER …]` header + the reminder text.
  const reminderInfo = useMemo(() => parseReminderPrompt(rawText), [rawText]);
  // How a person decided a held connector call, or what the approved call did.
  const approvalInfo = useMemo(() => parseApprovalNotice(rawText), [rawText]);
  // A background sub-agent's or a workflow run's end, delivered as a prompt: nobody typed it.
  // The API delivers it as harness context (`synthetic`), which `rawText` leaves out, so it is
  // read from every text block, as `peerInfo` below and web `useTurnUserContent` do.
  const agentNotice = useMemo(() => {
    for (const block of message.blocks) {
      if (block.type !== 'text') continue;
      const notice = agentNoticeOf(block.text);
      if (notice) return notice;
    }
    return agentNoticeOf(rawText);
  }, [message.blocks, rawText]);
  // A message from another Kortix session (`send_message`): `[message from reviewer · session 3f2a1b9c · #m_1]`.
  // The API delivers it as harness context (`synthetic`), which `rawText` leaves out, so it is read from
  // every text block (web `useTurnUserContent`).
  const peerInfo = useMemo(() => {
    if (agentNotice) return undefined;
    for (const block of message.blocks) {
      if (block.type !== 'text') continue;
      const info = parsePeerMessagePrompt(block.text);
      if (info) return info;
    }
    return undefined;
  }, [agentNotice, message.blocks]);

  return {
    content, attachments, commandInfo, bodyText, promptText, agentNotice, peerInfo, approvalInfo,
    channelMessageInfo, channelAttachments, reminderInfo, triggerEventInfo,
  };
}
