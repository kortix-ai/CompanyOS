import { inviteWorkspaceMember } from '@kortix/sdk';

/**
 * What the browser keeps of one workspace's unfinished setup: the step on
 * screen, so a reload or a checkout the person left comes back to it, and the
 * teammates to invite once the trial runs. A workspace nobody has paid for yet
 * emails nobody, so their invites wait here (`sendHeldInvites`). The sign-out
 * sweep removes the key (`kortix:` in apps/web `APP_STORAGE_PREFIXES`).
 */
const draftKey = (projectId: string) => `kortix:onboarding-draft:${projectId}`;

type OnboardingDraft = { step?: string; invites?: string[] };

function readDraft(projectId: string): OnboardingDraft {
  try {
    const stored = JSON.parse(window.localStorage.getItem(draftKey(projectId)) ?? '{}') as Record<string, unknown>;
    return {
      step: typeof stored.step === 'string' ? stored.step : undefined,
      invites: Array.isArray(stored.invites)
        ? stored.invites.filter((email): email is string => typeof email === 'string')
        : undefined,
    };
  } catch {
    return {};
  }
}

/** False when the browser keeps nothing (privacy mode). */
function writeDraft(projectId: string, change: OnboardingDraft): boolean {
  try {
    window.localStorage.setItem(draftKey(projectId), JSON.stringify({ ...readDraft(projectId), ...change }));
    return true;
  } catch {
    return false;
  }
}

export const readDraftStep = (projectId: string): string | undefined => readDraft(projectId).step;
export const rememberDraftStep = (projectId: string, step: string): void => void writeDraft(projectId, { step });

export const readHeldInvites = (projectId: string): string[] => readDraft(projectId).invites ?? [];
/** Keep these teammates for later. False when the browser cannot: invite them now instead. */
export const holdInvites = (projectId: string, invites: string[]): boolean => writeDraft(projectId, { invites });

/** Ends the draft's life: the setup is over. */
export function forgetOnboardingDraft(projectId: string): void {
  try {
    window.localStorage.removeItem(draftKey(projectId));
  } catch {
    // Storage unavailable: there is nothing to forget.
  }
}

/**
 * Invite the teammates kept during the setup, once. Returns the emails the
 * server refused, for the caller to name; opening the workspace never waits
 * on this.
 */
export async function sendHeldInvites(projectId: string): Promise<string[]> {
  const emails = readHeldInvites(projectId);
  if (emails.length === 0) return [];
  // Emptied first: a second return to this page must not invite anybody twice.
  holdInvites(projectId, []);
  const results = await Promise.allSettled(
    emails.map((email) => inviteWorkspaceMember(projectId, { email, role: 'member' })),
  );
  return emails.filter((_, index) => results[index]?.status === 'rejected');
}
