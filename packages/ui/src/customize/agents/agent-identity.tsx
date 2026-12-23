'use client';

/**
 * An agent's Identity: how people reach it. One row each for its email
 * address, its phone number and Slack: what it has now, and one action. An
 * inbox and a number are the agent's own (`agent_name`); the Slack app is one
 * per workspace. Conversations and everything finer stay in Channels. What
 * the agent signs in and pays with is its Browser row (`agent-browser.tsx`).
 *
 * Also here: the per-agent capability helpers that row shares, and the
 * agent's own folder (the Files row).
 */

import { BOT_CAPABILITIES, type Bot, type BotCapability, type FeatureFlagKey, listConnections } from '@kortix/sdk';
import { useFeatureFlag, useProjectAccountId, useUpdateBot } from '@kortix/sdk/react';
import { CHANNELS } from '@kortix/shared/channel-descriptors';
import { ArrowUpRightIcon, DotsThreeIcon, GearSixIcon, TrashIcon, UserCheckIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';

import { driveFolderHref } from '../../files/drives/drive-path-param';
import { useTranslations } from '../../i18n';
import { Copy } from '../../icons/copy';
import { ConnectorLogo } from '../../internal/connector-logo/connector-logo';
import { useEmailMode, useSlackInstall, useSlackMode } from '../../internal/hooks/channels/use-channels-installations';
import { useAddEmailInbox, useEmailInboxes, useRemoveEmailInbox } from '../../internal/hooks/channels/use-email-inboxes';
import { usePhoneNumbers, useRemovePhoneNumber } from '../../internal/hooks/channels/use-phone-numbers';
import { useCopy } from '../../internal/hooks/use-copy';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { Alert, AlertDescription } from '../../primitives/alert';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import { Field, FieldDescription, FieldLabel } from '../../primitives/field';
import { Input } from '../../primitives/input';
import Loading from '../../primitives/loading';
import { Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, ModalTitle } from '../../primitives/modal';
import { SettingsRow, SettingsRowGroup } from '../../primitives/settings-row';
import { Skeleton } from '../../primitives/skeleton';
import { Switch } from '../../primitives/switch';
import { errorToast, successToast } from '../../primitives/toast';
import { UiLink as Link, useUiViewer } from '../../providers/ui-provider';
import { AddEmailInboxDialog, EMAIL_CONNECTOR_SLUG, EmailSenderPolicyDialog } from '../connectors/detail/email-inboxes';
import { AddPhoneNumberDialog, PHONE_CONNECTOR_SLUG, PhoneNumberSettingsDialog } from '../connectors/detail/phone-numbers';
import { proposeAccountLabel } from '../connectors/install/install';
import { defaultSenders, senderPolicyFor, usd } from '../sections/component/email-connect-form';
import { FLUSH_ROW_GROUP_CLASS } from '../sections/view/agent-editor-primitives';
import { connectorConnectionRows } from '../sections/view/connector-connections';
import { useAgentChannelRows } from './agent-channels';
import { FolderCrumbs, FolderTile } from './folder-crumbs';

/**
 * The workspace flag each capability ships behind. The flag decides whether
 * the capability exists in the workspace; the agent's own list decides
 * whether this agent may use it. Mirrors the API's `AGENT_CAPABILITY_FLAGS`.
 */
export const BOT_CAPABILITY_FLAGS: Readonly<Record<BotCapability, FeatureFlagKey>> = {
  vault: 'agent_vault',
  payments: 'agent_payments',
  browser: 'platinum_browser',
};

/**
 * The full list to write after one switch, in `BOT_CAPABILITIES` order. The
 * agent's current list (`bot.capabilities`) is what it may use now: its own
 * list, or every capability whose workspace flag is on while it follows the
 * workspace. The first switch therefore turns "follows the workspace" into an
 * own list that differs by that one capability. Pure.
 */
export function toggleCapability(current: readonly BotCapability[], capability: BotCapability, on: boolean): BotCapability[] {
  const next = new Set(current);
  if (on) next.add(capability);
  else next.delete(capability);
  return BOT_CAPABILITIES.filter((entry) => next.has(entry));
}

/** The capabilities whose workspace flag is on, in `BOT_CAPABILITIES` order. Hooks in a fixed order, one per capability. */
export function useAvailableCapabilities(projectId: string): { available: BotCapability[]; loading: boolean } {
  const flags = {
    vault: useFeatureFlag(projectId, BOT_CAPABILITY_FLAGS.vault),
    payments: useFeatureFlag(projectId, BOT_CAPABILITY_FLAGS.payments),
    browser: useFeatureFlag(projectId, BOT_CAPABILITY_FLAGS.browser),
  } satisfies Record<BotCapability, { enabled: boolean; isLoading: boolean }>;
  return {
    available: BOT_CAPABILITIES.filter((capability) => flags[capability].enabled),
    loading: BOT_CAPABILITIES.some((capability) => flags[capability].isLoading),
  };
}

/** 0 to 9999, each as likely: a 14-bit Web Crypto draw, repeated until it fits. `getRandomValues` also works over plain http. */
function randomDigits(): number {
  let draw: number;
  do draw = crypto.getRandomValues(new Uint16Array(1))[0] & 0x3fff;
  while (draw >= 10_000);
  return draw;
}

/** The name before the @ a new address starts from: the agent's name and four digits, so it is almost always free. */
export function proposedUsername(agentName: string, digits = randomDigits()): string {
  const base = agentName.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30).replace(/^-+|-+$/g, '');
  return `${base || 'agent'}-${String(digits).padStart(4, '0')}`;
}

type ContactPlatform = 'email' | 'phone' | 'slack';

/** One way to reach the agent: its logo, its name, what it has now, one action. Pure markup. */
export function ContactRow({
  platform,
  value,
  children,
}: {
  platform: ContactPlatform;
  /** The address, number or workspace; null: not set up. Undefined: still loading. */
  value: ReactNode | null | undefined;
  children?: ReactNode;
}) {
  const t = useTranslations('agentSettings.identity');
  return (
    <SettingsRow
      data-testid={`agent-identity-${platform}`}
      label={
        <span className="flex items-center gap-3">
          <ConnectorLogo source={{ slug: `native:${platform}`, platform, domain: CHANNELS[platform].catalog.domain }} size="sm" />
          <span className="min-w-0">
            <span className="block">{CHANNELS[platform].label}</span>
            {value === undefined ? (
              <Skeleton className="mt-1 h-3 w-32 rounded-sm" />
            ) : (
              <span className="text-muted-foreground block truncate text-xs font-normal">{value ?? t('notSetUp')}</span>
            )}
          </span>
        </span>
      }
    >
      {value === undefined ? null : children}
    </SettingsRow>
  );
}

/** The quiet menu of a row that is set up. */
function ManageMenu({ label, children }: { label: string; children: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={label}>
          <DotsThreeIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Identity: email and phone while their workspace flags are on, and Slack.
 * Setting one up here makes it answer as this agent at once.
 */
export function AgentIdentity({
  projectId,
  agentName,
  agentLabel,
  simple = false,
  onOpenChannels,
}: {
  projectId: string;
  agentName: string;
  agentLabel: string;
  /** The editor with `kortix_v2_ux` on: no card around the rows. */
  simple?: boolean;
  onOpenChannels: () => void;
}) {
  const t = useTranslations('agentSettings.identity');
  const canWrite = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_WRITE).allowed === true;
  const emailOn = useFeatureFlag(projectId, 'email_channel').enabled;
  const phoneOn = useFeatureFlag(projectId, 'phone_channel').enabled;
  const slack = useSlackInstall(projectId);
  const slackMode = useSlackMode(projectId);
  const slackUrl = slackMode.data?.oauth_available ? slackMode.data.install_url : null;
  const slackValue = slack.isPending
    ? undefined
    : slack.data
      ? slack.data.workspaceName
        ? t('slackShared', { workspace: slack.data.workspaceName })
        : t('slackSharedShort')
      : null;
  const setUp = (
    <Button variant="secondary" onClick={onOpenChannels}>
      {t('setUp')}
    </Button>
  );
  return (
    <SettingsRowGroup className={simple ? FLUSH_ROW_GROUP_CLASS : undefined} data-testid="agent-contact-methods">
      {emailOn ? <EmailRow projectId={projectId} agentName={agentName} agentLabel={agentLabel} canWrite={canWrite} /> : null}
      {phoneOn ? <PhoneRow projectId={projectId} agentName={agentName} canWrite={canWrite} /> : null}
      <ContactRow platform="slack" value={slackValue}>
        {slack.data ? (
          <Button variant="ghost" onClick={onOpenChannels}>
            {t('manage')}
          </Button>
        ) : !canWrite ? null : slackUrl ? (
          <Button asChild variant="secondary">
            <Link href={slackUrl} target="_blank" rel="noopener noreferrer">
              {t('setUp')}
            </Link>
          </Button>
        ) : (
          setUp
        )}
      </ContactRow>
    </SettingsRowGroup>
  );
}

/** The accounts of one connector, for a free account name. */
function useAccountRows(projectId: string, slug: string) {
  const connections = useQuery({ queryKey: ['connections', projectId], queryFn: () => listConnections(projectId), staleTime: 30_000 });
  return connectorConnectionRows(connections.data?.connections, slug);
}

function EmailRow({ projectId, agentName, agentLabel, canWrite }: { projectId: string; agentName: string; agentLabel: string; canWrite: boolean }) {
  const t = useTranslations('agentSettings.identity');
  const tInboxes = useTranslations('emailInboxes');
  const channels = useAgentChannelRows(projectId, agentName);
  const inboxes = useEmailInboxes(projectId);
  const mode = useEmailMode(projectId);
  const existing = useAccountRows(projectId, EMAIL_CONNECTOR_SLUG);
  const remove = useRemoveEmailInbox();
  const { copy } = useCopy({ successMessage: t('copied'), errorMessage: t('copyFailed') });
  const [dialog, setDialog] = useState<'add' | 'policy' | 'remove' | null>(null);
  const close = () => setDialog(null);
  const ids = new Set(channels.email.map((row) => row.id));
  const own = (inboxes.data ?? []).filter((inbox) => ids.has(inbox.connection_id));
  const inbox = own[0] ?? null;
  const value = channels.loading ? undefined : inboxes.isError ? t('loadFailed') : inbox ? own.map((entry) => entry.email).join(', ') : null;
  const managed = mode.data?.managed_available === true;

  return (
    <>
      <ContactRow platform="email" value={value}>
        {inboxes.isError ? (
          <Button variant="secondary" onClick={() => void inboxes.refetch()}>
            {t('retry')}
          </Button>
        ) : inbox ? (
          <ManageMenu label={t('manageItem', { name: inbox.email })}>
            <DropdownMenuItem onClick={() => void copy(inbox.email)}>
              <Copy />
              {t('copyAddress')}
            </DropdownMenuItem>
            {canWrite ? (
              <>
                <DropdownMenuItem onClick={() => setDialog('policy')}>
                  <UserCheckIcon />
                  {tInboxes('policyMenu')}
                </DropdownMenuItem>
                <DropdownMenuItem variant="destructive" onClick={() => setDialog('remove')}>
                  <TrashIcon />
                  {t('remove')}
                </DropdownMenuItem>
              </>
            ) : null}
          </ManageMenu>
        ) : canWrite ? (
          <Button variant="secondary" disabled={mode.isPending} onClick={() => setDialog('add')} data-testid="agent-identity-email-setup">
            {t('setUp')}
          </Button>
        ) : null}
      </ContactRow>
      {managed && dialog === 'add' ? (
        <EmailSetupDialog projectId={projectId} agentName={agentName} agentLabel={agentLabel} existing={existing} onClose={close} />
      ) : null}
      {!managed ? (
        <AddEmailInboxDialog
          projectId={projectId}
          open={dialog === 'add'}
          onOpenChange={(open) => !open && close()}
          existing={existing}
          agentName={agentName}
          onAdded={close}
        />
      ) : null}
      <EmailSenderPolicyDialog projectId={projectId} inbox={inbox} open={dialog === 'policy'} onOpenChange={(open) => !open && close()} />
      <ConfirmDialog
        open={dialog === 'remove' && inbox !== null}
        onOpenChange={(open) => !open && close()}
        title={t('removeTitle', { name: inbox?.email ?? '' })}
        description={inbox ? tInboxes(inbox.created_by_kortix ? 'removeDeletes' : 'removeKeeps', { address: inbox.email }) : ''}
        confirmLabel={t('remove')}
        confirmVariant="destructive"
        isPending={remove.isPending}
        onConfirm={() =>
          inbox &&
          remove.mutate(
            { projectId, connectionId: inbox.connection_id },
            {
              onSuccess: () => {
                successToast(tInboxes('removed'));
                close();
              },
              onError: (error: Error) => errorToast(error.message || t('failed')),
            },
          )
        }
      />
    </>
  );
}

/** One address for the agent, prefilled. Who may write to it starts narrow (the person's team, or only them). */
function EmailSetupDialog({
  projectId,
  agentName,
  agentLabel,
  existing,
  onClose,
}: {
  projectId: string;
  agentName: string;
  agentLabel: string;
  existing: ReadonlyArray<{ label: string }>;
  onClose: () => void;
}) {
  const t = useTranslations('agentSettings.identity');
  const tConnect = useTranslations('emailConnect');
  const tInboxes = useTranslations('emailInboxes');
  const mode = useEmailMode(projectId);
  const add = useAddEmailInbox();
  const accountId = useProjectAccountId(projectId);
  const canShare = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE, { accountId }).allowed === true;
  const viewerEmail = useUiViewer()?.email?.trim().toLowerCase() || null;
  const [username, setUsername] = useState(() => proposedUsername(agentName));
  const [error, setError] = useState<string | null>(null);
  const price = mode.data?.managed_price;
  const senders = defaultSenders(viewerEmail);

  const save = () => {
    setError(null);
    add.mutate(
      {
        projectId,
        share: canShare ? 'project' : 'me',
        label: proposeAccountLabel(agentLabel, existing.map((row) => row.label)),
        display_name: agentLabel,
        agent_name: agentName,
        username: username.trim(),
        sender_policy: senderPolicyFor(senders, { email: viewerEmail, customList: '' }),
      },
      {
        onSuccess: (inbox) => {
          successToast(tInboxes('added', { address: inbox.email }));
          onClose();
        },
        onError: (e: Error) => setError(e.message || t('failed')),
      },
    );
  };

  return (
    <Modal open onOpenChange={(open) => !open && !add.isPending && onClose()}>
      <ModalContent className="lg:max-w-md">
        <ModalHeader>
          <ModalTitle>{t('emailTitle', { name: agentLabel })}</ModalTitle>
        </ModalHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (username.trim() && !add.isPending) save();
          }}
        >
          <ModalBody className="space-y-3">
            <Field>
              <FieldLabel htmlFor="agent-email-username">{t('emailAddress')}</FieldLabel>
              <div className="flex items-center gap-2">
                <Input
                  id="agent-email-username"
                  value={username}
                  onChange={(event) => setUsername(event.target.value.toLowerCase().replace(/[^a-z0-9._-]/g, ''))}
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus
                  className="min-w-0 flex-1"
                />
                <span className="text-muted-foreground max-w-[50%] truncate text-sm">
                  {`${mode.data?.managed_suffix ?? ''}@${mode.data?.managed_domain ?? '…'}`}
                </span>
              </div>
              <FieldDescription>
                {t(senders === 'team' ? 'emailSendersTeam' : senders === 'me' ? 'emailSendersMe' : 'emailSendersAnyone')}
                {price
                  ? ` ${tConnect('managedPrice', { inbox: usd(price.inbox_monthly_usd), email: usd(price.email_usd) })}`
                  : ''}
              </FieldDescription>
            </Field>
            {error ? (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
          </ModalBody>
          <ModalFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={add.isPending}>
              {t('cancel')}
            </Button>
            <Button type="submit" disabled={!username.trim() || add.isPending} data-testid="agent-identity-email-save">
              {add.isPending ? <Loading /> : null}
              {t('save')}
            </Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
}

function PhoneRow({ projectId, agentName, canWrite }: { projectId: string; agentName: string; canWrite: boolean }) {
  const t = useTranslations('agentSettings.identity');
  const tNumbers = useTranslations('phoneNumbers');
  const channels = useAgentChannelRows(projectId, agentName);
  const numbers = usePhoneNumbers(projectId);
  const existing = useAccountRows(projectId, PHONE_CONNECTOR_SLUG);
  const remove = useRemovePhoneNumber();
  const { copy } = useCopy({ successMessage: t('copied'), errorMessage: t('copyFailed') });
  const [dialog, setDialog] = useState<'add' | 'settings' | 'remove' | null>(null);
  const close = () => setDialog(null);
  const ids = new Set(channels.phone.map((row) => row.id));
  const own = (numbers.data?.numbers ?? []).filter((number) => ids.has(number.phone_number));
  const number = own[0] ?? null;
  const value = channels.loading ? undefined : numbers.isError ? t('loadFailed') : number ? own.map((entry) => entry.phone_number).join(', ') : null;

  return (
    <>
      <ContactRow platform="phone" value={value}>
        {numbers.isError ? (
          <Button variant="secondary" onClick={() => void numbers.refetch()}>
            {t('retry')}
          </Button>
        ) : number ? (
          <ManageMenu label={t('manageItem', { name: number.phone_number })}>
            <DropdownMenuItem onClick={() => void copy(number.phone_number)}>
              <Copy />
              {t('copyNumber')}
            </DropdownMenuItem>
            {canWrite ? (
              <>
                <DropdownMenuItem onClick={() => setDialog('settings')}>
                  <GearSixIcon />
                  {tNumbers('settingsMenu')}
                </DropdownMenuItem>
                <DropdownMenuItem variant="destructive" onClick={() => setDialog('remove')}>
                  <TrashIcon />
                  {t('remove')}
                </DropdownMenuItem>
              </>
            ) : null}
          </ManageMenu>
        ) : canWrite ? (
          <Button variant="secondary" onClick={() => setDialog('add')}>
            {t('setUp')}
          </Button>
        ) : null}
      </ContactRow>
      <AddPhoneNumberDialog
        projectId={projectId}
        open={dialog === 'add'}
        onOpenChange={(open) => !open && close()}
        existing={existing}
        managedAvailable={numbers.data?.available ?? false}
        agentName={agentName}
        onAdded={close}
      />
      <PhoneNumberSettingsDialog projectId={projectId} number={number} open={dialog === 'settings'} onOpenChange={(open) => !open && close()} />
      <ConfirmDialog
        open={dialog === 'remove' && number !== null}
        onOpenChange={(open) => !open && close()}
        title={t('removeTitle', { name: number?.phone_number ?? '' })}
        description={number ? tNumbers(number.carrier_account === 'own' ? 'removeKeeps' : 'removeReleases', { number: number.phone_number }) : ''}
        confirmLabel={t('remove')}
        confirmVariant="destructive"
        isPending={remove.isPending}
        onConfirm={() =>
          number &&
          remove.mutate(
            { projectId, connectionId: number.connection_id },
            {
              onSuccess: () => {
                successToast(tNumbers('removed'));
                close();
              },
              onError: (error: Error) => errorToast(error.message || t('failed')),
            },
          )
        }
      />
    </>
  );
}

/**
 * The agent's own Drive folder (`drive_path`, `/Agents/<slug>`): one switch
 * (`drive_enabled`, saved at once, mounted at `/drives/agent` in every session
 * the agent runs), the folder's path and "Open" (the Files page at that
 * folder). The folder and its files stay when the switch goes off; the
 * agent's sessions only stop mounting it.
 *
 * `simple` (the editor with `kortix_v2_ux` on): the switch is alone in the
 * control slot, "Open" is a text link in the description, and the row has no
 * card. Off: the earlier row, "Open" a button beside the switch.
 */
export function AgentFolderRows({
  projectId,
  bot,
  readOnly = false,
  simple = false,
}: {
  projectId: string;
  bot: Bot;
  readOnly?: boolean;
  simple?: boolean;
}) {
  const t = useTranslations('agentSettings.folder');
  const update = useUpdateBot(projectId);
  const enabled = bot.drive_enabled !== false;
  const path = bot.drive_path ?? null;
  const href = path ? driveFolderHref(projectId, path) : null;
  return (
    <SettingsRowGroup className={simple ? FLUSH_ROW_GROUP_CLASS : undefined}>
      <div className="flex items-center gap-3 px-4 py-3">
        <FolderTile />
        <div className="min-w-0 flex-1">
          <p className="text-foreground text-sm font-medium">{t('ownTitle')}</p>
          <p className="text-muted-foreground text-xs text-pretty">{t('ownHint', { name: bot.name })}</p>
          {path && href ? (
            <Link
              href={href}
              data-testid="agent-folder-open"
              className="hover:bg-hover -mx-1 mt-1 inline-flex max-w-full items-center gap-1.5 rounded-md px-1 py-0.5"
              aria-label={`${t('open')} ${path}`}
            >
              <FolderCrumbs path={path} className="hover:text-foreground" />
              <ArrowUpRightIcon aria-hidden className="text-muted-foreground size-3 shrink-0" />
            </Link>
          ) : null}
        </div>
        <Switch
          aria-label={t('ownTitle')}
          checked={enabled}
          disabled={readOnly || update.isPending}
          onCheckedChange={(next) =>
            update.mutate({ botId: bot.bot_id, input: { drive_enabled: next } }, { onError: () => errorToast(t('failed')) })
          }
        />
      </div>
    </SettingsRowGroup>
  );
}
