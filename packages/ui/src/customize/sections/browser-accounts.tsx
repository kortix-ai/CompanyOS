'use client';

import { GlobeIcon } from '@phosphor-icons/react';
import {
  useAddBrowserAccount,
  useBrowserAccounts,
  useCancelBrowserAccountSignIn,
  useCompleteBrowserAccountSignIn,
  useSignInBrowserAccount,
} from '@kortix/sdk/react';
import type { BrowserAccount, BrowserAccountSignIn } from '@kortix/sdk';
import { useEffect, useMemo, useState } from 'react';

import { useTranslations } from '../../i18n';
import { Alert, AlertDescription } from '../../primitives/alert';
import { Button } from '../../primitives/button';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '../../primitives/field';
import { Input } from '../../primitives/input';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../primitives/modal';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { successToast } from '../../primitives/toast';

/** The Browser connector's slug, in either spelling. */
export const isKortixBrowser = (slug: string) => /^kortix[_-]browser$/.test(slug);

/** The Browser accounts of a workspace, by connection id. Loads only when `enabled`. */
export function useBrowserAccountsByConnection(projectId: string, enabled: boolean) {
  const query = useBrowserAccounts(projectId, { enabled });
  const byId = useMemo(() => new Map((query.data?.accounts ?? []).map((a) => [a.connection_id, a])), [query.data]);
  return { byId, countries: query.data?.countries ?? ['US'], query };
}

/** Minutes and megabytes, for the row: a browser's time and its residential traffic. */
function usageText(account: BrowserAccount, t: ReturnType<typeof useTranslations>): string | null {
  const { seconds, proxy_bytes } = account.usage;
  if (seconds <= 0 && proxy_bytes <= 0) return null;
  return t('browserAccountsUsage', {
    minutes: Math.max(1, Math.round(seconds / 60)),
    megabytes: (proxy_bytes / 1_048_576).toFixed(proxy_bytes >= 10 * 1_048_576 ? 0 : 1),
  });
}

/** The account's site, state and usage on its row's meta line. */
export function BrowserAccountMeta({ account }: { account: BrowserAccount | undefined }) {
  const t = useTranslations('connectorPages');
  if (!account) return null;
  const parts: string[] = [account.site.host, account.country];
  if (account.in_use?.by === 'agent') parts.push(t('browserAccountsInUse'));
  else if (account.in_use?.by === 'connect') parts.push(t('browserAccountsSigningIn'));
  const usage = usageText(account, t);
  if (usage) parts.push(usage);
  return (
    <span className="inline-flex items-center gap-1.5" data-testid="browser-account-meta">
      <GlobeIcon className="size-3.5 shrink-0" aria-hidden />
      {parts.join(' · ')}
      {account.state === 'signed_out' ? <span className="text-destructive">{t('browserAccountsNeedsSignIn')}</span> : null}
      {account.state === 'connecting' ? <span>{t('browserAccountsNotConnected')}</span> : null}
    </span>
  );
}

/** A Browser account needs its person: never signed in, or an agent found the sign-in page. */
export const browserAccountNeedsSignIn = (account: BrowserAccount | undefined) =>
  !!account && (account.state === 'connecting' || account.state === 'signed_out');

/** Only an https link from the API is framed; anything else shows nothing. */
function safeLiveUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/**
 * The remote browser, framed. The link is this person's alone: it is never
 * stored, and the frame cannot navigate the Kortix tab (no top navigation).
 * Platinum's live page posts `{type: "platinum.live", event}` to its parent.
 */
type ReadySignIn = Extract<BrowserAccountSignIn, { status: 'ready' }>;

function LiveFrame({ view, title, onEvent }: { view: ReadySignIn; title: string; onEvent: (event: string) => void }) {
  const src = safeLiveUrl(view.live_url);
  useEffect(() => {
    if (!src) return;
    const origin = new URL(src).origin;
    const listener = (message: MessageEvent) => {
      if (message.origin !== origin) return;
      const data = message.data as { type?: unknown; event?: unknown } | null;
      if (data && data.type === 'platinum.live' && typeof data.event === 'string') onEvent(data.event);
    };
    window.addEventListener('message', listener);
    return () => window.removeEventListener('message', listener);
  }, [src, onEvent]);
  if (!src) return null;
  return (
    <iframe
      src={src}
      title={title}
      className="bg-muted aspect-[16/10] w-full rounded-md border-0"
      allow="clipboard-read; clipboard-write"
      sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
      referrerPolicy="no-referrer"
      data-testid="browser-account-live-view"
    />
  );
}

export type BrowserAccountDialogTarget = { kind: 'add' } | { kind: 'reconnect'; account: BrowserAccount };

/**
 * Add a Browser account, or reconnect one. Add asks the sign-in page, a name,
 * who may use it and its country, then opens the sign-in browser; reconnect
 * opens it at once on the same profile. Done saves the sign-in; closing the
 * dialog any other way saves nothing.
 */
export function BrowserAccountDialog({
  projectId,
  target,
  countries,
  canShare,
  onClose,
}: {
  projectId: string;
  target: BrowserAccountDialogTarget;
  countries: readonly string[];
  /** The person may add an account for the whole workspace. */
  canShare: boolean;
  onClose: () => void;
}) {
  const t = useTranslations('connectorPages');
  const add = useAddBrowserAccount(projectId);
  const reconnect = useSignInBrowserAccount(projectId);
  const complete = useCompleteBrowserAccountSignIn(projectId);
  const cancel = useCancelBrowserAccountSignIn(projectId);

  const [site, setSite] = useState('');
  const [label, setLabel] = useState('');
  const [owner, setOwner] = useState<'me' | 'workspace'>('me');
  const [country, setCountry] = useState('US');
  const [account, setAccount] = useState<BrowserAccount | null>(target.kind === 'add' ? null : target.account);
  const [signIn, setSignIn] = useState<BrowserAccountSignIn | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<string | null>(null);
  const view = signIn?.status === 'ready' ? signIn : null;

  // Reconnect opens the browser as the dialog opens.
  useEffect(() => {
    if (target.kind !== 'reconnect') return;
    reconnect.mutate(target.account.connection_id, {
      onSuccess: (next) => setSignIn(next),
      onError: (e: Error) => setError(e.message),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per dialog
  }, []);

  // A cold start answers `starting`: ask again for the same browser until it runs.
  const connectionId = account?.connection_id ?? null;
  useEffect(() => {
    if (signIn?.status !== 'starting' || !connectionId) return;
    const timer = setTimeout(() => {
      reconnect.mutate(connectionId, {
        onSuccess: (next) => setSignIn(next),
        onError: (e: Error) => setError(e.message),
      });
    }, signIn.retry_after_ms);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-armed by each answer
  }, [signIn, connectionId]);

  const submitAdd = () => {
    setError(null);
    add.mutate(
      { siteUrl: site.trim(), label: label.trim() || undefined, owner, country },
      {
        onSuccess: (created) => {
          setAccount(created.account);
          setSignIn(created.connect);
        },
        onError: (e: Error) => setError(e.message),
      },
    );
  };

  const done = () => {
    if (!account) return;
    setError(null);
    complete.mutate(account.connection_id, {
      onSuccess: () => {
        successToast(t('browserAccountsConnected', { label: account.label }));
        onClose();
      },
      onError: (e: Error) => setError(e.message),
    });
  };

  const close = () => {
    if (!account || !signIn) return onClose();
    // Closing a sign-in saves nothing; a first one that never finished removes the account.
    cancel.mutate(account.connection_id, { onSettled: () => onClose() });
  };

  const pending = add.isPending || complete.isPending || cancel.isPending;
  // One refusal at a time, shown where the person is: the form or the sign-in window.
  const errorNote = error ? (
    <Alert variant="destructive">
      <AlertDescription>{error}</AlertDescription>
    </Alert>
  ) : null;
  const host = account?.site.host ?? '';
  const asking = target.kind === 'add' && !signIn;

  return (
    <Modal open onOpenChange={(next) => !next && !pending && close()}>
      <ModalContent className={asking ? 'lg:max-w-lg' : 'lg:max-w-5xl'}>
        <ModalHeader>
          <ModalTitle>{asking ? t('browserAccountsAddTitle') : t('browserAccountsSignInTitle', { site: host })}</ModalTitle>
          <ModalDescription>{asking ? t('browserAccountsAddDescription') : t('browserAccountsSignInDescription', { site: host })}</ModalDescription>
        </ModalHeader>
        {asking ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (site.trim() && !pending) submitAdd();
            }}
          >
            <ModalBody className="pt-1">
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="browser-account-site">{t('browserAccountsSite')}</FieldLabel>
                  <Input id="browser-account-site" value={site} placeholder="https://www.example.com/login" onChange={(e) => setSite(e.target.value)} autoFocus />
                  <FieldDescription>{t('browserAccountsSiteHint')}</FieldDescription>
                </Field>
                <Field>
                  <FieldLabel htmlFor="browser-account-label">{t('browserAccountsLabel')}</FieldLabel>
                  <Input id="browser-account-label" value={label} placeholder={t('browserAccountsLabelPlaceholder')} onChange={(e) => setLabel(e.target.value)} />
                  <FieldDescription>{t('browserAccountsLabelHint')}</FieldDescription>
                </Field>
                <div className="grid grid-cols-2 gap-3">
                  <Field>
                    <FieldLabel>{t('browserAccountsOwner')}</FieldLabel>
                    <Select value={owner} onValueChange={(v) => setOwner(v as 'me' | 'workspace')} disabled={!canShare}>
                      <SelectTrigger aria-label={t('browserAccountsOwner')}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="me">{t('browserAccountsOwnerMe')}</SelectItem>
                        <SelectItem value="workspace">{t('browserAccountsOwnerWorkspace')}</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel>{t('browserAccountsCountry')}</FieldLabel>
                    <Select value={country} onValueChange={setCountry}>
                      <SelectTrigger aria-label={t('browserAccountsCountry')}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {countries.map((code) => (
                          <SelectItem key={code} value={code}>
                            {code}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                </div>
                <FieldDescription>{t('browserAccountsCountryHint')}</FieldDescription>
              </FieldGroup>
              {errorNote ? <div className="mt-3">{errorNote}</div> : null}
            </ModalBody>
            <ModalFooter>
              <Button type="button" variant="ghost" onClick={onClose} disabled={pending}>
                {t('browserAccountsCancel')}
              </Button>
              <Button type="submit" disabled={!site.trim() || pending}>
                {add.isPending ? t('browserAccountsOpening') : t('browserAccountsContinue')}
              </Button>
            </ModalFooter>
          </form>
        ) : (
          <>
            <ModalBody className="space-y-3 pt-1">
              {view ? (
                <LiveFrame view={view} title={t('browserAccountsFrameTitle', { site: host })} onEvent={setLive} />
              ) : !error ? (
                <div className="bg-muted text-muted-foreground flex aspect-[16/10] w-full items-center justify-center rounded-md text-sm">
                  {signIn?.status === 'starting' ? t('browserAccountsStarting') : t('browserAccountsOpening')}
                </div>
              ) : null}
              {live === 'disconnected' ? <p className="text-muted-foreground text-xs">{t('browserAccountsDisconnected')}</p> : null}
              {errorNote}
              {view ? <p className="text-muted-foreground text-xs">{t('browserAccountsPrivacy')}</p> : null}
            </ModalBody>
            <ModalFooter>
              <Button type="button" variant="ghost" onClick={close} disabled={pending}>
                {t('browserAccountsCancel')}
              </Button>
              <Button type="button" onClick={done} disabled={!view || pending} data-testid="browser-account-done">
                {complete.isPending ? t('browserAccountsSaving') : t('browserAccountsDone')}
              </Button>
            </ModalFooter>
          </>
        )}
      </ModalContent>
    </Modal>
  );
}
