'use client';

import { WifiSlashIcon } from '@phosphor-icons/react';
import { useSyncExternalStore } from 'react';

import { useTranslations } from '../../i18n';

function subscribe(onChange: () => void) {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
}

/** One quiet line over the composer while this computer has no connection. */
export function OfflineLine() {
  const t = useTranslations('desktopApp');
  const online = useSyncExternalStore(subscribe, () => navigator.onLine, () => true);
  if (online) return null;
  return (
    <p role="status" className="text-muted-foreground flex items-center gap-1.5 px-3 pb-1.5 text-xs">
      <WifiSlashIcon className="size-3.5 shrink-0" />
      {t('offline')}
    </p>
  );
}
