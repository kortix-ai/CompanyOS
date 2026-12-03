'use client';

import { CreditCardIcon as CreditCard, InfoIcon, PencilSimpleIcon as Pencil, PlusIcon as Plus, TrashIcon as Trash } from '@phosphor-icons/react';
import { ApiError, ConnectorApprovalPendingError, listConnectorAgents, runConnector } from '@kortix/sdk';
import { isMyKortixAgentName } from '@kortix/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { Alert, AlertDescription, AlertTitle } from '../../primitives/alert';
import { Button } from '../../primitives/button';
import { Checkbox } from '../../primitives/checkbox';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '../../primitives/field';
import Hint from '../../primitives/hint';
import { InlineMeta } from '../../primitives/inline-meta';
import { Input } from '../../primitives/input';
import { Label } from '../../primitives/label';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../primitives/modal';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { Skeleton } from '../../primitives/skeleton';
import { Textarea } from '../../primitives/textarea';
import { errorToast, infoToast, successToast } from '../../primitives/toast';

/** Kortix Agentic Payments' connector slug, in either spelling. */
export const isKortixPayments = (slug: string) => /^kortix[_-]payments$/.test(slug);

/** One card as `list_cards` names it: never the number, the CVC or the address. */
export interface PaymentCardView {
  id: string;
  label: string;
  brand: string;
  last4: string;
  expires: string;
  name: string;
  note?: string;
  has_billing_address: boolean;
}

const brandName = (brand: string) => (brand === 'amex' ? 'American Express' : brand === 'card' ? '' : brand.charAt(0).toUpperCase() + brand.slice(1));

/**
 * The agents' wallets of Kortix Agentic Payments, for a person with connector
 * administration: pick an agent, see the cards it was given (last four digits
 * and the note), give it a card, change the note, take a card away. The calls
 * go through the connector gateway as the person (`agent` names the wallet);
 * no call reads a card number back.
 */
export function PaymentCardsSection({ projectId, slug, disabled }: { projectId: string; slug: string; disabled?: boolean }) {
  const t = useTranslations('connectorPages');
  const queryClient = useQueryClient();
  const agentsQuery = useQuery({
    queryKey: ['payment-agents', projectId, slug],
    queryFn: () => listConnectorAgents(projectId, slug),
    retry: (count, error) => !(error instanceof ApiError && error.status === 403) && count < 2,
  });
  const forbidden = agentsQuery.error instanceof ApiError && agentsQuery.error.status === 403;
  const agents = agentsQuery.data?.agents ?? [];
  const [picked, setAgent] = useState<string | null>(null);
  const agent = picked ?? agents[0]?.agent ?? null;
  const agentName = agent && isMyKortixAgentName(agent) ? t('vaultMyKortix') : (agent ?? '');

  const cardsKey = ['payment-cards', projectId, slug, agent];
  const cardsQuery = useQuery({
    queryKey: cardsKey,
    enabled: !!agent,
    queryFn: () => runConnector<{ owner: string; cards: PaymentCardView[] }>(projectId, slug, 'list_cards', { agent }),
  });
  const cards = cardsQuery.data?.cards ?? [];
  const refresh = () => void queryClient.invalidateQueries({ queryKey: cardsKey });

  const [dialog, setDialog] = useState<{ card: PaymentCardView | null } | null>(null);
  const [removeTarget, setRemoveTarget] = useState<PaymentCardView | null>(null);
  const remove = useMutation({
    mutationFn: (card: PaymentCardView) => runConnector(projectId, slug, 'remove_card', { agent, card: card.id }),
    onSuccess: (_output, card) => {
      successToast(t('paymentsRemoved', { label: card.label }));
      setRemoveTarget(null);
      refresh();
    },
    onError: (error) => {
      if (error instanceof ConnectorApprovalPendingError) return infoToast(t('paymentsPendingApproval'));
      errorToast(error instanceof Error ? error.message : String(error));
    },
  });

  return (
    <section className="space-y-3" data-testid="payment-cards">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-1">
          <Label>{t('paymentsTitle')}</Label>
          <Hint label={t('paymentsDescription')}>
            <Button type="button" variant="ghost" size="icon-xs" className="text-muted-foreground" aria-label={t('paymentsDescription')}>
              <InfoIcon className="size-4" />
            </Button>
          </Hint>
        </div>
        {forbidden ? null : (
          <Button size="sm" variant="outline" onClick={() => setDialog({ card: null })} disabled={disabled || !agent}>
            <Plus className="size-4" />
            {t('paymentsAddCard')}
          </Button>
        )}
      </div>

      <Alert variant="warning" data-testid="payments-wip">
        <AlertTitle>{t('paymentsWipTitle')}</AlertTitle>
        <AlertDescription className="text-sm">{t('paymentsWipNotice')}</AlertDescription>
      </Alert>

      {agentsQuery.isLoading ? (
        <Skeleton className="h-9 w-56 rounded-md" />
      ) : forbidden ? (
        <EmptyState size="sm" icon={CreditCard} title={t('paymentsNeedsAdmin')} />
      ) : agentsQuery.isError ? (
        <ErrorState
          size="sm"
          title={t('paymentsLoadFailed')}
          description={agentsQuery.error instanceof Error ? agentsQuery.error.message : String(agentsQuery.error)}
          action={<Button variant="outline" size="sm" onClick={() => void agentsQuery.refetch()}>{t('vaultRetry')}</Button>}
        />
      ) : agents.length === 0 ? (
        <EmptyState size="sm" icon={CreditCard} title={t('vaultNoAgents')} />
      ) : (
        <Select value={agent ?? undefined} onValueChange={setAgent}>
          <SelectTrigger className="w-56" aria-label={t('vaultAgent')}>
            <SelectValue placeholder={t('vaultAgent')} />
          </SelectTrigger>
          <SelectContent>
            {agents.map((a) => (
              <SelectItem key={a.agent} value={a.agent}>
                {isMyKortixAgentName(a.agent) ? t('vaultMyKortix') : a.agent}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}

      {!agent || forbidden ? null : cardsQuery.isLoading ? (
        <Skeleton className="h-14 rounded-md" />
      ) : cardsQuery.isError ? (
        <ErrorState
          size="sm"
          title={t('paymentsLoadFailed')}
          description={cardsQuery.error instanceof Error ? cardsQuery.error.message : String(cardsQuery.error)}
          action={<Button variant="outline" size="sm" onClick={() => void cardsQuery.refetch()}>{t('vaultRetry')}</Button>}
        />
      ) : cards.length === 0 ? (
        <EmptyState size="sm" icon={CreditCard} title={t('paymentsEmpty', { agent: agentName })} />
      ) : (
        <ul className="bg-popover divide-border divide-y rounded-md border">
          {cards.map((card) => (
            <li key={card.id} className="flex items-start gap-3 px-4 py-3" data-testid="payment-card-row">
              <div className="bg-muted text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-md">
                <CreditCard className="size-4" />
              </div>
              <div className="min-w-0 flex-1 space-y-0.5">
                <span className="block truncate text-sm font-medium">{card.label}</span>
                <InlineMeta>
                  <span>{[brandName(card.brand), `•••• ${card.last4}`].filter(Boolean).join(' ')}</span>
                  <span>{t('paymentsExpires', { date: card.expires })}</span>
                  <span className="truncate">{card.name}</span>
                </InlineMeta>
                {card.note ? <p className="text-muted-foreground line-clamp-2 text-xs whitespace-pre-line">{card.note}</p> : null}
              </div>
              <Button size="icon-sm" variant="ghost" aria-label={t('paymentsEdit', { label: card.label })} onClick={() => setDialog({ card })} disabled={disabled}>
                <Pencil className="size-4" />
              </Button>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t('paymentsRemoveCard', { label: card.label })}
                onClick={() => setRemoveTarget(card)}
                disabled={disabled || remove.isPending}
              >
                <Trash className="size-4" />
              </Button>
            </li>
          ))}
        </ul>
      )}

      {agent && dialog ? (
        <PaymentCardDialog
          projectId={projectId}
          slug={slug}
          agent={agent}
          agentName={agentName}
          card={dialog.card}
          onOpenChange={(open) => !open && setDialog(null)}
          onSaved={refresh}
        />
      ) : null}

      <ConfirmDialog
        open={removeTarget !== null}
        onOpenChange={(open) => !open && setRemoveTarget(null)}
        title={t('paymentsRemoveTitle', { label: removeTarget?.label ?? '' })}
        description={t('paymentsRemoveDescription', { agent: agentName })}
        confirmLabel={t('vaultRemove')}
        confirmVariant="destructive"
        onConfirm={() => removeTarget && remove.mutate(removeTarget)}
        isPending={remove.isPending}
      />
    </section>
  );
}

interface CardDraft {
  label: string;
  number: string;
  expiry: string;
  cvc: string;
  name: string;
  line1: string;
  line2: string;
  city: string;
  state: string;
  postal: string;
  country: string;
  note: string;
  accepted: boolean;
}

const draftOf = (card: PaymentCardView | null): CardDraft => ({
  label: card?.label ?? '',
  number: '',
  expiry: '',
  cvc: '',
  name: card?.name ?? '',
  line1: '',
  line2: '',
  city: '',
  state: '',
  postal: '',
  country: '',
  note: card?.note ?? '',
  accepted: false,
});

/** "12/29", "12 / 2029", "1229" → month and year; null when it is not an expiry. */
export function parseExpiryText(text: string): { exp_month: string; exp_year: string } | null {
  const m = /^\s*(\d{1,2})\s*[/\-. ]?\s*(\d{2}|\d{4})\s*$/.exec(text);
  return m ? { exp_month: m[1]!, exp_year: m[2]! } : null;
}

/**
 * Give an agent a card, or change one. The number, expiry and CVC are
 * write-only: editing leaves them empty, and an empty field keeps the stored
 * value. Adding asks the person to accept the work-in-progress notice first;
 * the server refuses a card without it (`acknowledge_risk`).
 */
function PaymentCardDialog({
  projectId,
  slug,
  agent,
  agentName,
  card,
  onOpenChange,
  onSaved,
}: {
  projectId: string;
  slug: string;
  agent: string;
  agentName: string;
  card: PaymentCardView | null;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  const t = useTranslations('connectorPages');
  // The panel mounts this dialog fresh for every open: a typed card never outlives it.
  const [draft, setDraft] = useState<CardDraft>(() => draftOf(card));
  const [pending, setPending] = useState(false);
  const set = (patch: Partial<CardDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const editing = card !== null;
  const expiry = draft.expiry.trim() ? parseExpiryText(draft.expiry) : null;
  const replacing = draft.number.trim() !== '';
  const addressGiven = [draft.line1, draft.city, draft.postal, draft.country].some((v) => v.trim());
  const canSave =
    !pending &&
    (editing
      ? !replacing || (expiry !== null && draft.cvc.trim() !== '')
      : draft.accepted && replacing && expiry !== null && draft.cvc.trim() !== '' && draft.name.trim() !== '');

  const save = async () => {
    setPending(true);
    try {
      const args: Record<string, unknown> = { agent, label: draft.label.trim() || undefined, name: draft.name.trim() || undefined, note: draft.note.trim() };
      if (replacing) Object.assign(args, { card_number: draft.number, cvc: draft.cvc.trim(), ...expiry });
      else if (editing && draft.cvc.trim()) args.cvc = draft.cvc.trim();
      if (editing && !replacing && expiry) Object.assign(args, expiry);
      if (addressGiven) {
        args.billing_address = { line1: draft.line1, line2: draft.line2, city: draft.city, state: draft.state, postal_code: draft.postal, country: draft.country };
      }
      if (editing) {
        await runConnector(projectId, slug, 'update_card', { ...args, card: card.id });
        successToast(t('paymentsSaved', { label: draft.label.trim() || card.label }));
      } else {
        await runConnector(projectId, slug, 'add_card', { ...args, acknowledge_risk: true });
        successToast(t('paymentsAdded', { agent: agentName }));
      }
      onSaved();
      onOpenChange(false);
    } catch (error) {
      if (error instanceof ConnectorApprovalPendingError) {
        infoToast(t('paymentsPendingApproval'));
        onOpenChange(false);
      } else {
        errorToast(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setPending(false);
    }
  };

  return (
    <Modal open onOpenChange={(next) => !pending && onOpenChange(next)}>
      <ModalContent className="lg:max-w-lg">
        <ModalHeader>
          <ModalTitle>{editing ? t('paymentsEditTitle', { label: card.label }) : t('paymentsAddTitle', { agent: agentName })}</ModalTitle>
          <ModalDescription>{editing ? t('paymentsEditDescription') : t('paymentsAddDescription')}</ModalDescription>
        </ModalHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (canSave) void save();
          }}
          autoComplete="off"
        >
          <ModalBody className="max-h-[60vh] overflow-y-auto pt-1">
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="pay-label">{t('paymentsLabel')}</FieldLabel>
                <Input id="pay-label" value={draft.label} placeholder={t('paymentsLabelPlaceholder')} onChange={(e) => set({ label: e.target.value })} autoFocus />
              </Field>
              <Field>
                <FieldLabel htmlFor="pay-number">{t('paymentsNumber')}</FieldLabel>
                <Input
                  id="pay-number"
                  inputMode="numeric"
                  autoComplete="off"
                  value={draft.number}
                  placeholder={editing ? t('paymentsKeepNumber', { last4: card.last4 }) : '4242 4242 4242 4242'}
                  onChange={(e) => set({ number: e.target.value })}
                />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field>
                  <FieldLabel htmlFor="pay-expiry">{t('paymentsExpiry')}</FieldLabel>
                  <Input
                    id="pay-expiry"
                    inputMode="numeric"
                    value={draft.expiry}
                    placeholder={editing ? card.expires : 'MM/YY'}
                    aria-invalid={draft.expiry.trim() !== '' && expiry === null}
                    onChange={(e) => set({ expiry: e.target.value })}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="pay-cvc">{t('paymentsCvc')}</FieldLabel>
                  <Input id="pay-cvc" type="password" inputMode="numeric" autoComplete="off" value={draft.cvc} placeholder={editing ? '•••' : '123'} onChange={(e) => set({ cvc: e.target.value })} />
                </Field>
              </div>
              <Field>
                <FieldLabel htmlFor="pay-name">{t('paymentsCardholder')}</FieldLabel>
                <Input id="pay-name" value={draft.name} onChange={(e) => set({ name: e.target.value })} />
              </Field>
              <Field>
                <FieldLabel>{t('paymentsBilling')}</FieldLabel>
                <div className="grid grid-cols-2 gap-2">
                  <Input className="col-span-2" aria-label={t('paymentsLine1')} placeholder={t('paymentsLine1')} value={draft.line1} onChange={(e) => set({ line1: e.target.value })} />
                  <Input className="col-span-2" aria-label={t('paymentsLine2')} placeholder={t('paymentsLine2')} value={draft.line2} onChange={(e) => set({ line2: e.target.value })} />
                  <Input aria-label={t('paymentsCity')} placeholder={t('paymentsCity')} value={draft.city} onChange={(e) => set({ city: e.target.value })} />
                  <Input aria-label={t('paymentsState')} placeholder={t('paymentsState')} value={draft.state} onChange={(e) => set({ state: e.target.value })} />
                  <Input aria-label={t('paymentsPostal')} placeholder={t('paymentsPostal')} value={draft.postal} onChange={(e) => set({ postal: e.target.value })} />
                  <Input aria-label={t('paymentsCountry')} placeholder={t('paymentsCountry')} value={draft.country} maxLength={2} onChange={(e) => set({ country: e.target.value })} />
                </div>
                {editing && card.has_billing_address ? <FieldDescription>{t('paymentsKeepAddress')}</FieldDescription> : null}
              </Field>
              <Field>
                <FieldLabel htmlFor="pay-note">{t('paymentsNote')}</FieldLabel>
                <Textarea id="pay-note" rows={3} value={draft.note} placeholder={t('paymentsNotePlaceholder')} onChange={(e) => set({ note: e.target.value })} />
                <FieldDescription>{t('paymentsNoteHint')}</FieldDescription>
              </Field>
              {editing ? null : (
                <Alert variant="warning">
                  <AlertDescription className="space-y-2 text-sm">
                    <p>{t('paymentsWipNotice')}</p>
                    <Checkbox
                      className="-mx-3"
                      label={t('paymentsAccept')}
                      checked={draft.accepted}
                      onCheckedChange={(checked) => set({ accepted: checked === true })}
                      data-testid="payments-accept"
                    />
                  </AlertDescription>
                </Alert>
              )}
            </FieldGroup>
          </ModalBody>
          <ModalFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)} disabled={pending}>
              {t('paymentsCancel')}
            </Button>
            <Button type="submit" disabled={!canSave}>
              {editing ? t('paymentsSave') : t('paymentsAddCard')}
            </Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
}
