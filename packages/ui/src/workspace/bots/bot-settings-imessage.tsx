'use client';

import { ApiError, type Bot, type BotImessageHandle } from '@kortix/sdk';
import { useBotImessageHandles, useCreateBotImessagePairing, useRemoveBotImessageHandle } from '@kortix/sdk/react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { qrPath } from '../../internal/components/mobile-store-qr';
import { Button } from '../../primitives/button';
import Loading from '../../primitives/loading';
import { errorToast, successToast } from '../../primitives/toast';
import { BOT_SETTINGS_CARD, BOT_SETTINGS_ROW, BotSettingsRow, BotSettingsSection } from './bot-settings-section';

/**
 * The QR code's tile and ink: dark modules on white in both themes, because
 * phone cameras read dark-on-light reliably and many scanners reject an
 * inverted code (`MobileStoreQr` draws its code the same way).
 */
const QR_TILE = 'size-44 shrink-0 rounded-md border bg-white p-3';
const QR_INK = '#000';

/** The API answers 403 `feature_disabled` when `kortix_bot` is off, and 404 `imessage_unavailable` when the server has no iMessage provider. */
const unavailable = (error: unknown) => error instanceof ApiError && (error.code === 'feature_disabled' || error.code === 'imessage_unavailable');

/** The pairing text inside `sms:<line>&body=<text>` (the message Messages opens with); the bare code when the link has none. */
function pairingMessage(smsUrl: string, code: string): string {
  const at = smsUrl.indexOf('body=');
  if (at < 0) return code;
  try {
    return decodeURIComponent(smsUrl.slice(at + 'body='.length)) || code;
  } catch {
    return code;
  }
}

/**
 * The iMessage pane (flag `kortix_bot`, shown when the server has an iMessage
 * provider): connect the caller's phone to the Bot. Opening the pane issues one pairing code. "Open Messages" sends it
 * from this device; the QR code sends it from an iPhone. The code expires
 * after 15 minutes ("Create new code" issues another). Below: the caller's
 * connected numbers, re-read every 2 s while the pane is open, so a phone that
 * sends the code appears at once. Each one disconnects with one click.
 */
export function BotSettingsImessage({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage.settings');
  const tBot = useTranslations('botPage');
  const locale = useLocale();
  const id = useId();
  const pair = useCreateBotImessagePairing(projectId, bot.bot_id);
  const handles = useBotImessageHandles(projectId, bot.bot_id, { poll: true });
  const remove = useRemoveBotImessageHandle(projectId, bot.bot_id);
  const [qrOpen, setQrOpen] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);

  // One code per opening. The ref keeps StrictMode's second effect run from issuing a second code.
  const issued = useRef(false);
  const { mutate } = pair;
  useEffect(() => {
    if (issued.current) return;
    issued.current = true;
    mutate();
  }, [mutate]);

  const pairing = pair.data;
  // Idle is the first render, before the effect issues the code: a spinner, not the failure line.
  const issuing = pair.isIdle || pair.isPending;
  const qr = useMemo(() => (pairing ? qrPath(pairing.qr_url) : null), [pairing]);
  // The handles poll (every 2 s) is the clock: each poll result re-checks the expiry, with no timer of its own.
  const checkedAt = Math.max(handles.dataUpdatedAt, handles.errorUpdatedAt);
  const expired = !!pairing && checkedAt >= Date.parse(pairing.expires_at);
  const time = (iso: string) => new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
  const day = (iso: string) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(iso));

  if (unavailable(pair.error) || unavailable(handles.error) || handles.data?.available === false) {
    return <p className="text-muted-foreground text-sm">{t('imessageUnavailable')}</p>;
  }

  const onRemove = (handle: string) => {
    setRemoving(handle);
    remove.mutate(handle, {
      onSuccess: () => successToast(t('imessageRemoved', { handle })),
      onError: () => errorToast(t('imessageRemoveFailed', { handle })),
      onSettled: () => setRemoving(null),
    });
  };

  const list: BotImessageHandle[] = handles.data?.handles ?? [];
  return (
    <div className="space-y-6">
      <section className="space-y-2" aria-busy={issuing || undefined}>
        {issuing ? (
          <div className="flex justify-center py-6">
            <Loading className="size-5" />
          </div>
        ) : pair.isError || !pairing ? (
          <div className={BOT_SETTINGS_CARD}>
            <BotSettingsRow label={t('imessagePairFailed')}>
              <Button variant="outline" size="sm" onClick={() => mutate()}>
                {tBot('tryAgain')}
              </Button>
            </BotSettingsRow>
          </div>
        ) : (
          <>
            <div className={BOT_SETTINGS_CARD}>
              <BotSettingsRow label={t('imessageThisDevice')} description={t('imessageThisDeviceHint')}>
                <Button asChild variant="outline" size="sm" aria-disabled={expired || undefined}>
                  <a href={expired ? undefined : pairing.sms_url}>{t('imessageOpenMessages')}</a>
                </Button>
              </BotSettingsRow>
              <BotSettingsRow label={t('imessageIphone')} description={t('imessageIphoneHint')}>
                <Button
                  variant="outline"
                  size="sm"
                  aria-expanded={qrOpen}
                  aria-controls={`${id}-qr`}
                  disabled={expired}
                  onClick={() => setQrOpen((open) => !open)}
                >
                  {qrOpen ? t('imessageHideQr') : t('imessageShowQr')}
                </Button>
              </BotSettingsRow>
              {qrOpen && qr && !expired ? (
                <div id={`${id}-qr`} className="flex justify-center px-4 py-6">
                  <div className={QR_TILE}>
                    <svg
                      viewBox={`0 0 ${qr.size} ${qr.size}`}
                      className="size-full"
                      shapeRendering="crispEdges"
                      role="img"
                      aria-label={t('imessageQrLabel', { name: bot.name })}
                    >
                      <path d={qr.d} fill={QR_INK} />
                    </svg>
                  </div>
                </div>
              ) : null}
            </div>
            {expired ? (
              <div className="flex min-h-8 items-center justify-between gap-2">
                <p className="text-muted-foreground text-xs">{t('imessageExpired')}</p>
                <Button variant="outline" size="sm" onClick={() => mutate()}>
                  {t('imessageNewCode')}
                </Button>
              </div>
            ) : (
              <p className="text-muted-foreground text-xs text-pretty">
                {t('imessageManual', { text: pairingMessage(pairing.sms_url, pairing.code), line: pairing.line_handle })}{' '}
                {t('imessageExpires', { time: time(pairing.expires_at) })}
              </p>
            )}
          </>
        )}
      </section>

      <BotSettingsSection title={t('imessageNumbers')} labelId={`${id}-numbers`}>
        {handles.isLoading ? (
          <div aria-busy className="flex justify-center py-2">
            <Loading className="size-4" />
          </div>
        ) : handles.isError && !handles.data ? (
          <p className="text-muted-foreground text-sm">{t('imessageNumbersLoadFailed')}</p>
        ) : list.length === 0 ? (
          <p className="text-muted-foreground text-sm">{t('imessageNumbersEmpty')}</p>
        ) : (
          <ul className={BOT_SETTINGS_CARD} aria-labelledby={`${id}-numbers`}>
            {list.map((entry) => (
              <li key={entry.handle} className={BOT_SETTINGS_ROW}>
                <div className="min-w-0 flex-1">
                  <p className="text-foreground truncate text-sm leading-tight">{entry.handle}</p>
                  <p className="text-muted-foreground mt-1 text-xs leading-tight">
                    {entry.last_message_at
                      ? t('imessageLastText', { date: day(entry.last_message_at) })
                      : t('imessageConnectedOn', { date: day(entry.created_at) })}
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  className="shrink-0"
                  aria-label={t('imessageDisconnectLabel', { handle: entry.handle })}
                  disabled={removing === entry.handle}
                  aria-busy={removing === entry.handle || undefined}
                  onClick={() => onRemove(entry.handle)}
                >
                  {t('imessageDisconnect')}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </BotSettingsSection>
    </div>
  );
}
