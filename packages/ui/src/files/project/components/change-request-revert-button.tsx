'use client';

import type { ChangeRequest } from '@kortix/sdk';
import { useState } from 'react';

import { useTranslations } from '../../../i18n';
import { Button } from '../../../primitives/button';
import { ConfirmDialog } from '../../../primitives/confirm-dialog';
import { successToast } from '../../../primitives/toast';
import { useRevertChangeRequest } from '../hooks/use-change-requests';

/**
 * Revert for a merged change request: one new commit on its base branch that
 * takes back what the merge brought in. The caller renders it only where
 * `canRevertChangeRequest` allows it.
 *
 * The first click asks. A refused revert (409: not merged, already reverted,
 * a conflict with later commits, a secret; 403: no merge permission) keeps the
 * dialog open with the server's message, which says what to do.
 */
export function ChangeRequestRevertButton({ cr, size }: { cr: ChangeRequest; size?: 'sm' }) {
  const t = useTranslations('sessionUi.changeRequest');
  const revert = useRevertChangeRequest();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onConfirm = () => {
    setError(null);
    revert.mutate(cr.cr_id, {
      onSuccess: () => {
        setConfirming(false);
        successToast(t('revertedToast', { number: cr.number }));
      },
      onError: (err) => setError(err.message || t('revertFailed')),
    });
  };

  return (
    <>
      <Button
        variant="outline"
        size={size}
        disabled={revert.isPending}
        onClick={() => {
          setError(null);
          setConfirming(true);
        }}
      >
        {t('revert')}
      </Button>
      <ConfirmDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!revert.isPending) setConfirming(open);
        }}
        title={t('revertTitle', { number: cr.number })}
        description={
          <>
            <p>{t('revertDescription', { branch: cr.base_ref })}</p>
            {error ? (
              <p role="alert" className="text-destructive mt-2">
                {error}
              </p>
            ) : null}
          </>
        }
        confirmLabel={t('revert')}
        onConfirm={onConfirm}
        isPending={revert.isPending}
      />
    </>
  );
}
