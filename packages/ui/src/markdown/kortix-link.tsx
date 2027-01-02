'use client';

import {
  connectorStatusTone,
  getApp,
  getBot,
  getBotTask,
  getReviewItem,
  getWorkspaceDrive,
  getWorkspaceGoal,
  listConnectors,
  listDriveFolder,
  type BotTaskStatus,
  type ReviewItemStatus,
} from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { agentDisplayName } from '@kortix/shared';
import { formatFileSize } from '@kortix/shared/constants';
import {
  AppWindowIcon,
  ArchiveIcon,
  CircleDashedIcon,
  CircleHalfIcon,
  ClockIcon,
  FolderIcon,
  PauseIcon,
  ProhibitIcon,
  TargetIcon,
  WarningCircleIcon,
  type Icon,
} from '@phosphor-icons/react';
import { skipToken, useQuery, type QueryKey } from '@tanstack/react-query';
import type { ComponentType, ReactElement, ReactNode } from 'react';

import { driveLinkOf } from '../files/drives/drive-link';
import { useNearViewport } from '../hooks/use-near-viewport';
import { useLocale, useTranslations } from '../i18n';
import { FileTypeIcon } from '../icons/file-type-icon';
import { AgentInlineMark } from '../internal/components/agent-mark';
import { ConnectorLogo } from '../internal/connector-logo/connector-logo';
import { SolidCheckIcon } from '../internal/icons/solid-check-icon';
import { relativeTime } from '../internal/lib/relative-time';
import { cn } from '../lib/utils';
import { STATUS_TEXT, type StatusTone } from '../primitives/status';
import { useUiViewerId } from '../providers/ui-provider';
import { mapApiReviewItem } from '../workspace/review/map';
import { ROW_STATUS_GLYPH, ROW_TILE, reviewKindLabel, reviewStatusLabel } from '../workspace/review/review-meta';
import { LinkCard, LinkHoverCard, type LinkRecord } from './link-card';
import { WorkLinks, onKortix } from './session-link';

const PAGE = /^(?:\/(?:en|de|es|fr|it|ja|pt|sr|zh))?\/(?:workspaces|projects)\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/(.+?)\/?$/i;
/** An output's own id, or a connector call that waits for an approval. */
const REVIEW_ID = /^(?:call:.+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

export type KortixLinkKind = 'review' | 'drive' | 'connector' | 'agent' | 'goal' | 'task' | 'app';
type Target = { kind: KortixLinkKind; projectId: string; /** What the page shows. A Drive link is read from its address. */ id: string };

/**
 * The thing of a workspace a link opens, or null: another site, or a page that
 * shows a list. A session, a change request and an artifact have links of
 * their own, so `MarkdownLink` asks for those first.
 */
export function parseKortixLink(href: string): Target | null {
  let url: URL;
  let parts: string[];
  let projectId: string;
  try {
    url = new URL(href, 'https://kortix.com');
    const match = onKortix(href, url) ? PAGE.exec(url.pathname) : null;
    if (!match) return null;
    projectId = match[1]!.toLowerCase();
    parts = match[2]!.split('/').map(decodeURIComponent);
  } catch {
    return null;
  }
  const to = (kind: KortixLinkKind, id: string | null | undefined): Target | null => (id ? { kind, projectId, id } : null);
  // Workspace settings, and the two addresses they had before.
  const page = ['settings', 'admin', 'customize'].includes(parts[0]!) ? parts.slice(1) : parts;
  if (page[0] === 'connectors') return to('connector', page.length === 3 ? page[2] : page.length === 1 ? url.searchParams.get('c') : null);
  if (page[0] === 'agents') return to('agent', page.length === 2 ? page[1] : null);
  if (parts[0] === 'agent') return to('agent', parts[1]);
  if (parts[0] === 'goals') return to('goal', parts.length === 2 ? parts[1] : null);
  if (parts.length > 1) return null;
  if (parts[0] === 'tasks') return to('task', url.searchParams.get('task'));
  if (parts[0] === 'apps') return to('app', url.searchParams.get('app'));
  if (parts[0] === 'drive') return to('drive', url.searchParams.get('path') || url.searchParams.get('file') ? href : null);
  const review = parts[0] === 'review' ? url.searchParams.get('id') : null;
  return to('review', review && REVIEW_ID.test(review) ? review : null);
}

/** `lead`: the glyph before the link's words. */
type Read = { failed: boolean; lead: ReactNode; record: LinkRecord | null };
type Reader = (target: Target, near: boolean) => Read;

/** One quiet read: a link nobody may open stays a plain link and raises no error. */
function useRead<T>(queryKey: QueryKey, read: (() => Promise<T>) | null, staleTime = 30_000) {
  return useQuery<T>({ queryKey, queryFn: read ?? skipToken, staleTime, retry: false });
}

function useTime() {
  const locale = useLocale();
  const t = useTranslations('markdownAppLinks');
  return function renderTime(at: string | null | undefined, edited = false) {
    return at ? <time key="at" dateTime={at}>{edited ? t('artifactUpdated', { date: relativeTime(at, locale) }) : relativeTime(at, locale)}</time> : null;
  };
}

function agentFact(name: string) {
  return (
    <span key="agent" className="inline-flex min-w-0 items-center gap-1.5">
      <AgentInlineMark slug={name} known />
      <span className="truncate">{agentDisplayName(name)}</span>
    </span>
  );
}

const stateGlyph = (Glyph: Icon | ComponentType<{ className?: string }>) => <Glyph aria-hidden className="size-3.5 shrink-0" />;

/** Waiting for a person is orange, as in every list. A person's "no" is orange too: red reports a failure. */
const REVIEW_TONE: Record<ReviewItemStatus, StatusTone> = {
  needs_you: 'warning',
  waiting: 'neutral',
  approved: 'success',
  done: 'success',
  changes_requested: 'warning',
  rejected: 'warning',
  dismissed: 'neutral',
  expired: 'neutral',
};

const useReview: Reader = ({ projectId, id }, near) => {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const tRequest = useTranslations('markdownChangeRequestLinks');
  const time = useTime();
  // The entry Review reads (`useReviewItemById`).
  const { data: row, isError } = useRead(
    [...qk.project.reviewItemsScope(projectId), 'item', id],
    near ? async () => (await getReviewItem(projectId, id, { showErrors: false })).review_item : null,
  );
  const item = row ? mapApiReviewItem(row, '') : null;
  const Glyph = ROW_TILE[item?.kind ?? (id.startsWith('call:') ? 'approval' : 'output')].icon;
  const tone = row ? REVIEW_TONE[row.status] : 'neutral';
  const files = item?.kind === 'output' ? (item.detail.work?.files?.length ?? 0) : 0;
  return {
    failed: isError,
    lead: <Glyph className={cn('block size-full', STATUS_TEXT[tone])} />,
    record: row && item
      ? {
          title: item.title,
          reference: reviewKindLabel(item.kind, t),
          description: item.summary === item.title ? null : item.summary,
          facts: [row.agent ? agentFact(row.agent) : null, time(row.created_at), files ? <span key="files">{tRequest('files', { count: files })}</span> : null],
          state: { tone, label: reviewStatusLabel(row.status, t), glyph: stateGlyph(ROW_STATUS_GLYPH[row.status].icon) },
        }
      : null,
  };
};

const useDrive: Reader = ({ projectId, id: href }, near) => {
  const t = useTranslations('markdownAppLinks');
  const time = useTime();
  const viewer = useUiViewerId();
  const drive = useRead(qk.drives.list(viewer, { projectId }), near && viewer ? () => getWorkspaceDrive(projectId, { showErrors: false }) : null);
  const at = drive.data ? driveLinkOf(href, projectId, drive.data.personalFolder) : null;
  const cut = at ? at.path.lastIndexOf('/') : 0;
  const name = at?.path.slice(cut + 1) ?? '';
  // A file is a row of its folder. A folder is known by what it holds.
  const folder = at?.kind === 'file' ? at.path.slice(0, cut) || '/' : at?.path;
  const list = useRead(qk.drives.files(drive.data?.driveId ?? '', folder ?? ''), at && name ? () => listDriveFolder(drive.data!.driveId, folder) : null);
  const entries = list.data?.entries;
  const file = at?.kind === 'file' ? entries?.find((entry) => entry.name === name) : undefined;
  const isFile = new URL(href, 'https://kortix.com').searchParams.has('file');
  const stamps = (file ? [file] : (entries ?? [])).map((entry) => entry.mtime).filter(Boolean);
  const last = stamps.length ? Math.max(...stamps) : 0;
  // The reader's own folder is where they are: its path says nothing.
  const personal = drive.data?.personalFolder;
  const parent = at && (personal && at.path.startsWith(`${personal}/`) ? at.path.slice(personal.length + 1, cut) : at.path.slice(1, cut));
  return {
    failed: !viewer || drive.isError || list.isError || (!!drive.data && !name) || (!!entries && isFile && !file),
    lead: isFile ? <FileTypeIcon name={name || (new URL(href, 'https://kortix.com').searchParams.get('file') ?? '')} className="block size-full" /> : <FolderIcon weight="fill" className="text-muted-foreground block size-full" />,
    record: entries && (!isFile || file)
      ? {
          title: name,
          reference: [t(isFile ? 'cardFile' : 'cardFolder'), parent].filter(Boolean).join(' · '),
          facts: [
            isFile ? <span key="size">{formatFileSize(file!.size)}</span> : <span key="items">{t('items', { count: entries.length })}</span>,
            last ? time(new Date(last < 1e12 ? last * 1000 : last).toISOString(), true) : null,
          ],
        }
      : null,
  };
};

const useConnector: Reader = ({ projectId, id }, near) => {
  const t = useTranslations('markdownAppLinks');
  const tPages = useTranslations('connectorPages');
  const list = useRead(qk.project.connectors(projectId), near ? () => listConnectors(projectId, { includeSchemas: false }) : null);
  const connector = list.data?.connectors.find(({ slug }) => slug === id);
  const tone = connector ? connectorStatusTone(connector) : null;
  return {
    failed: list.isError || (!!list.data && !connector),
    lead: connector ? (
      <ConnectorLogo bare size="xs" className="size-full" source={{ slug: connector.slug, provider: connector.provider, platform: connector.platform, icon: connector.iconUrl }} />
    ) : null,
    record: connector && tone
      ? {
          title: connector.name,
          reference: t('cardConnector'),
          description: tone === 'connected' ? null : connector.state_reason,
          facts: [connector.actions.length ? <span key="tools">{tPages('toolsCount', { count: connector.actions.length })}</span> : null],
          state:
            tone === 'connected'
              ? { tone: 'success', label: tPages('statusConnected'), glyph: stateGlyph(SolidCheckIcon) }
              : tone === 'error'
                ? { tone: 'destructive', label: tPages('statusError'), glyph: stateGlyph(WarningCircleIcon) }
                : { tone: 'warning', label: tPages('statusNeedsAccount'), glyph: stateGlyph(WarningCircleIcon) },
        }
      : null,
  };
};

const useAgent: Reader = ({ projectId, id }, near) => {
  const t = useTranslations('markdownAppLinks');
  const tStatus = useTranslations('botPage.status');
  const { data: bot, isError } = useRead(qk.project.bot(projectId, id), near ? () => getBot(projectId, id, { showErrors: false }) : null);
  const state = bot && bot.status !== 'idle' ? AGENT_STATE[bot.status] : null;
  return {
    failed: isError,
    lead: <AgentInlineMark slug={id} known />,
    record: bot
      ? {
          title: agentDisplayName(id, bot.name),
          reference: t('cardAgent'),
          description: bot.description || bot.current_work?.step,
          state: state && bot.status !== 'idle' ? { tone: state.tone, label: tStatus(bot.status), glyph: stateGlyph(state.icon) } : null,
        }
      : null,
  };
};
const AGENT_STATE = {
  working: { tone: 'info', icon: CircleHalfIcon },
  waiting: { tone: 'warning', icon: WarningCircleIcon },
  archived: { tone: 'neutral', icon: ArchiveIcon },
} as const;

const useGoal: Reader = ({ projectId, id }, near) => {
  const t = useTranslations('markdownAppLinks');
  const tGoals = useTranslations('goals');
  const time = useTime();
  const { data, isError } = useRead(qk.project.goal(projectId, id), near ? () => getWorkspaceGoal(projectId, id, { showErrors: false }) : null);
  const goal = data?.record;
  const paused = !!goal?.paused_at && goal.state !== 'done' && goal.state !== 'stopped';
  const look = goal ? GOAL_STATE[goal.state] : null;
  const met = goal?.criteria.filter((criterion) => criterion.verified || criterion.reported_met).length ?? 0;
  return {
    failed: isError,
    lead: <TargetIcon className="text-muted-foreground block size-full" />,
    record: goal && look
      ? {
          title: goal.title,
          reference: t('cardGoal'),
          description: goal.state === 'waiting_on_user' ? (goal.waiting_on ?? goal.summary) : goal.summary,
          facts: [
            goal.agent ? agentFact(goal.agent) : null,
            goal.criteria.length ? <span key="met">{tGoals('criteriaMet', { met, total: goal.criteria.length })}</span> : time(goal.updated_at, true),
          ],
          state: paused
            ? { tone: 'neutral', label: tGoals('paused'), glyph: stateGlyph(PauseIcon) }
            : { tone: look.tone, label: tGoals(`status.${goal.state}`), glyph: stateGlyph(look.icon) },
        }
      : null,
  };
};
const GOAL_STATE = {
  draft: { tone: 'neutral', icon: CircleDashedIcon },
  active: { tone: 'info', icon: CircleHalfIcon },
  waiting_on_user: { tone: 'warning', icon: WarningCircleIcon },
  verifying: { tone: 'info', icon: CircleHalfIcon },
  done: { tone: 'success', icon: SolidCheckIcon },
  stopped: { tone: 'neutral', icon: ProhibitIcon },
} as const;

const TASK_STATE: Record<BotTaskStatus, { tone: StatusTone; icon: Icon | ComponentType<{ className?: string }> }> = {
  suggested: { tone: 'neutral', icon: CircleDashedIcon },
  needs_you: { tone: 'warning', icon: WarningCircleIcon },
  working: { tone: 'info', icon: CircleHalfIcon },
  scheduled: { tone: 'neutral', icon: ClockIcon },
  failed: { tone: 'destructive', icon: WarningCircleIcon },
  ready_for_review: { tone: 'success', icon: SolidCheckIcon },
  done: { tone: 'success', icon: SolidCheckIcon },
  archived: { tone: 'neutral', icon: ArchiveIcon },
};

const useTask: Reader = ({ projectId, id }, near) => {
  const t = useTranslations('markdownAppLinks');
  const tStatus = useTranslations('botTasks.status');
  const time = useTime();
  const { data: task, isError } = useRead(qk.project.botTask(projectId, id), near ? () => getBotTask(projectId, id, { showErrors: false }) : null);
  const look = task ? TASK_STATE[task.status] : null;
  const Glyph = look?.icon ?? CircleDashedIcon;
  return {
    failed: isError,
    lead: <Glyph className={cn('block size-full', STATUS_TEXT[look?.tone ?? 'neutral'])} />,
    record: task && look
      ? {
          title: task.title,
          reference: t('cardTask'),
          description: task.status === 'working' ? task.current_step : task.summary,
          facts: [agentFact(task.bot_id), time(task.updated_at, true)],
          state: { tone: look.tone, label: tStatus(task.status), glyph: stateGlyph(look.icon) },
        }
      : null,
  };
};

const useApp: Reader = ({ projectId, id }, near) => {
  const t = useTranslations('markdownAppLinks');
  const time = useTime();
  const { data: app, isError } = useRead([...qk.project.apps(projectId), id, 'link'], near ? () => getApp(projectId, id, { showErrors: false }) : null);
  return {
    failed: isError,
    lead: <AppWindowIcon className="text-muted-foreground block size-full" />,
    record: app ? { title: app.name, reference: t('cardApp'), facts: [time(app.updated_at, true)] } : null,
  };
};

type KortixLinkProps = {
  href: string;
  raw: boolean;
  /** `ArtifactLink`'s contract: the label for a bare URL, and the lead glyph or `undefined` for a plain link. */
  children: (label: ReactNode, lead: ReactNode | undefined) => ReactElement;
};

/** A link component for one kind: each kind has its own read, so its hooks never change under it. */
function linkOf(useRecord: Reader) {
  return function RecordLink({ target, raw, children }: Omit<KortixLinkProps, 'href'> & { target: Target }) {
    // The read waits until the link is near the screen. The glyph carries the ref.
    const [nearRef, near] = useNearViewport<Element>();
    const { failed, lead, record } = useRecord(target, near);
    const mark = (
      <span ref={nearRef} className="block size-full">
        {lead}
      </span>
    );
    if (!record) return children(undefined, failed ? undefined : mark);
    return <LinkHoverCard card={<LinkCard {...record} />}>{children(raw ? record.title : undefined, mark)}</LinkHoverCard>;
  };
}

const LINKS = {
  review: linkOf(useReview),
  drive: linkOf(useDrive),
  connector: linkOf(useConnector),
  agent: linkOf(useAgent),
  goal: linkOf(useGoal),
  task: linkOf(useTask),
  app: linkOf(useApp),
} satisfies Record<KortixLinkKind, unknown>;

/**
 * Enrich a chat link to a thing of the workspace without changing where it
 * goes or what a click does: its glyph, its title for a bare address, and a
 * card with what it is. What the reader may not open stays a plain link.
 */
export function KortixLink({ href, raw, children }: KortixLinkProps) {
  const target = parseKortixLink(href)!;
  const Link = LINKS[target.kind];
  return <WorkLinks>{(on) => (on ? <Link target={target} raw={raw}>{children}</Link> : children(undefined, undefined))}</WorkLinks>;
}
