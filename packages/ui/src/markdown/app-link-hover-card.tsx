'use client';

import type { LinkDetails } from '@kortix/sdk';
import { QueryClientContext } from '@tanstack/react-query';
import { useContext, type ReactElement, type ReactNode } from 'react';

import { useLocale, useTranslations } from '../i18n';
import { relativeTime } from '../internal/lib/relative-time';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../primitives/hover-card';
import { InlineMeta } from '../primitives/inline-meta';
import { SkeletonText } from '../primitives/skeleton';
import { DiffStat, StatusBadge } from '../primitives/status';
import { UserAvatar } from '../primitives/user-avatar';
import { useSessionIds } from '../providers/session-ids';
import { linkStateLook, useLinkDetails } from './app-link-details';
import type { AppLink } from './app-links';

/** The `markdownAppLinks` key that names each kind. */
const KIND_KEY = {
  pullRequest: 'cardPullRequest',
  issue: 'cardIssue',
  commit: 'cardCommit',
  linearIssue: 'cardLinearIssue',
  githubUser: 'cardGithubUser',
  githubRepo: 'cardGithubRepo',
  slackMessage: 'slackMessage',
  slackConversation: 'slackConversation',
  figmaDesign: 'figmaDesign',
  figjamBoard: 'figjamBoard',
  figmaSlides: 'figmaSlides',
  notionPage: 'notionPage',
  googleDoc: 'googleDoc',
  googleSheet: 'googleSheet',
  googleSlides: 'googleSlides',
  googleFile: 'googleFile',
  googleFolder: 'googleFolder',
} as const satisfies Record<AppLink['kind'], string>;

const STATE_KEY = {
  open: 'stateOpen',
  draft: 'stateDraft',
  merged: 'stateMerged',
  closed: 'stateClosed',
  triage: 'stateOpen',
  backlog: 'stateOpen',
  unstarted: 'stateOpen',
  started: 'stateOpen',
  completed: 'stateCompleted',
  canceled: 'stateCanceled',
} as const;

/** The apps whose records the API reads. A Figma link says its file's name itself. */
const READS = { github: 'GitHub', linear: 'Linear', notion: 'Notion', google: 'Google', slack: 'Slack' } as const;
const readsApp = (app: AppLink['app']): app is keyof typeof READS => app in READS;

/** The record's own address in its app: `example/project #8`, `ENG-42`. */
function referenceOf(link: AppLink): string | null {
  const repo = link.owner && link.repo ? `${link.owner}/${link.repo}` : null;
  const identifier = link.number ? `#${link.number}` : link.name;
  return [repo, identifier].filter(Boolean).join(' ') || null;
}

/** GitHub and Linear name a record by a code (`#8`, `ENG-42`), and it has a state. */
const isCode = (link: AppLink) => link.app === 'github' || link.app === 'linear';

/**
 * Hover or focus an app link in agent prose, see what it points at: the title
 * first, then where it is, who and how much, and its state. Information only:
 * the link itself opens the page, and a card that closes on Tab cannot hold
 * controls.
 *
 * GitHub, Linear, Notion, Google and Slack links read their record through the
 * API. Without a workspace, or when the reader may not read it, the card says
 * what the URL itself says, and a URL that says nothing says how to see more.
 * A link whose URL says no more than its label has no card when nothing reads it.
 *
 * `children` is the link's own `<a>`. The trigger merges into it, so its
 * href, target, rel and click handler stay as they are. The card mounts only
 * while open, so server markup holds the anchor alone.
 */
export function AppLinkHoverCard({
  href,
  link,
  labelled,
  children,
}: {
  href: string;
  link: AppLink;
  /** The link shows the writer's own words, not the name `appLink` gives it. */
  labelled: boolean;
  children: ReactElement;
}) {
  const { projectId } = useSessionIds();
  const client = useContext(QueryClientContext);
  const reads = !!client && !!projectId && readsApp(link.app);
  const says = !!referenceOf(link) && (labelled || !!link.title || !!link.repo);
  if (!reads && !says) return children;
  return (
    <HoverCard openDelay={300} closeDelay={100}>
      <HoverCardTrigger asChild>{children}</HoverCardTrigger>
      <HoverCardContent side="bottom" align="start" sideOffset={6} animated={false} className="w-fit max-w-[min(24rem,calc(100vw-2rem))] text-xs">
        {reads ? <RecordCard href={href} link={link} /> : <AddressCard link={link} />}
      </HoverCardContent>
    </HoverCard>
  );
}

function RecordCard({ href, link }: { href: string; link: AppLink }) {
  const { details, pending } = useLinkDetails(href, 'viewer');
  if (details) return <DetailsCard link={link} details={details} />;
  return pending ? <LoadingCard link={link} /> : <AddressCard link={link} />;
}

function Title({ children }: { children: ReactNode }) {
  return <p className="text-foreground line-clamp-3 text-sm font-medium text-pretty break-words">{children}</p>;
}

function Reference({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground mt-0.5 truncate tabular-nums">{children}</p>;
}

/** What the URL itself says: a title when it holds one, else the address, and the kind of thing it is. */
function AddressCard({ link }: { link: AppLink }) {
  const t = useTranslations('markdownAppLinks');
  const kind = t(KIND_KEY[link.kind]);
  return (
    <div>
      <Title>{link.title ?? referenceOf(link) ?? kind}</Title>
      {referenceOf(link) || !readsApp(link.app) ? (
        <Reference>{link.title ? `${kind} ${link.name}` : kind}</Reference>
      ) : (
        <p className="text-muted-foreground mt-0.5 text-pretty">{t('cardConnect', { app: READS[link.app] })}</p>
      )}
    </div>
  );
}

/** The loaded card's lines, so the card keeps its height. The address is known before the read. */
function LoadingCard({ link }: { link: AppLink }) {
  const t = useTranslations('markdownAppLinks');
  return (
    <div aria-busy className="w-72">
      <SkeletonText className="text-sm" barClassName="w-4/5" />
      <Reference>{(isCode(link) && referenceOf(link)) || t(KIND_KEY[link.kind])}</Reference>
      <SkeletonText className="mt-3 h-5" barClassName="w-1/2" />
      {isCode(link) ? <SkeletonText className="mt-3 h-6" barClassName="w-16" /> : null}
    </div>
  );
}

function DetailsCard({ link, details }: { link: AppLink; details: LinkDetails }) {
  const t = useTranslations('markdownAppLinks');
  const tRequest = useTranslations('markdownChangeRequestLinks');
  const locale = useLocale();
  const { state } = details;
  const look = linkStateLook(details);
  const coded = isCode(link) && details.kind !== 'repository' && details.kind !== 'account';
  const reference = coded ? referenceOf(link) : [t(KIND_KEY[link.kind]), details.place].filter(Boolean).join(' · ');
  const who = details.kind === 'linear_issue' ? details.assignee : details.author;
  // A page and a file are known by their last change, everything else by when it happened.
  const edited = details.kind === 'notion_page' || details.kind === 'google_file' ? details.updated_at : null;
  const at = edited ?? details.closed_at ?? details.created_at;
  const facts = [
    who ? (
      <span key="who" className="inline-flex min-w-0 items-center gap-1.5">
        <UserAvatar size="xs" email={who.name} name={who.name} avatarUrl={who.avatar_url} />
        <span className="truncate">{who.name}</span>
      </span>
    ) : null,
    at ? <time key="at" dateTime={at}>{edited ? t('artifactUpdated', { date: relativeTime(at, locale) }) : relativeTime(at, locale)}</time> : null,
    details.additions || details.deletions ? (
      <DiffStat key="size" additions={details.additions ?? undefined} deletions={details.deletions ?? undefined} />
    ) : null,
    details.changed_files ? <span key="files">{tRequest('files', { count: details.changed_files })}</span> : null,
    details.language ? <span key="language">{details.language}</span> : null,
    details.stars ? (
      <span key="stars">
        {t('stars', {
          count: details.stars,
          shown: new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(details.stars),
        })}
      </span>
    ) : null,
  ].filter(Boolean);
  return (
    <div>
      <Title>{details.title}</Title>
      <Reference>{reference}</Reference>
      {details.description ? <p className="text-muted-foreground mt-2 line-clamp-3 text-pretty break-words">{details.description}</p> : null}
      {facts.length ? <InlineMeta className="mt-3 gap-y-1 tabular-nums">{facts}</InlineMeta> : null}
      {state && look ? (
        <StatusBadge tone={look.tone} className={look.tone === 'neutral' ? 'bg-muted mt-3' : 'mt-3'}>
          <look.icon aria-hidden className="size-3.5 shrink-0" />
          {state.name ?? t(STATE_KEY[state.type])}
        </StatusBadge>
      ) : null}
    </div>
  );
}
