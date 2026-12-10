/**
 * The size a session box is created at, apart from the image it boots.
 *
 * Platinum takes `cpu`, `ram_mb` and `disk_gb` on a create from a template
 * (App machines already do). The template's own size is a floor: Platinum
 * refuses a box below it (`400`). A create at exactly the template's size
 * restores its warm memory snapshot (~0.4 s); any other size cold-boots from
 * its disk (~3 s). So the create carries a size only when it differs.
 *
 * Where a size comes from, first match wins:
 * 1. `session_sandboxes.metadata.size`: set for this one session (a resize).
 * 2. My Kortix: the workspace's `default_environment` size. My Kortix boots the
 *    platform's own image, so without this it ran at that image's size and
 *    never at the workspace's.
 * 3. Nothing: the image's size.
 */

import type { SandboxImageSpec } from '../../snapshots/builder';

export type SessionBoxSize = SandboxImageSpec;

/** The platform default size, for an image that recorded none. */
const PLATFORM_DEFAULT_SIZE: SessionBoxSize = { cpu: 2, memoryGb: 4, diskGb: 20 };

function wholePositive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** A size saved on the session row (`metadata.size`), or null. */
export function sessionSizeOf(metadata: unknown): Partial<SessionBoxSize> | null {
  const raw = (metadata as { size?: unknown } | null | undefined)?.size;
  if (!raw || typeof raw !== 'object') return null;
  const size: Partial<SessionBoxSize> = {};
  for (const key of ['cpu', 'memoryGb', 'diskGb'] as const) {
    const value = wholePositive((raw as Record<string, unknown>)[key]);
    if (value !== undefined) size[key] = value;
  }
  return Object.keys(size).length ? size : null;
}

/**
 * The box size for a create: the image's size raised to what was asked, field
 * by field. Null when that is the image's size: the create sends none.
 */
export function sessionBoxSize(
  image: SandboxImageSpec | null | undefined,
  requested: Partial<SessionBoxSize> | null | undefined,
): SessionBoxSize | null {
  if (!requested) return null;
  const base = image ?? PLATFORM_DEFAULT_SIZE;
  const size: SessionBoxSize = {
    cpu: Math.max(base.cpu, requested.cpu ?? 0),
    memoryGb: Math.max(base.memoryGb, requested.memoryGb ?? 0),
    diskGb: Math.max(base.diskGb, requested.diskGb ?? 0),
  };
  return size.cpu === base.cpu && size.memoryGb === base.memoryGb && size.diskGb === base.diskGb ? null : size;
}
