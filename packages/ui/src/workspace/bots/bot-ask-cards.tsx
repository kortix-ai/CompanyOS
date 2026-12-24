'use client';

import type { BotChat, NeedsYouItem } from '@kortix/sdk';
import { qk, useNeedsYou, useSession, useSessionAsks } from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';

import { useTranslations } from '../../i18n';
import { ProjectScope } from '../../internal/project-scope';
import { InlineMeta } from '../../primitives/inline-meta';
import { UiLink as Link } from '../../providers/ui-provider';
import { sessionAuditKey, useSessionAudit } from '../../session/panel/session-audit-shared';
import type { NeedsInputAsk } from '../../session/prompts/needs-input-status';
import { SessionAccessPrompt } from '../../session/prompts/session-access-prompt';
import { askLeft, followDecision } from './bot-ask-follow';
import { auditMissesApproval, botAskPlan, type BotAskPlan, type BotSessionAsk } from './bot-ask-plan';
import { BotAsks, useBotAsk } from './bot-asks';
import { needsYouHref } from './bot-needs-you-section';

/** What waits on the person for one Agent, sorted by where it is answered (`botAskPlan`). `drawnSessionId`: the chat draws that session's asks itself. */
export function useBotAskPlan(projectId: string, botId: string, workers: BotChat['workers'], drawnSessionId: string | null = null): BotAskPlan {
  const items = useNeedsYou(projectId, { bot: botId }).data?.items;
  const asks = useSessionAsks(projectId).data?.asks;
  const plan = useMemo(
    () =>
      botAskPlan({
        botId,
        items: items ?? [],
        asks,
        roots: new Map((workers ?? []).map((worker) => [worker.session_id, worker.thread_root_id])),
        drawnSessionId,
      }),
    [botId, items, asks, workers, drawnSessionId],
  );
  // The two lists poll apart: an access request the feed names first is read now, once, not on the next poll.
  const queryClient = useQueryClient();
  const asked = useRef(new Set<string>());
  const loaded = asks !== undefined;
  useEffect(() => {
    const fresh = plan.missing.filter((id) => !asked.current.has(id));
    if (!loaded || fresh.length === 0) return;
    for (const id of fresh) asked.current.add(id);
    void queryClient.invalidateQueries({ queryKey: qk.project.asks(projectId) });
  }, [loaded, plan.missing, projectId, queryClient]);
  // An ask that left (decided here or elsewhere) leaves the Agent's row and header counts now too.
  // Only this Agent's asks count, and only against a list that was read: moving between Agents decides nothing.
  const openIds = useMemo(() => items?.map((item) => item.id), [items]);
  const lastOpen = useRef<{ chat: string; ids: readonly string[] } | null>(null);
  const stopFollowing = useRef<(() => void) | null>(null);
  useEffect(() => () => stopFollowing.current?.(), [projectId, botId]);
  useEffect(() => {
    if (!openIds) return;
    const chat = `${projectId}/${botId}`;
    const before = lastOpen.current;
    lastOpen.current = { chat, ids: openIds };
    if (before?.chat !== chat || !askLeft(before.ids, openIds)) return;
    void queryClient.invalidateQueries({ queryKey: qk.project.botLists(projectId) });
    void queryClient.invalidateQueries({ queryKey: [...qk.project.bots(projectId), 'bot'] });
    // The Agent goes on from the decision: its words come with no message from the person before them.
    stopFollowing.current?.();
    stopFollowing.current = followDecision(queryClient, projectId, botId);
  }, [openIds, botId, projectId, queryClient]);
  return plan;
}

/** The status words of an ask that a session's card draws. */
export function askKindOf(item: Pick<NeedsYouItem, 'kind'>): NeedsInputAsk {
  return item.kind === 'permission' || item.kind === 'approval' ? item.kind : 'question';
}

/**
 * What the Agent waits on, at the end of its chat, each with the card the
 * session page and Review draw, answered in place. One card at a time: the
 * next one follows the answer. Only work that needs its own page (a review, a
 * goal) is a link.
 */
export function BotAskCards({ projectId, plan }: { projectId: string; plan: BotAskPlan }) {
  const ask = plan.sessions[0] ?? null;
  return (
    <>
      {ask ? (
        // The approval card reads the session it belongs to from the scope.
        <ProjectScope projectId={projectId} sessionId={ask.sessionId}>
          <SessionAskCard key={ask.sessionId} projectId={projectId} ask={ask} />
        </ProjectScope>
      ) : null}
      {/* Always mounted: it keeps the card in place while its decision runs. */}
      <div className="w-full empty:hidden">
        <SessionAccessPrompt projectId={projectId} asks={ask ? [] : plan.access} />
      </div>
      <AsksOnPages projectId={projectId} items={plan.pages} />
    </>
  );
}

/**
 * The ask of one session. A thread's worker is live, so its answer goes to its
 * runtime. Any other session stays asleep: its ask is parked, and the asks API
 * wakes it with the answer.
 */
function SessionAskCard({ projectId, ask }: { projectId: string; ask: BotSessionAsk }) {
  const session = useSession(projectId, ask.sessionId, { enabled: ask.root !== null });
  const state = useBotAsk(session);
  // A reviewer may decide a connector approval without access to its session: the card has nothing to read, Review has.
  // `poll`: no other part of this page keeps the session's audit fresh.
  const audit = useSessionAudit(projectId, ask.sessionId, { poll: true, silent: true });
  const unreadable = audit.isError && ask.item.kind === 'approval';
  // A session asks more than once: the audit read for its last approval does not hold the next one.
  const queryClient = useQueryClient();
  const missesApproval = auditMissesApproval(ask.item, audit.data?.actions);
  useEffect(() => {
    if (missesApproval) void queryClient.invalidateQueries({ queryKey: sessionAuditKey(projectId, ask.sessionId) });
  }, [missesApproval, ask.item.id, ask.sessionId, projectId, queryClient]);
  if (unreadable) return <AsksOnPages projectId={projectId} items={[ask.item]} />;
  return <BotAsks session={session} ask={state} />;
}

/** One quiet line for what needs its own page: how many, and the first one's page. */
function AsksOnPages({ projectId, items }: { projectId: string; items: readonly NeedsYouItem[] }) {
  const t = useTranslations('botPage');
  const href = items[0] && !items[0].href.startsWith('/bot/') ? needsYouHref(projectId, items[0]) : null;
  if (!href) return null;
  return (
    <InlineMeta>
      <span className="text-pretty">{t('chat.waitsElsewhere', { count: items.length })}</span>
      <Link data-agent-links="waits" href={href} className="text-foreground hover:underline">
        {t('chat.openAsk')}
      </Link>
    </InlineMeta>
  );
}
