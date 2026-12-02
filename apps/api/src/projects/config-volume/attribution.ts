/**
 * Who a config save is for and why, cleaned into values Platinum stores.
 *
 * Platinum (PR #3899, `docs/volumes.md` "Record who a change is for, and
 * why") answers 400 and writes nothing for: `kind` over 32 code points, `id`
 * over 128, `label` over 200, `message` over 2,000; a blank value; a control
 * character (a message keeps `\n` and `\t`); a lone surrogate; and, in
 * `kind`, `id` and `label`, a bidi control (U+202A to U+202E, U+2066 to
 * U+2069) or a line or paragraph separator (U+2028, U+2029).
 *
 * A person's display name or an agent's name must never make a config save
 * fail, so this removes what Platinum refuses instead of refusing the save:
 * it drops the refused characters, trims, caps the length by code points, and
 * falls back when no visible character is left (label → id → kind). An empty
 * message is not sent.
 */
import type { ConfigAuthor } from '@kortix/api-contract';
import type { VolumeAttribution } from '../../drives/volumes';

/** Unicode code points each field may hold (Platinum's `ATTRIBUTION_LIMITS`). */
export const ATTRIBUTION_LIMITS = { kind: 32, id: 128, label: 200, message: 2000 } as const;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/** Refused in a name: every control character, the bidi controls, the line and paragraph separators. */
const NAME_REFUSED = /[\p{Cc}\u202A-\u202E\u2066-\u2069\u2028\u2029]/gu;
/** Refused in a message: every control character but a newline and a tab. */
const MESSAGE_REFUSED = /[^\P{Cc}\n\t]/gu;
/** A character a reader sees: not a space, a format character (U+200B, U+FEFF …), a control, or a lone combining mark. */
const VISIBLE = /[^\p{White_Space}\p{Cf}\p{Cc}\p{Mn}\p{Me}]/u;

function clean(value: string, refused: RegExp, max: number): string {
  const kept = value.replace(LONE_SURROGATE, '').replace(refused, '').trim();
  const points = [...kept];
  return points.length <= max ? kept : points.slice(0, max).join('').trim();
}

/** The cleaned name, or null when no visible character is left. */
function name(value: string | null | undefined, max: number): string | null {
  if (!value) return null;
  const cleaned = clean(value, NAME_REFUSED, max);
  return VISIBLE.test(cleaned) ? cleaned : null;
}

/** The cleaned message, or undefined when nothing visible is left. */
export function cleanMessage(message: string | null | undefined, max: number = ATTRIBUTION_LIMITS.message): string | undefined {
  if (!message) return undefined;
  const cleaned = clean(message, MESSAGE_REFUSED, max);
  return VISIBLE.test(cleaned) ? cleaned : undefined;
}

/** `on_behalf_of` and `message` for a config save by `author`, every value one Platinum accepts. */
export function configAttribution(author: ConfigAuthor, message: string | null | undefined): VolumeAttribution {
  const kind = name(author.kind, ATTRIBUTION_LIMITS.kind) ?? 'system';
  // A system author has no id: its kind names it.
  const id = name(author.id, ATTRIBUTION_LIMITS.id) ?? kind;
  const label = name(author.label, ATTRIBUTION_LIMITS.label) ?? id;
  const said = cleanMessage(message);
  return { on_behalf_of: { kind, id, label }, ...(said ? { message: said } : {}) };
}

/**
 * The message as a query parameter can carry it (`DELETE files`). Platinum
 * refuses a URL over 16 KiB with 431, and 2,000 characters of a 3-byte script
 * encode to 18,000 bytes. Cut until the encoded message fits `maxEncoded`.
 */
export function queryAttribution(said: VolumeAttribution, maxEncoded = 6_000): VolumeAttribution {
  if (!said.message) return said;
  let points = [...said.message];
  while (points.length && encodeURIComponent(points.join('')).length > maxEncoded) {
    points = points.slice(0, Math.floor(points.length * 0.9));
  }
  const message = cleanMessage(points.join(''));
  return { on_behalf_of: said.on_behalf_of, ...(message ? { message } : {}) };
}
