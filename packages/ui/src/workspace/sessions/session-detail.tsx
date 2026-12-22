'use client';

import { Copy } from '../../icons/copy';
import { uiRoutes } from '../../lib/routes';
import { AgentInlineMark, agentDisplayName } from '../../internal/components/agent-mark';
import { Button } from '../../primitives/button';
import {
  Alert as BannerAlert,
  AlertTitle as BannerAlertTitle,
  AlertDescription as BannerAlertDescription,
  AlertMedia as BannerAlertMedia,
} from '../../primitives/alert';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '../../primitives/disclosure';
import { UserAvatar } from '../../primitives/user-avatar';
import { cn } from '../../internal/lib/utils';
import { useUiViewer } from '../../providers/ui-provider';
import { runtimeSessionsOf, type ProjectSession } from '@kortix/sdk';
import {
  ArrowSquareOutIcon,
  CaretDownIcon,
  ChatTeardropTextIcon,
  CheckIcon,
  WarningIcon,
} from '@phosphor-icons/react';
import { useState } from 'react';
import { useTranslations } from '../../i18n';
import { UiLink as Link } from '../../providers/ui-provider';
import { sessionSource } from '../../session/actions/session-label';
import { SOURCE_ICONS } from '../sidebar/session-source-icons';
import { SESSION_ACCESS_ICONS } from '../sidebar/session-filter-menu';

import { sessionAccessMeta, sessionOwnerLabel } from './project-sessions-helpers';
import { SessionLabelBadges } from './session-label-badges';
import { sessionAccessKind } from './session-owner-filters';

function CopyableMonoValue({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);

  const copy = () => {
    void navigator.clipboard?.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <span className="inline-flex max-w-full items-center gap-1.5">
      <span className="text-foreground truncate font-mono text-xs tabular-nums" title={value}>
        {value}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={`Copy ${label}`}
        onClick={copy}
      >
        {copied ? <CheckIcon /> : <Copy />}
      </Button>
    </span>
  );
}

export function SessionDetail({
  projectId,
  session,
  formatted,
}: {
  projectId: string;
  session: ProjectSession;
  formatted: { created: string; updated: string; deleted: string | null };
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tFilter = useTranslations('sidebar.filter');
  const user = useUiViewer();
  const [techOpen, setTechOpen] = useState(false);

  const access = sessionAccessMeta(session, tI18nComplete);
  const source = sessionSource(session, tI18nComplete);
  const SourceIcon = source.kind === 'chat' ? ChatTeardropTextIcon : SOURCE_ICONS[source.kind];
  const accessKind = sessionAccessKind(session);
  const AccessIcon = SESSION_ACCESS_ICONS[accessKind];
  const accessLabel = tFilter(`accessValue.${accessKind}`);
  const ownerName = sessionOwnerLabel(session, tI18nComplete);
  const isViewer = session.is_owner === true;
  const metadataName = user?.metadata?.full_name ?? user?.metadata?.name;
  const metadataAvatar = user?.metadata?.avatar_url;
  const agentSlug = session.agent_name || null;
  const href = uiRoutes().session(projectId, session.session_id);

  const conversations = runtimeSessionsOf(session);
  const archivedCount = conversations.filter((item) => item.archived_at).length;

  const techItems: Array<{ label: string; value: string; copyable?: boolean }> = [
    { label: 'Session ID', value: session.session_id, copyable: true },
  ];
  if (session.runtime_session_id) {
    techItems.push({ label: 'Conversation ID', value: session.runtime_session_id, copyable: true });
  }
  if (session.branch_name && session.branch_name !== session.session_id) {
    techItems.push({ label: 'Branch', value: session.branch_name, copyable: true });
  }
  if (session.base_ref) techItems.push({ label: 'Base branch', value: session.base_ref });
  if (session.sandbox_provider) techItems.push({ label: 'Runtime', value: session.sandbox_provider });
  if (session.runtime_status) techItems.push({ label: 'Runtime state', value: session.runtime_status });
  if (conversations.length > 0) {
    techItems.push({
      label: 'Conversations',
      value: `${conversations.length}${archivedCount > 0 ? ` · ${archivedCount} archived` : ''}`,
    });
  }
  if (session.created_by) {
    techItems.push({ label: 'Owner ID', value: session.created_by, copyable: true });
  }

  return (
    <div className="space-y-4 px-4 py-4">
      {/* Human-friendly summary for every user (non-technical first) */}
      <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="min-w-0 space-y-1">
          <dt className="text-muted-foreground text-xs">Agent</dt>
          <dd className="text-foreground flex min-w-0 items-center gap-1.5 text-sm">
            {agentSlug ? (
              <>
                <AgentInlineMark slug={agentSlug} size={14} known />
                <span className="truncate">{agentDisplayName(agentSlug)}</span>
              </>
            ) : (
              <span className="text-muted-foreground">Default</span>
            )}
          </dd>
        </div>

        <div className="min-w-0 space-y-1">
          <dt className="text-muted-foreground text-xs">{tI18nComplete.raw('text4b1b8aa3608a')}</dt>
          <dd className="text-foreground flex min-w-0 items-center gap-1.5 text-sm">
            <UserAvatar
              size="xs"
              name={isViewer && typeof metadataName === 'string' ? metadataName : ownerName}
              email={isViewer ? (user?.email ?? '') : (session.owner_email ?? '')}
              avatarUrl={
                session.owner_avatar_url ??
                (isViewer && typeof metadataAvatar === 'string' ? metadataAvatar : null)
              }
            />
            <span className="truncate">{ownerName}</span>
          </dd>
        </div>

        <div className="min-w-0 space-y-1">
          <dt className="text-muted-foreground text-xs">{tI18nComplete.raw('text0e570ca6fabe')}</dt>
          <dd className="text-foreground flex min-w-0 items-center gap-1.5 text-sm">
            <SourceIcon className="text-muted-foreground size-3.5 shrink-0" />
            <span className="truncate">
              {source.triggerSlug ? `${source.label} · ${source.triggerSlug}` : source.label}
            </span>
          </dd>
        </div>

        <div className="min-w-0 space-y-1">
          <dt className="text-muted-foreground text-xs">Access</dt>
          <dd className="text-foreground flex min-w-0 items-center gap-1.5 text-sm">
            <AccessIcon className="text-muted-foreground size-3.5 shrink-0" />
            <span className="truncate">{accessLabel}</span>
          </dd>
        </div>

        <div className="min-w-0 space-y-1">
          <dt className="text-muted-foreground text-xs">{tI18nComplete.raw('text06475633ed3e')}</dt>
          <dd className="text-foreground text-sm tabular-nums">{formatted.updated}</dd>
        </div>

        <div className="min-w-0 space-y-1">
          <dt className="text-muted-foreground text-xs">{tI18nComplete.raw('textd70b9e24bca2')}</dt>
          <dd className="text-foreground text-sm tabular-nums">{formatted.created}</dd>
        </div>

        {(session.labels ?? []).length > 0 ? (
          <div className="min-w-0 space-y-1 sm:col-span-2">
            <dt className="text-muted-foreground text-xs">Labels</dt>
            <dd>
              <SessionLabelBadges session={session} max={6} className="flex-wrap" />
            </dd>
          </div>
        ) : null}
      </dl>

      {session.error ? (
        <BannerAlert variant="destructive">
          <BannerAlertMedia>
            <WarningIcon />
          </BannerAlertMedia>
          <BannerAlertTitle>{tI18nComplete.raw('text650e4f3bbda1')}</BannerAlertTitle>
          <BannerAlertDescription>
            <span className="wrap-break-word">{session.error}</span>
          </BannerAlertDescription>
        </BannerAlert>
      ) : null}

      {session.deleted_at ? (
        <BannerAlert variant="default">
          <BannerAlertTitle>{tI18nComplete.raw('textfdb73b4a48f2')}</BannerAlertTitle>
          <BannerAlertDescription>
            <span>
              {tI18nComplete.raw('textb48ff39c2e0f')}{' '}
              {formatted.deleted ?? tI18nComplete.raw('texted8aa125a36b')}
              {session.deleted_by ? ` by ${session.deleted_by}` : ''}
              {tI18nComplete.raw('text78a10fea0bef')}
            </span>
          </BannerAlertDescription>
        </BannerAlert>
      ) : session.can_access === false ? (
        <BannerAlert variant="default">
          <BannerAlertTitle>{tI18nComplete.raw('text4acf3c9c6c5e')}</BannerAlertTitle>
          <BannerAlertDescription>{tI18nComplete.raw('text1f5bdc1c9cf0')}</BannerAlertDescription>
        </BannerAlert>
      ) : null}

      <div className="border-border flex flex-wrap items-center justify-between gap-2 border-t pt-3">
        <Disclosure open={techOpen} onOpenChange={setTechOpen} className="min-w-0 flex-1">
          <DisclosureTrigger>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="text-muted-foreground hover:text-foreground -ml-2"
            >
              Technical details
              <CaretDownIcon
                className={cn('transition-transform duration-fast', techOpen && 'rotate-180')}
              />
            </Button>
          </DisclosureTrigger>
          <DisclosureContent>
            <dl className="grid gap-x-6 gap-y-2.5 pt-3 sm:grid-cols-2 lg:grid-cols-3">
              {techItems.map((item) => (
                <div key={item.label} className="min-w-0 space-y-0.5">
                  <dt className="text-muted-foreground text-xs">{item.label}</dt>
                  <dd className="min-w-0">
                    {item.copyable ? (
                      <CopyableMonoValue value={item.value} label={item.label} />
                    ) : (
                      <span className="text-foreground font-mono text-xs">{item.value}</span>
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          </DisclosureContent>
        </Disclosure>

        {access.canOpen ? (
          <Button variant="outline" asChild className="shrink-0">
            <Link href={href}>
              {tI18nComplete.raw('textb205bb47f81a')}
              <ArrowSquareOutIcon />
            </Link>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
