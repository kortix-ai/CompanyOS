'use client';

import { CheckCircleIcon, ClockIcon, TrashIcon, XCircleIcon } from '@phosphor-icons/react';
import { useState, type FormEvent } from 'react';

import { type App, type AppDomain } from '@kortix/sdk';
import { useAppDomains } from '@kortix/sdk/react';
import { cn } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import { ButtonGroup } from '@kortix/ui/button-group';
import { ConfirmDialog } from '@kortix/ui/confirm-dialog';
import { ErrorState } from '@kortix/ui/error-state';
import Hint from '@kortix/ui/hint';
import { Input } from '@kortix/ui/input';
import Loading from '@kortix/ui/loading';
import { CopyButton } from '@kortix/ui/markdown';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalHeader, ModalTitle } from '@kortix/ui/modal';
import { Skeleton } from '@kortix/ui/skeleton';
import { STATUS_TEXT } from '@kortix/ui/status';
import { successToast } from '@kortix/ui/toast';

import { useTranslations } from '@/i18n/use-translations';

/**
 * The custom domains of one App (capability `custom_domains`): add a domain,
 * read the two DNS records it needs, check DNS, remove it. Kortix checks DNS by
 * itself every few minutes; the list polls while a domain is on its way.
 */
export function AppDomainsModal({
  projectId,
  app,
  canWrite,
  open,
  onOpenChange,
}: {
  projectId: string;
  app: App;
  canWrite: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('appDomains');
  const domains = useAppDomains(projectId, app.app_id);
  const [removing, setRemoving] = useState<AppDomain | null>(null);
  const list = domains.data;

  return (
    <>
      <Modal open={open} onOpenChange={onOpenChange}>
        <ModalContent className="lg:max-w-xl" data-testid="app-domains-modal">
          <ModalHeader>
            <ModalTitle>{t('title')}</ModalTitle>
            <ModalDescription>{t('description', { app: app.name })}</ModalDescription>
          </ModalHeader>
          <ModalBody className="flex flex-col gap-5">
            {domains.isLoading ? (
              <div aria-busy className="space-y-2">
                <Skeleton className="h-10 w-full py-0 motion-reduce:animate-none" />
                <Skeleton className="h-24 w-full py-0 motion-reduce:animate-none" />
              </div>
            ) : domains.isError || !list ? (
              <ErrorState
                size="sm"
                title={t('loadError')}
                description={t('loadErrorHint', { app: app.name })}
                action={
                  <Button variant="outline" size="sm" onClick={() => void domains.refetch()}>
                    {t('retry')}
                  </Button>
                }
              />
            ) : !list.available ? (
              <p className="text-muted-foreground text-sm">{t('unavailable')}</p>
            ) : (
              <>
                {canWrite && list.domains.length < list.max_domains ? (
                  <AddDomainForm add={domains.add} />
                ) : null}
                {list.domains.length > 0 ? (
                  <ul className="divide-border border-border divide-y rounded-md border" data-testid="app-domains-list">
                    {list.domains.map((domain) => (
                      <DomainRow
                        key={domain.domain_id}
                        domain={domain}
                        canWrite={canWrite}
                        verifying={domains.verify.isPending && domains.verify.variables === domain.domain_id}
                        onVerify={() => domains.verify.mutate(domain.domain_id)}
                        onRemove={() => setRemoving(domain)}
                      />
                    ))}
                  </ul>
                ) : null}
                <p className="text-muted-foreground text-xs">
                  {t('price', { credits: list.credits_per_month, max: list.max_domains })}
                </p>
              </>
            )}
          </ModalBody>
        </ModalContent>
      </Modal>
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(next) => !next && setRemoving(null)}
        title={t('removeTitle', { hostname: removing?.hostname ?? '' })}
        description={t('removeDescription', { app: app.name, hostname: removing?.hostname ?? '' })}
        confirmLabel={t('remove')}
        confirmVariant="destructive"
        isPending={domains.remove.isPending}
        onConfirm={async () => {
          if (!removing) return;
          try {
            await domains.remove.mutateAsync(removing.domain_id);
            setRemoving(null);
            successToast(t('removed'));
          } catch {
            // The query client's global mutations.onError toasts the failure.
          }
        }}
      />
    </>
  );
}

/** The hostname field and Add domain. A refusal (taken, invalid, no credits) arrives as the app's error toast. */
function AddDomainForm({ add }: { add: ReturnType<typeof useAppDomains>['add'] }) {
  const t = useTranslations('appDomains');
  const [hostname, setHostname] = useState('');

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = hostname.trim();
    if (value) add.mutate(value, { onSuccess: () => setHostname('') });
  };

  return (
    <form onSubmit={submit} className="flex items-center gap-2">
      <Input
        size="md"
        value={hostname}
        onChange={(event) => setHostname(event.target.value)}
        placeholder={t('addPlaceholder')}
        aria-label={t('addLabel')}
        autoComplete="off"
        spellCheck={false}
        disabled={add.isPending}
        data-testid="app-domain-input"
      />
      <Button
        type="submit"
        size="lg"
        className="shrink-0"
        disabled={add.isPending || hostname.trim() === ''}
        aria-busy={add.isPending || undefined}
      >
        {add.isPending ? <Loading className="size-4 shrink-0" /> : null}
        {t('add')}
      </Button>
    </form>
  );
}

const STATE_GLYPH = {
  active: { Icon: CheckCircleIcon, tone: 'text-muted-foreground' },
  // Pending is yellow (color.md status table); the label beside it stays ink.
  pending: { Icon: ClockIcon, tone: 'text-kortix-yellow' },
  connecting: { Icon: ClockIcon, tone: 'text-kortix-yellow' },
  failed: { Icon: XCircleIcon, tone: STATUS_TEXT.destructive },
} as const;

function DomainRow({
  domain,
  canWrite,
  verifying,
  onVerify,
  onRemove,
}: {
  domain: AppDomain;
  canWrite: boolean;
  verifying: boolean;
  onVerify: () => void;
  onRemove: () => void;
}) {
  const t = useTranslations('appDomains');
  const { Icon, tone } = STATE_GLYPH[domain.status];
  const settled = domain.status === 'active';
  return (
    <li className="space-y-3 px-3 py-3" data-testid="app-domain-row" data-status={domain.status}>
      <div className="flex items-center gap-3">
        <span className="flex w-5 shrink-0 justify-center">
          <Icon aria-hidden className={cn('size-4', tone)} />
        </span>
        <div className="min-w-0 flex-1">
          {settled ? (
            <a
              href={domain.url}
              target="_blank"
              rel="noopener noreferrer"
              className="text-foreground focus-visible:ring-ring block truncate rounded-sm text-sm underline-offset-2 outline-none hover:underline focus-visible:ring-2"
            >
              {domain.hostname}
            </a>
          ) : (
            <p className="text-foreground truncate text-sm">{domain.hostname}</p>
          )}
          <p className="text-muted-foreground text-xs">
            {t(`status.${domain.status}`)}
            {domain.status === 'active' && domain.next_charge_at
              ? ` · ${t('nextCharge', { date: new Date(domain.next_charge_at).toLocaleDateString() })}`
              : null}
          </p>
        </div>
        {canWrite ? (
          <ButtonGroup>
            {settled ? null : (
              <Button size="sm" variant="secondary" disabled={verifying} aria-busy={verifying || undefined} onClick={onVerify}>
                {verifying ? <Loading className="size-3.5 shrink-0" /> : null}
                {t('verify')}
              </Button>
            )}
            <Hint label={t('removeLabel', { hostname: domain.hostname })}>
              <Button size="icon-sm" variant="secondary" aria-label={t('removeLabel', { hostname: domain.hostname })} onClick={onRemove}>
                <TrashIcon className="size-3.5 shrink-0" />
              </Button>
            </Hint>
          </ButtonGroup>
        ) : null}
      </div>
      {settled ? null : (
        <div className="space-y-2 pl-8">
          {domain.message ? <p className="text-muted-foreground text-xs">{domain.message}</p> : null}
          <ul className="divide-border border-border divide-y rounded-md border">
            {domain.dns_records.map((record) => (
              <li key={record.type} className="grid grid-cols-[3.5rem_minmax(0,1fr)_auto] items-start gap-2 px-3 py-2 text-xs">
                <span className="text-muted-foreground font-mono">{record.type}</span>
                <div className="min-w-0 space-y-0.5">
                  <p className="text-foreground font-mono [overflow-wrap:anywhere]">{record.name}</p>
                  <p className="text-muted-foreground font-mono [overflow-wrap:anywhere]">{record.value}</p>
                </div>
                <div className="flex items-center gap-1">
                  <span className="text-muted-foreground text-xs">{record.done ? t('recordFound') : t('recordMissing')}</span>
                  <CopyButton code={record.value} size="sm" label={t('recordCopy', { type: record.type })} />
                </div>
              </li>
            ))}
          </ul>
          <p className="text-muted-foreground text-xs">{t('rootHint')}</p>
        </div>
      )}
    </li>
  );
}
