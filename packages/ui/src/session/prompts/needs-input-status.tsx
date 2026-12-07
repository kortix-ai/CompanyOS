'use client';

import { useTranslations } from '../../i18n';
import { StatusBadge } from '../../primitives/status';

/**
 * The status line above a card the run waits on: an agent's question, a
 * permission, a colleague's access. It says the run stopped for the person,
 * so the card reads as a request and not as one more message.
 */
export function NeedsInputStatus() {
  const t = useTranslations('questionPrompt');
  return (
    <StatusBadge tone="warning" role="status" className="mb-2">
      <span aria-hidden="true" className="bg-kortix-orange ring-kortix-orange/30 size-1.5 rounded-full ring-2" />
      {t('needsInput')}
    </StatusBadge>
  );
}
