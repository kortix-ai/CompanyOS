/**
 * The pasted-text tiles and staged files of a thread's composer, kept in
 * memory while another thread shows. The draft store keeps only the text; an
 * in-place thread swap remounts the composer (`composer-${sessionId}`), and
 * without this the tiles and files of the thread left would be lost.
 */

import type { PastedContent } from '@kortix/shared';

import type { AttachedFile } from '@/lib/session/attachments';

export interface ComposerStash {
  pastes: PastedContent[];
  files: AttachedFile[];
}

// replica-local: one composer per draft key on this device, cleared on sign-out.
const stashes = new Map<string, ComposerStash>();
// Bumped by each clear: a composer mounted before a sign-out cannot stash after it.
let generation = 0;

/** The current generation, read when a composer mounts. */
export function composerStashGeneration(): number {
  return generation;
}

/** Keeps `stash` under `key`; an empty one removes it. A stale `mountedIn` writes nothing. */
export function stashComposer(key: string, stash: ComposerStash, mountedIn: number = generation): void {
  if (mountedIn !== generation) return;
  if (stash.pastes.length === 0 && stash.files.length === 0) stashes.delete(key);
  else stashes.set(key, stash);
}

/** The stash under `key`, removed from the map; null when none. */
export function takeComposerStash(key: string): ComposerStash | null {
  const stash = stashes.get(key) ?? null;
  stashes.delete(key);
  return stash;
}

export function clearComposerStashes(): void {
  generation += 1;
  stashes.clear();
}
