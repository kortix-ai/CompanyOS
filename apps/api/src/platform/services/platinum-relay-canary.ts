export const PLATINUM_SECRET_RELAY_ENROLLED = 'platinum_secret_relay_v1';
export const PLATINUM_SECRET_RELAY_TEMPLATE = 'platinum_secret_relay_template';

/** Only session creation calls this. The durable marker outlives a provider box. */
export function platinumRelayCanaryMetadata(
  scope: { projectId: string; templateId: string; configured: boolean },
  projectId: string,
  provider: string,
  projectImageAllowed: boolean,
): Record<string, unknown> {
  // Platform-image sessions cannot boot the canary's exact project template.
  return projectImageAllowed && scope.configured && scope.templateId && scope.projectId === projectId && provider === 'platinum'
    ? { [PLATINUM_SECRET_RELAY_ENROLLED]: true, [PLATINUM_SECRET_RELAY_TEMPLATE]: scope.templateId }
    : {};
}

/** A name fallback or changed template may not contain the reviewed client and helper. */
export function requirePlatinumRelayTemplate(
  metadata: Record<string, unknown> | null | undefined,
  provider: string,
  templateId: string | null,
): boolean {
  if (metadata?.[PLATINUM_SECRET_RELAY_ENROLLED] !== true) return false;
  if (provider !== 'platinum' || !templateId || templateId !== metadata[PLATINUM_SECRET_RELAY_TEMPLATE]) {
    throw new Error('This session requires its reviewed Platinum relay template.');
  }
  return true;
}
