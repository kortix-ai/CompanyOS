import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { parseArtifactUrl } from '@kortix/sdk';
import { useArtifacts, useSessionLogOlder, useSessionLogThread } from '@kortix/sdk/react';
import { artifactKindOf } from '../../../primitives/kind-glyphs';
import { samePartsList } from '../../turn/same-parts';
import { deriveIsRunning } from '../easy/easy-panel-logic';
import { chatOlderLoader } from '../../thread/older-history-registry';
import { collectAllToolCalls } from './collect-tool-parts';
import { deriveContext, deriveTurnSources, deriveOutputs, type OutputItem } from './derive-panels';
import { groupSteps } from '@kortix/sdk';
import { latestRunMessages } from './latest-run';
import { sortOutputs } from './output-priority';
import { deriveRunOutcome } from './run-outcome';

/** The previous list while its elements are unchanged, so memos keyed on it hold across a text delta. */
function useSameList<T>(next: T[]): T[] {
  const ref = useRef(next);
  const list = samePartsList(ref.current, next) ? ref.current : next;
  useLayoutEffect(() => {
    ref.current = list;
  });
  return list;
}

/** Pages the panel reads past the first one: 10 × 100 messages. Past that, the panel describes the newest ~1,040. */
const PANEL_HISTORY_PAGE_CAP = 10;

/**
 * The panel describes the whole session, not the chat's loaded window. The first read holds
 * only the newest 40 messages, so a session whose files, apps and sources came earlier drew an
 * empty Outputs/Preview until the chat was scrolled up. This asks the chat to load the older
 * pages of the root thread, one at a time in an idle slot, until none remain or the cap is
 * reached. The chat's own pull holds the reader's scroll position (`older-history-registry.ts`).
 */
function useFullPanelHistory(projectId?: string, projectSessionId?: string) {
  const enabled = !!projectId && !!projectSessionId;
  const { hasOlder } = useSessionLogOlder(
    { projectId: projectId ?? '', sessionId: projectSessionId ?? '' },
    undefined,
    { enabled },
  );
  const [pulled, setPulled] = useState({ key: '', count: 0 });
  const key = `${projectId ?? ''}/${projectSessionId ?? ''}`;
  const count = pulled.key === key ? pulled.count : 0;
  useEffect(() => {
    if (!enabled || !hasOlder || count >= PANEL_HISTORY_PAGE_CAP) return;
    let cancelled = false;
    const run = () => {
      const load = chatOlderLoader(projectSessionId!);
      if (!load) return;
      void load().finally(() => {
        if (!cancelled) setPulled({ key, count: count + 1 });
      });
    };
    if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
      const id = window.requestIdleCallback(run, { timeout: 2000 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback(id);
      };
    }
    const id = setTimeout(run, 200);
    return () => {
      cancelled = true;
      clearTimeout(id);
    };
  }, [enabled, hasOlder, count, key, projectSessionId]);
}

export function usePanelDerivations({ sessionId, projectId, projectSessionId, isSessionBusy }: {
  sessionId: string;
  projectId?: string;
  projectSessionId?: string;
  isSessionBusy: boolean;
}) {
  // The root thread's messages: the `fromV1` live view of the v1 rows while
  // v2 is off, the API's session log on v2. Tool calls and message info only:
  // a streamed text delta replaces its message, never the message's tool-call
  // blocks, so the call lists below keep their identity (`useSameList`), every
  // memo on them holds, and nothing under the provider re-renders per delta.
  const thread = useSessionLogThread(
    {
      projectId: projectId ?? '',
      sessionId: projectSessionId ?? '',
      runtimeSessionId: sessionId,
    },
    undefined,
    { throttleMs: 250 },
  );
  const messages = thread?.messages;
  useFullPanelHistory(projectId, projectSessionId);
  const calls = useSameList(useMemo(() => collectAllToolCalls(messages), [messages]));
  const steps = useMemo(() => groupSteps(calls), [calls]);
  const latestCalls = useSameList(
    useMemo(() => collectAllToolCalls(latestRunMessages(messages)), [messages]),
  );
  const latestIds = useMemo(() => new Set(latestCalls.map((c) => c.call_id)), [latestCalls]);
  const outputs = useMemo(() => deriveOutputs(calls, { latestRun: latestIds }), [calls, latestIds]);
  const context = useMemo(() => deriveContext(calls), [calls]);
  const sources = useMemo(() => deriveTurnSources(calls), [calls]);

  // The latest run's own steps, not the session's — read by `outcome` below (a
  // text-only turn must never inherit a verdict from an old errored run
  // further back in the session).
  const latestSteps = useMemo(() => groupSteps(latestCalls), [latestCalls]);

  // A running app is not "one of" the outputs — it's the thing the user asked
  // for, and a list flattens it into row 13 of 13 under a dozen .tsx files they
  // never wanted. It gets its own card; Outputs keeps the files.
  const apps = useMemo(() => outputs.filter((o) => o.kind === 'app'), [outputs]);
  // Sorted, not filtered: everything the agent produced is still here, but the
  // report leads and the twelve files it took to build the report follow. See
  // `sortOutputs` — chronological order buries the answer under its scaffolding.
  //
  // Fresh-first inside the human ranking: the latest run's deliverables lead,
  // then everything the session has ever produced, each group in sortOutputs
  // order. A returning user sees what's new without losing what's old.
  // The artifacts this session published (Docs, sheets, slides, pages, PDFs) are what the
  // person asked for: they lead the list by kind and title, newest change first. The agent
  // often publishes with the CLI, so no tool call names them; the list is read by session.
  const made = useArtifacts(projectId && projectSessionId ? projectId : null, { session_id: projectSessionId });
  const artifacts = useMemo<OutputItem[]>(
    () =>
      (made.data ?? []).map((a) => ({
        kind: 'artifact',
        callID: `artifact:${a.artifact_id}`,
        name: a.title,
        url: `/workspaces/${a.project_id}/artifacts/${a.artifact_id}`,
        artifactKind: artifactKindOf(a),
        shown: true,
      })),
    [made.data],
  );
  const files = useMemo(() => {
    // A `show`n link to one of them is the same artifact: one row, which keeps its New/Updated badge.
    const freshById = new Map<string, OutputItem['fresh']>();
    const nonApps = outputs.filter((o) => {
      if (o.kind === 'app') return false;
      const ref = o.kind === 'artifact' ? parseArtifactUrl(o.url) : null;
      const id = ref ? `artifact:${ref.artifactId}` : null;
      if (!id || !artifacts.some((a) => a.callID === id)) return true;
      if (o.fresh && freshById.get(id) !== 'updated') freshById.set(id, o.fresh);
      return false;
    });
    return [
      ...artifacts.map((a) => (freshById.has(a.callID) ? { ...a, fresh: freshById.get(a.callID) } : a)),
      ...sortOutputs(nonApps.filter((o) => o.fresh)),
      ...sortOutputs(nonApps.filter((o) => !o.fresh)),
    ];
  }, [outputs, artifacts]);

  // Part-derived alone flickers between tool calls (assistant text streams
  // with no part running/pending) — OR it with the session's own status so
  // Outputs only auto-expands at the real finish. See `deriveIsRunning`.
  const isRunning = deriveIsRunning(
    steps.some((s) => s.status === 'running'),
    isSessionBusy,
  );

  const outcome = useMemo(
    () => deriveRunOutcome(messages, latestSteps[latestSteps.length - 1]?.status),
    [messages, latestSteps],
  );

  return { steps, calls, outputs, context, sources, apps, files, isRunning, outcome };
}
