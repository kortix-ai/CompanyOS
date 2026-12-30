import { XIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { SESSION_BAR_CLASS } from '../../internal/layout/panel-chrome';
import { Button } from '../../primitives/button';
import Loading from '../../primitives/loading';

/** Eager feedback while the panel or Preview code is still downloading. */
export function SessionPanelPending({ preview, onClose }: { preview?: boolean; onClose: () => void }) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const common = useTranslations('common');
  return (
    <div className="flex h-full flex-col">
      <div className={`${SESSION_BAR_CLASS} justify-end px-2`}>
        <Button type="button" size="icon" variant="ghost" onClick={onClose} aria-label={common('close')}>
          <XIcon />
        </Button>
      </div>
      <div role="status" className="text-muted-foreground flex flex-1 items-center justify-center gap-2 p-4 text-sm">
        <span aria-hidden="true" className="inline-flex"><Loading /></span>
        {preview ? t.raw('textc4cf2b2ccb5d') : t.raw('textba3bbbe10d8b')}
      </div>
    </div>
  );
}
