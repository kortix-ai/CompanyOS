import type { AttachedFile } from '@kortix/ui/composer';
import { useComposerPrefillStore } from '@kortix/ui/internal/stores/composer-prefill-store';
import { firstChatHref, useFirstChatStore } from '@kortix/ui/internal/stores/first-chat-store';

import { onboardingTools } from './tools';
import { draftFileName, parseDraft } from './draft-document';
import { companyAnswer, useSignupChatStore } from './signup-chat-store';

/** The keys of `signupChat.kickoff`. */
type KickoffTranslator = (key: string, values?: Record<string, string>) => string;

/**
 * The first message after the card: finish the job the chat started, then
 * connect the tools (ask which, when the person went straight to the card) and invite the team. Part one goes with it as a file, so
 * the agent continues that document. Null when this browser holds no chat with
 * a job for the workspace: the usual "Onboard me" starts it then.
 */
export function signupChatKickoff(projectId: string, t: KickoffTranslator): { text: string; files: AttachedFile[] } | null {
  const chat = useSignupChatStore.getState();
  const { job, tools } = chat.answers;
  if (chat.projectId !== projectId || !job) return null;
  const company = companyAnswer(chat);
  const draft = chat.draft?.state === 'done' ? chat.draft.text : null;
  const doc = draft ? parseDraft(draft) : null;
  const names = tools?.picked.length ? onboardingTools(tools.picked).map(({ name }) => name).join(', ') : '';
  const text = [
    t('job', { job: job.text }),
    company?.site ? t('company', { company: company.site }) : '',
    doc && doc.parts.length > 1 ? t('finish', { parts: doc.parts.slice(1).join('; ') }) : '',
    names ? t('tools', { tools: names }) : chat.toCard && !tools ? t('askTools') : '',
    company?.audience === 'personal' ? '' : t('invite'),
  ]
    .filter(Boolean)
    .join('\n');
  if (!draft || !doc) return { text, files: [] };
  const file = new File([draft], draftFileName(doc.title), { type: 'text/markdown' });
  return { text, files: [{ kind: 'local', file, localUrl: URL.createObjectURL(file), isImage: false }] };
}

/**
 * Opens a workspace on its first chat with `text` in the message box. On the
 * workspace already open (`routeId`) the address needs no page load. The
 * caller's screen stays up until that address is in.
 */
export function openFirstChat(
  projectId: string,
  { routeId, replace, text, ...extras }: { routeId: string | undefined; replace: (href: string) => void; text: string; files?: AttachedFile[]; submit?: 'when-ready' },
) {
  useFirstChatStore.getState().start(projectId);
  const firstChat = firstChatHref(projectId);
  if (projectId === routeId) {
    const { pathname, origin } = window.location;
    window.history.replaceState(null, '', pathname + new URL(firstChat, origin).search);
  } else replace(firstChat);
  useComposerPrefillStore.getState().setPrefill(projectId, text, extras);
}
