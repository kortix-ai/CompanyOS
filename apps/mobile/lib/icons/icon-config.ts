import type { IconWeight } from 'phosphor-react-native';

/**
 * THE icon weight for the whole app. Change this one constant to restyle every
 * icon; call sites never pass `weight` (the only override is `weight="fill"`).
 * `regular`: a 16/256 stroke, about 1.25pt at 20pt and 1.1pt at 18pt — the thin
 * line native iOS lists use (Jay, 2026-12-08: `bold`, about 1.9pt at 20pt, read
 * too heavy beside system controls). Web keeps its own weight.
 */
export const DEFAULT_ICON_WEIGHT: IconWeight = 'regular';
