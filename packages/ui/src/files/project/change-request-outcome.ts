import type { ChangeRequest } from '@kortix/sdk';

/**
 * What happened to a change request, from the fields the API serves
 * (`merge_mode`, `auto_merge`, `revert`). The CLI's `crOutcomeLine` reads the
 * same fields, so the cards and `kortix cr show` say the same thing.
 *
 * - `reverted`: merged, then undone by `commitSha` on its base branch.
 * - `merged`: `auto` when auto-merge merged it without a person.
 * - `checking`: open, and an auto-merge run checks it now.
 * - `held`: open, and auto-merge left it for a person; `reason` says why.
 */
export type ChangeRequestOutcome =
  | { kind: 'reverted'; commitSha: string }
  | { kind: 'merged'; auto: boolean }
  | { kind: 'checking' }
  | { kind: 'held'; reason: string | null }
  | { kind: 'open' }
  | { kind: 'closed' };

export function changeRequestOutcome(cr: ChangeRequest): ChangeRequestOutcome {
  if (cr.status === 'merged') {
    if (cr.revert) return { kind: 'reverted', commitSha: cr.revert.commit_sha };
    return { kind: 'merged', auto: cr.merge_mode === 'auto' || cr.auto_merge?.status === 'merged' };
  }
  if (cr.status === 'closed') return { kind: 'closed' };
  if (cr.auto_merge?.status === 'checking') return { kind: 'checking' };
  if (cr.auto_merge?.status === 'held') return { kind: 'held', reason: cr.auto_merge.reason };
  return { kind: 'open' };
}

/**
 * Whether to offer Revert: a merged request not yet reverted, to a viewer who
 * may merge (`ChangeRequestControls.canMerge`). The revert route asserts the
 * merge's permission, so the gate is the same.
 */
export function canRevertChangeRequest(cr: ChangeRequest, canMerge: boolean): boolean {
  return canMerge && cr.status === 'merged' && !cr.revert;
}

/** The short form of a commit SHA that the cards print. */
export const shortCommitSha = (sha: string) => sha.slice(0, 7);
