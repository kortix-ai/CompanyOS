'use client';

import { undoToast } from '@kortix/ui/toast';
import { useCallback } from 'react';

import { useTranslations } from '@/i18n/use-translations';

/** How long "Updated elsewhere" stays: long enough to read and reach Undo. */
const UPDATED_ELSEWHERE_MS = 8_000;

export interface UpdatedElsewhere {
  /** The editor still shows the outside text: nothing was edited since it loaded. */
  current(): boolean;
  /** Put back the text the outside change replaced, and save it as a new version. */
  restore(): void;
}

/**
 * One notice for every artifact editor (doc, sheet, deck): the file changed outside this tab
 * and the editor now shows that text. Undo puts the text back that the person had open.
 * Undo after a new edit does nothing: the outside text is no longer the one on screen.
 * Only `refresh` results come here, so the tab's own saves and the first load never do.
 */
export function useUpdatedElsewhere(artifactId: string) {
  const t = useTranslations('artifacts');
  return useCallback(
    (change: UpdatedElsewhere) => {
      undoToast(t('updatedElsewhere'), {
        // One notice per artifact: a second outside change replaces the first.
        id: `updated-elsewhere-${artifactId}`,
        duration: UPDATED_ELSEWHERE_MS,
        undoLabel: t('undoUpdate'),
        onUndo: () => {
          if (change.current()) change.restore();
        },
      });
    },
    [artifactId, t],
  );
}
