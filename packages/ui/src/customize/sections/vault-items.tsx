'use client';

import { KeyIcon as Key, NotePencilIcon as Note, PlusIcon as Plus, TrashIcon as Trash } from '@phosphor-icons/react';
import { ConnectorApprovalPendingError, listConnectorAgents, runConnector } from '@kortix/sdk';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { Badge } from '../../primitives/badge';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { EmptyState } from '../../primitives/empty-state';
import { Field, FieldGroup, FieldLabel } from '../../primitives/field';
import { InlineMeta } from '../../primitives/inline-meta';
import { Input } from '../../primitives/input';
import { Label } from '../../primitives/label';
import Loading from '../../primitives/loading';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../primitives/modal';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { Skeleton } from '../../primitives/skeleton';
import { Textarea } from '../../primitives/textarea';
import { errorToast, infoToast, successToast } from '../../primitives/toast';

/** One item as Kortix Vault's `list_items` names it: never a secret. */
interface VaultItemView {
  id: string;
  label: string;
  issuer: string | null;
  login: string | null;
  has_password: boolean;
  has_note: boolean;
  secret_fields: string[];
  key: { type: string } | null;
  recovery_codes_left: number;
}

interface LoginDraft {
  site: string;
  login: string;
  password: string;
  note: string;
}

/** Kortix Vault's connector slug, and the Agent Authenticator slug it had before 2026-12-02. */
export const isKortixVault = (slug: string) => /^kortix[_-](?:vault|agent[_-]authenticator)$/.test(slug);

const EMPTY_DRAFT: LoginDraft = { site: '', login: '', password: '', note: '' };

/** A site field holding a URL or a domain goes in as `url`; anything else names the site. */
const siteArgs = (site: string) => (/^[a-z][a-z0-9+.-]*:\/\/|^[\w-]+(\.[\w-]+)+(\/|$)/i.test(site) ? { url: site } : { issuer: site });

/**
 * The agents' vaults of Kortix Vault, for a person: pick an agent, see its
 * items (names only), hand it a login or a note, remove one. The calls go
 * through the connector gateway as the person (`agent` names the vault), so a
 * person writes into an agent's vault but never reads a secret back.
 */
export function VaultItemsSection({ projectId, slug, disabled }: { projectId: string; slug: string; disabled?: boolean }) {
  const t = useTranslations('connectorPages');
  const queryClient = useQueryClient();
  const agentsQuery = useQuery({
    queryKey: ['vault-agents', projectId, slug],
    queryFn: () => listConnectorAgents(projectId, slug),
  });
  const agents = agentsQuery.data?.agents ?? [];
  const [picked, setAgent] = useState<string | null>(null);
  // Until a person picks one: the first agent that may use the vault.
  const agent = picked ?? (agents.find((a) => a.granted) ?? agents[0])?.agent ?? null;

  const itemsKey = ['vault-items', projectId, slug, agent];
  const itemsQuery = useQuery({
    queryKey: itemsKey,
    enabled: !!agent,
    queryFn: () => runConnector<{ owner: string; items: VaultItemView[] }>(projectId, slug, 'list_items', { agent }),
  });
  const items = itemsQuery.data?.items ?? [];

  const [addOpen, setAddOpen] = useState(false);
  const [draft, setDraft] = useState<LoginDraft>(EMPTY_DRAFT);
  const [removeTarget, setRemoveTarget] = useState<VaultItemView | null>(null);

  const failed = (error: unknown) => {
    if (error instanceof ConnectorApprovalPendingError) return infoToast(t('vaultPendingApproval'));
    errorToast(error instanceof Error ? error.message : String(error));
  };

  const save = useMutation({
    mutationFn: (input: LoginDraft) =>
      runConnector(projectId, slug, 'save_item', {
        agent,
        ...(input.site.trim() ? siteArgs(input.site.trim()) : { label: input.note.split('\n')[0]!.slice(0, 60) || 'Note' }),
        ...(input.login.trim() ? { login: input.login.trim() } : {}),
        ...(input.password ? { password: input.password } : {}),
        ...(input.note.trim() ? { secure_note: input.note } : {}),
      }),
    onSuccess: () => {
      successToast(t('vaultSaved', { agent: agent ?? '' }));
      setAddOpen(false);
      setDraft(EMPTY_DRAFT);
      void queryClient.invalidateQueries({ queryKey: itemsKey });
    },
    onError: failed,
  });

  const remove = useMutation({
    mutationFn: (item: VaultItemView) => runConnector(projectId, slug, 'remove_item', { agent, id: item.id }),
    onSuccess: () => {
      setRemoveTarget(null);
      void queryClient.invalidateQueries({ queryKey: itemsKey });
    },
    onError: failed,
  });

  const canSave = !save.isPending && (draft.site.trim() !== '' || draft.note.trim() !== '');

  return (
    <section className="space-y-3" data-testid="vault-items">
      <div className="flex items-center justify-between gap-3">
        <div className="space-y-0.5">
          <Label>{t('vaultTitle')}</Label>
          <p className="text-muted-foreground text-xs">{t('vaultDescription')}</p>
        </div>
        <Button size="sm" variant="outline" onClick={() => setAddOpen(true)} disabled={disabled || !agent}>
          <Plus className="size-4" />
          {t('vaultAddLogin')}
        </Button>
      </div>

      {agentsQuery.isLoading ? (
        <Skeleton className="h-9 w-56 rounded-md" />
      ) : agents.length === 0 ? (
        <EmptyState size="sm" icon={Key} title={t('vaultNoAgents')} />
      ) : (
        <Select value={agent ?? undefined} onValueChange={setAgent}>
          <SelectTrigger className="w-56" aria-label={t('vaultAgent')}>
            <SelectValue placeholder={t('vaultAgent')} />
          </SelectTrigger>
          <SelectContent>
            {agents.map((a) => (
              <SelectItem key={a.agent} value={a.agent}>
                {a.granted ? a.agent : t('vaultAgentNoAccess', { agent: a.agent })}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}

      {!agent ? null : itemsQuery.isLoading ? (
        <Skeleton className="h-14 rounded-md" />
      ) : itemsQuery.isError ? (
        <p className="text-destructive text-sm">{itemsQuery.error instanceof Error ? itemsQuery.error.message : String(itemsQuery.error)}</p>
      ) : items.length === 0 ? (
        <EmptyState size="sm" icon={Key} title={t('vaultEmpty', { agent })} />
      ) : (
        <ul className="bg-popover divide-border divide-y rounded-md border">
          {items.map((item) => (
            <li key={item.id} className="flex items-center gap-3 px-4 py-3">
              <div className="bg-muted text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-md">
                {item.has_password || item.key ? <Key className="size-4" /> : <Note className="size-4" />}
              </div>
              <div className="min-w-0 flex-1 space-y-0.5">
                <span className="block truncate text-sm font-medium">{item.label}</span>
                <InlineMeta>
                  {item.login ? <span>{item.login}</span> : null}
                  {item.has_password ? <span>{t('vaultHasPassword')}</span> : null}
                  {item.key ? <span>{t('vaultHas2fa')}</span> : null}
                  {item.has_note ? <span>{t('vaultHasNote')}</span> : null}
                </InlineMeta>
              </div>
              {item.recovery_codes_left > 0 ? (
                <Badge variant="secondary" size="xs">
                  {t('vaultRecoveryCodes', { count: item.recovery_codes_left })}
                </Badge>
              ) : null}
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t('vaultRemove')}
                onClick={() => setRemoveTarget(item)}
                disabled={disabled || remove.isPending}
              >
                <Trash className="size-4" />
              </Button>
            </li>
          ))}
        </ul>
      )}

      <Modal open={addOpen} onOpenChange={(open) => !save.isPending && setAddOpen(open)}>
        <ModalContent className="lg:max-w-md">
          <ModalHeader>
            <ModalTitle>{t('vaultAddTitle', { agent: agent ?? '' })}</ModalTitle>
            <ModalDescription>{t('vaultAddDescription')}</ModalDescription>
          </ModalHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (canSave) save.mutate(draft);
            }}
            autoComplete="off"
          >
            <ModalBody>
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="vault-site">{t('vaultSite')}</FieldLabel>
                  <Input id="vault-site" value={draft.site} placeholder="github.com" onChange={(e) => setDraft({ ...draft, site: e.target.value })} autoFocus />
                </Field>
                <Field>
                  <FieldLabel htmlFor="vault-login">{t('vaultLogin')}</FieldLabel>
                  <Input id="vault-login" value={draft.login} placeholder={t('vaultLoginPlaceholder')} onChange={(e) => setDraft({ ...draft, login: e.target.value })} />
                </Field>
                <Field>
                  <FieldLabel htmlFor="vault-password">{t('vaultPassword')}</FieldLabel>
                  <Input id="vault-password" type="password" autoComplete="new-password" value={draft.password} onChange={(e) => setDraft({ ...draft, password: e.target.value })} />
                </Field>
                <Field>
                  <FieldLabel htmlFor="vault-note">{t('vaultNote')}</FieldLabel>
                  <Textarea id="vault-note" rows={3} value={draft.note} onChange={(e) => setDraft({ ...draft, note: e.target.value })} />
                </Field>
              </FieldGroup>
            </ModalBody>
            <ModalFooter className="sm:justify-between">
              <Button type="button" variant="outline-ghost" onClick={() => setAddOpen(false)} disabled={save.isPending}>
                {t('vaultCancel')}
              </Button>
              <Button type="submit" disabled={!canSave}>
                {save.isPending ? <Loading className="size-4 shrink-0" /> : null}
                {t('vaultSave')}
              </Button>
            </ModalFooter>
          </form>
        </ModalContent>
      </Modal>

      <ConfirmDialog
        open={removeTarget !== null}
        onOpenChange={(open) => !open && setRemoveTarget(null)}
        title={t('vaultRemoveTitle', { label: removeTarget?.label ?? '' })}
        description={t('vaultRemoveDescription', { agent: agent ?? '' })}
        confirmLabel={t('vaultRemove')}
        confirmVariant="destructive"
        onConfirm={() => removeTarget && remove.mutate(removeTarget)}
        isPending={remove.isPending}
      />
    </section>
  );
}
