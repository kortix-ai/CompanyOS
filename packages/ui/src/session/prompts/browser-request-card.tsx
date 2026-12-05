'use client';

/**
 * The take-over card under the agent's `request_human` call (the Browser
 * connector): the one step only the person can do in the session's browser,
 * a sign-in code, a payment confirmation, a captcha that stays up. It has the
 * shape of the Connect card beside it (`session-connect-card.tsx`): a headline,
 * then one row with the reason and one action.
 *
 * Take over opens the session's Cloud browser panel and takes control there,
 * in one click (`requestCloudBrowserTakeover`, consumed by `SessionCloudBrowser`).
 * The person presses Done in the panel; the API tells the agent, which resumes
 * on the same tab. The card reads the request from the session's browser
 * (`SessionBrowser.request`) and settles once that request is no longer open.
 */

import { type ToolCallBlock, toolCallBrowserRequest } from '@kortix/sdk';
import { useSessionBrowser } from '@kortix/sdk/react';
import { BrowserIcon, CheckIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { useTranslations } from '../../i18n';
import { useSessionBrowserStore } from '../../internal/stores/session-browser-store';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { openSessionQuickView } from '../panel/open-session-quick-view';
import { useSessionConnectRequests } from './session-connect-card';

/** The card for a call that asked the person to take over the browser; nothing for any other call, or outside a session that can act. */
export function BrowserRequestCard({
  call,
  className,
}: {
  call: Pick<ToolCallBlock, 'name' | 'input' | 'status' | 'result'>;
  className?: string;
}) {
  const context = useSessionConnectRequests();
  const asked = toolCallBrowserRequest(call);
  if (!context || !asked) return null;
  return <BrowserRequestNotice projectId={context.projectId} sessionId={context.sessionId} reason={asked.reason} requestId={asked.requestId} className={className} />;
}

export function BrowserRequestNotice({
  projectId,
  sessionId,
  reason,
  requestId,
  className,
}: {
  projectId: string;
  sessionId: string;
  reason: string | null;
  /** The request the call answered with; null while the call runs. */
  requestId: string | null;
  className?: string;
}) {
  const t = useTranslations('browserRequest');
  // Settled once the request is seen gone: an old card stops reading the browser.
  const [settled, setSettled] = useState(false);
  const status = useSessionBrowser(projectId, sessionId, { enabled: !settled });
  const browser = status.data?.browser ?? null;
  const open = browser?.request ?? null;
  const waiting = !settled && (requestId === null || open?.id === requestId);
  useEffect(() => {
    if (requestId && status.isSuccess && open?.id !== requestId) setSettled(true);
  }, [requestId, status.isSuccess, open?.id]);
  const holding = waiting && !!browser?.takeover?.active && open?.id === requestId && status.isSuccess;
  const preparing = requestId === null;

  const takeOver = () => {
    useSessionBrowserStore.getState().requestCloudBrowserTakeover(sessionId);
    openSessionQuickView('cloud-browser', 'chat');
  };

  return (
    <div className={cn('w-full', className)} data-testid="browser-request-card" data-state={settled ? 'done' : 'waiting'}>
      <div className="text-muted-foreground flex min-h-6 items-center gap-1.5 py-1 text-xs">
        <BrowserIcon className={cn('size-3.5 shrink-0', settled ? 'text-kortix-green' : 'text-kortix-orange')} />
        <span className="min-w-0 truncate">{settled ? t('finished') : t('waiting')}</span>
      </div>
      <div className="border-border flex min-w-0 items-center gap-3 rounded-sm border px-3 py-2">
        <div className="min-w-0 flex-1">
          <p className="text-foreground truncate text-sm font-medium">{reason ?? open?.reason ?? t('fallbackReason')}</p>
          <p className="text-muted-foreground truncate text-xs">{settled ? t('subtitleDone') : holding ? t('subtitleHolding') : t('subtitleWaiting')}</p>
        </div>
        {settled ? (
          <CheckIcon weight="bold" className="text-kortix-green size-4 shrink-0" aria-label={t('finished')} />
        ) : (
          <Button type="button" size="sm" className="shrink-0" disabled={preparing || !waiting} onClick={takeOver} data-testid="browser-request-take-over">
            {preparing ? t('preparing') : t('takeOver')}
          </Button>
        )}
      </div>
    </div>
  );
}
