'use client';

import { createProjectSession, type ArtifactDetail, type ModelKey, type ProjectSession } from '@kortix/sdk';
import { modelKeyToWire, useProjectSessions, useSession, useWorkspaceSession } from '@kortix/sdk/react';
import { Button } from '@kortix/ui/button';
import { ButtonGroup } from '@kortix/ui/button-group';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import { Hint } from '@kortix/ui/hint';
import { SessionThread, getSessionDisplayTitle, sessionLastActivityAt } from '@kortix/ui/session';
import { buildFileRef } from '@kortix/ui/internal/lib/project-preamble';
import { markSessionOnScreen } from '@kortix/ui/internal/lib/web-notifications';
import { ComposerChatInput } from '@kortix/ui/session/composer/composer-chat-input';
import { SessionActionsMenu, SessionRenameField } from '@kortix/ui/session/actions/session-actions-menu';
import { Skeleton } from '@kortix/ui/skeleton';
import { SplitSheetBody, SplitSheetClose, SplitSheetContent, SplitSheetHeader, SplitSheetTitle } from '@kortix/ui/split-sheet';
import { errorToast } from '@kortix/ui/toast';
import { ArrowSquareOutIcon, ArrowUpIcon, ClockCounterClockwiseIcon, NotePencilIcon, XIcon } from '@phosphor-icons/react';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { useLocale, useTranslations } from '@/i18n/use-translations';

import { artifactKind } from '../apps/apps-library';
import { KIND_GLYPH } from '@kortix/ui/kind-glyphs';
import { relativeTime } from './artifact-meta';

/**
 * The first prompt: the person's words, then the artifact as a `Referenced files` block whose
 * header tells the agent this is the artifact open beside the chat, that the conversation is
 * about it, and how to read it and save a change into it (the `kortix-artifacts` skill). The
 * transcript strips the block (any header text without a `)`) and shows a file chip, so the
 * bubble reads as what they typed. (`initial_context` is not used: pi delivers it inside the
 * visible prompt text.)
 */
function artifactPrompt(a: ArtifactDetail, text: string): string {
  const id = a.artifact_id;
  const header =
    `Referenced files (the user is chatting from the artifact "${a.title.replace(/[()]/g, '')}", open beside this chat; ` +
    `every message here is about it unless they say otherwise. Read it before you answer: ` +
    `\`kortix artifacts pull ${id} ./artifact\`. To change it, edit the pulled file and save it into the same artifact with ` +
    `\`kortix artifacts publish ./artifact/<file> --id ${id} --base-version <entry_version>\`, never a new artifact):`;
  return `${text}\n\n${header}\n${buildFileRef({ path: a.path, name: a.title })}`;
}

/**
 * The label every Ask agent session of an artifact carries: the history lists
 * sessions by it. Hidden from the label badges (`SessionLabelBadges`).
 */
const artifactLabel = (artifactId: string) => `artifact:${artifactId}`;

const storageKey = (artifactId: string) => `kortix:artifact-ask:${artifactId}`;

/** Stored when the person asked for a new chat: the sheet stays on the composer, not on the session that made the artifact. */
const NEW_CHAT = 'new';

/**
 * The chat this artifact's sheet last showed in this tab (a reload shows the same chat): a session id,
 * `NEW_CHAT`, or null when the person never picked one.
 */
function readPick(artifactId: string): string | null {
  try {
    return sessionStorage.getItem(storageKey(artifactId));
  } catch {
    return null;
  }
}

function writePick(artifactId: string, pick: string) {
  try {
    sessionStorage.setItem(storageKey(artifactId), pick);
  } catch {
    // Storage blocked: the chat lasts until the page closes.
  }
}

/** The session that made the artifact, when this viewer can still open it: the sheet's first chat. */
function useMadeInSession(projectId: string, artifact: ArtifactDetail, enabled: boolean) {
  const id = artifact.created_by_session_id ?? undefined;
  const row = useWorkspaceSession(projectId, id, { enabled: enabled && !!id });
  // A 403 or 404 means the session is gone for this viewer, even when an earlier visit's row is
  // still cached (the session row is persisted). Any other failure keeps the row it has.
  const status = (row.error as { status?: number } | null)?.status;
  const gone = status === 403 || status === 404;
  const session: ProjectSession | null =
    row.data && !gone && row.data.can_access !== false && !row.data.deleted_at ? row.data : null;
  // A missing, deleted or private session falls back to a new chat; only the read itself waits.
  return { session, loading: enabled && !!id && row.isLoading };
}

/**
 * "Ask agent" beside an artifact: a split-sheet column with one session's
 * chat. Before the first message it is a composer; the first message starts a
 * session with the artifact as context, and from then on the column is that
 * session's thread (its messages, replies and composer). Render inside the
 * artifact page's `SplitSheet`.
 */
/** While the agent works, the artifact is read this often, so its edits show as they land. */
const AGENT_WORK_POLL_MS = 4_000;

/** A message for the chat from outside it. A new `id` sends again. */
export type AskRequest = { id: number; text: string };

/** The requests this tab already sent, so a remount never sends one twice. */
const sentRequests = new Set<string>();
/** True the first time this request is seen for this artifact. */
function claimRequest(artifactId: string, request: AskRequest | null | undefined): request is AskRequest {
  if (!request) return false;
  const key = `${artifactId}:${request.id}`;
  if (sentRequests.has(key)) return false;
  sentRequests.add(key);
  return true;
}

export function AskAgentSheet({
  projectId,
  artifact,
  request,
  onAsk,
  leading,
  onAgentWork,
}: {
  projectId: string;
  artifact: ArtifactDetail;
  /** Drawn before the chat's name: the sidebar toggle while the chat is the page's first column. */
  leading?: ReactNode;
  /** A change asked from the page ("Describe a change"): sent once per `id`. */
  request?: AskRequest | null;
  /** Ask again with the same words (a failed start's Try again): a fresh request to whichever chat is open. */
  onAsk?: (text: string) => void;
  /** Read the artifact again: the agent may have written it. */
  onAgentWork: () => void;
}) {
  const t = useTranslations('artifacts');
  const [picked, setPicked] = useState<string | null>(() => readPick(artifact.artifact_id));
  // Until the person picks a chat, the sheet opens the session that made the artifact: its chat
  // already holds the work, so asking for a change there keeps one conversation per artifact.
  const madeIn = useMadeInSession(projectId, artifact, true);
  // A pick of the making session that has since gone (deleted, access removed) opens a new chat.
  const pickGone = picked === artifact.created_by_session_id && !madeIn.loading && !madeIn.session;
  const sessionId = picked === NEW_CHAT || pickGone ? null : (picked ?? madeIn.session?.session_id ?? null);
  /** The prompt of the session this sheet just started: shown while its computer boots. */
  const [firstPrompt, setFirstPrompt] = useState<{ sessionId: string; text: string } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const pick = (id: string | null) => {
    setRenaming(false);
    writePick(artifact.artifact_id, id ?? NEW_CHAT);
    setPicked(id ?? NEW_CHAT);
  };

  return (
    // The page background, not the sheet's `bg-surface`: the column reads as part of the artifact page.
    // No open animation: the chat is a column of the page, not a sheet sliding over it.
    <SplitSheetContent aria-label={t('askAgent')} className="bg-background transition-none">
      <SplitSheetHeader
        showCloseButton={false}
        // Beside a doc or a sheet it is the page's header row: the artifact header's height, so the two rules meet.
        className={leading ? 'h-12 items-center py-0 ps-3 pe-2' : 'items-center py-2'}
      >
        <div className="flex min-w-0 items-center gap-1">
          {leading}
          {/* The chat's own name: the session's title once it runs. The artifact's name stays over the artifact. */}
          {/* The chat's own name: the session's title once it runs; Rename edits it in place. */}
          {sessionId && renaming ? (
            <div className="min-w-0 flex-1">
              <SessionRenameField projectId={projectId} sessionId={sessionId} onDone={() => setRenaming(false)} />
            </div>
          ) : (
            <SplitSheetTitle className="min-w-0 flex-1 truncate">
              {sessionId ? <ChatTitle projectId={projectId} sessionId={sessionId} /> : t('askAgent')}
            </SplitSheetTitle>
          )}
          {/* History, the session's menu and Close: one group, one weight. */}
          <ButtonGroup className="shrink-0">
            <AskAgentHistory
              projectId={projectId}
              artifactId={artifact.artifact_id}
              madeIn={madeIn.session}
              current={sessionId}
              onPick={pick}
            />
            {sessionId ? (
              <SessionActionsMenu
                projectId={projectId}
                sessionId={sessionId}
                label={t('actions')}
                onRename={() => setRenaming(true)}
                onDeleted={() => pick(null)}
                leading={
                  <>
                    <DropdownMenuItem asChild>
                      <Link href={`/workspaces/${projectId}/sessions/${sessionId}`}>
                        <ArrowSquareOutIcon />
                        {t('openSession')}
                      </Link>
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => pick(null)}>
                      <NotePencilIcon />
                      {t('newChat')}
                    </DropdownMenuItem>
                  </>
                }
              />
            ) : null}
            {/* Close joins the group, as in every panel toolbar: one radius, one weight. */}
            <Hint label={t('close')} side="bottom">
              <SplitSheetClose asChild>
                <Button size="icon-sm" variant="secondary" aria-label={t('close')}>
                  <XIcon className="size-3.5" />
                </Button>
              </SplitSheetClose>
            </Hint>
          </ButtonGroup>
        </div>
      </SplitSheetHeader>
      {(!picked || picked === artifact.created_by_session_id) && madeIn.loading ? (
        // One short read (the session row): neither the composer nor a thread flashes before it lands.
        <div className="min-h-0 flex-1" aria-busy />
      ) : sessionId ? (
        <AskAgentThread
          key={sessionId}
          projectId={projectId}
          sessionId={sessionId}
          firstPrompt={firstPrompt?.sessionId === sessionId ? firstPrompt.text : undefined}
          request={request}
          artifact={artifact}
          onAgentWork={onAgentWork}
        />
      ) : (
        <AskAgentStart
          projectId={projectId}
          artifact={artifact}
          request={request}
          onAsk={onAsk}
          onStarted={(id, text) => {
            setFirstPrompt({ sessionId: id, text });
            pick(id);
          }}
        />
      )}
    </SplitSheetContent>
  );
}

/** The open chat's name, as the session list shows it (a placeholder until its title lands). */
function ChatTitle({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const { data: session } = useWorkspaceSession(projectId, sessionId);
  return session ? getSessionDisplayTitle(session) : null;
}

function AskAgentThread({
  projectId,
  sessionId,
  firstPrompt,
  request,
  artifact,
  onAgentWork,
}: {
  projectId: string;
  sessionId: string;
  firstPrompt?: string;
  request?: AskRequest | null;
  artifact: ArtifactDetail;
  onAgentWork: () => void;
}) {
  const t = useTranslations('artifacts');
  const session = useSession(projectId, sessionId);
  const artifactId = artifact.artifact_id;
  // A change asked from the page goes into this chat as the next message.
  const send = useRef(session.send);
  useEffect(() => {
    send.current = session.send;
  });
  useEffect(() => {
    if (claimRequest(artifactId, request)) send.current(request.text);
  }, [artifactId, request]);
  // The route names the artifact, not this session.
  useEffect(() => markSessionOnScreen(sessionId), [sessionId]);
  // The artifact is read every few seconds while the agent works, and once when its turn ends.
  const work = useRef(onAgentWork);
  useEffect(() => {
    work.current = onAgentWork;
  });
  const busy = session.isBusy;
  useEffect(() => {
    if (!busy) return;
    const timer = window.setInterval(() => work.current(), AGENT_WORK_POLL_MS);
    return () => {
      window.clearInterval(timer);
      work.current();
    };
  }, [busy]);
  return (
    <SessionThread
      session={session}
      hideHeader
      firstPrompt={firstPrompt}
      density="compact"
      composerPlaceholder={t('askAgentReply')}
      composerTop={<ArtifactTab artifact={artifact} />}
      className="min-h-0 flex-1"
    />
  );
}

/** The artifact's Ask agent sessions, newest first: pick one to open it in the sheet. */
function AskAgentHistory({
  projectId,
  artifactId,
  madeIn,
  current,
  onPick,
}: {
  projectId: string;
  artifactId: string;
  /** The session that made the artifact: always the first chat, so "New chat" never loses the way back. */
  madeIn: ProjectSession | null;
  current: string | null;
  onPick: (sessionId: string) => void;
}) {
  const t = useTranslations('artifacts');
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const history = useProjectSessions(projectId, { labels: [artifactLabel(artifactId)], limit: 20, enabled: open });
  const sessions = madeIn
    ? [madeIn, ...history.sessions.filter((session) => session.session_id !== madeIn.session_id)]
    : history.sessions;
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) return;
        void history.refetch();
      }}
    >
      <Hint label={t('askAgentHistory')} side="bottom">
        <DropdownMenuTrigger asChild>
          <Button size="icon-sm" variant="secondary" aria-label={t('askAgentHistory')}>
            <ClockCounterClockwiseIcon className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end" className="max-h-96 w-72 overflow-y-auto">
        <DropdownMenuLabel>{t('askAgentHistory')}</DropdownMenuLabel>
        {history.isLoading ? (
          <div className="flex flex-col gap-1 p-1">
            <Skeleton className="h-7 w-full" />
            <Skeleton className="h-7 w-full" />
          </div>
        ) : history.isError && sessions.length === 0 ? (
          // A failed read is not an empty history: say so, and offer the read again.
          <div className="flex items-center justify-between gap-2 px-2 py-2">
            <p role="alert" className="text-muted-foreground text-xs">
              {t('askAgentHistoryError')}
            </p>
            <Button size="xs" variant="ghost" onClick={() => void history.refetch()}>
              {t('retry')}
            </Button>
          </div>
        ) : sessions.length === 0 ? (
          <p className="text-muted-foreground px-2 py-3 text-xs">{t('askAgentHistoryEmpty')}</p>
        ) : (
          sessions.map((session) => (
            <DropdownMenuItem key={session.session_id} onSelect={() => onPick(session.session_id)} aria-current={session.session_id === current || undefined}>
              <span className="min-w-0 flex-1 truncate">{getSessionDisplayTitle(session)}</span>
              <span className={`shrink-0 text-xs tabular-nums ${session.session_id === current ? 'text-foreground' : 'text-muted-foreground'}`}>
                {session.session_id === current ? t('viewing') : relativeTime(sessionLastActivityAt(session), locale)}
              </span>
            </DropdownMenuItem>
          ))
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The first message: an empty state that says what happens, then the session
 * composer itself (agent, model, `/` commands) — the same input the thread
 * shows once the session runs. The send starts the session with the artifact
 * as model-only context, so the transcript shows only the person's words.
 */
function AskAgentStart({
  projectId,
  artifact,
  request,
  onAsk,
  onStarted,
}: {
  projectId: string;
  artifact: ArtifactDetail;
  request?: AskRequest | null;
  onAsk?: (text: string) => void;
  onStarted: (sessionId: string, prompt: string) => void;
}) {
  const t = useTranslations('artifacts');
  const [starting, setStarting] = useState(false);
  /** A suggestion picked from the empty state: it fills the composer, the person sends it. */
  const [prefill, setPrefill] = useState<{ text: string; id: number; mode: 'replace' } | undefined>();
  const send = async (text: string, files: unknown[] | undefined, options: { agent?: string; model?: ModelKey }) => {
    const prompt = text.trim();
    if (!prompt) return;
    // One start at a time: a second ask waits for the first chat, then goes to it (Try again).
    if (starting) throw new Error('chat starting');
    // A first prompt is text: the create carries no file parts. Files go in the thread once it runs.
    if (files?.length) {
      errorToast(t('askAgentNoFiles'));
      return;
    }
    setStarting(true);
    try {
      const session = await createProjectSession(projectId, {
        initial_prompt: artifactPrompt(artifact, prompt),
        labels: [artifactLabel(artifact.artifact_id)],
        ...(options.agent ? { agent_name: options.agent } : {}),
        ...(options.model ? { model: modelKeyToWire(options.model) } : {}),
      });
      onStarted(session.session_id, prompt);
    } finally {
      setStarting(false);
    }
  };
  // A change asked from the page starts the chat with it.
  const start = useRef(send);
  const tRef = useRef(t);
  const onAskRef = useRef(onAsk);
  useEffect(() => {
    start.current = send;
    tRef.current = t;
    onAskRef.current = onAsk;
  });
  useEffect(() => {
    if (!request || !claimRequest(artifact.artifact_id, request)) return;
    // A failed start keeps the words: Try again asks once more, to whichever chat is open then.
    const text = request.text;
    const again = onAskRef.current;
    void start.current(text, undefined, {}).catch(() =>
      errorToast(tRef.current('askAgentStartFailed'), again ? { actions: [{ label: tRef.current('retry'), onClick: () => again(text) }] } : undefined),
    );
  }, [artifact.artifact_id, request]);
  return (
    <>
      <SplitSheetBody className="flex">
        <AskAgentEmpty artifact={artifact} disabled={starting} onPick={(text) => setPrefill({ text, id: Date.now(), mode: 'replace' })} />
      </SplitSheetBody>
      <div className="shrink-0">
        <ComposerChatInput
          onSend={send}
          projectId={projectId}
          // A create in flight: spinner in the send slot, input locked; the draft stays until the thread replaces it.
          isSending={starting}
          disabled={starting}
          clearOnSend={false}
          autoFocus
          placeholder={t('askAgentPlaceholder')}
          prefill={prefill}
          cardTab={<ArtifactTab artifact={artifact} />}
          underbarPlacement="below"
          slashMenuPlacement="above"
        />
      </div>
    </>
  );
}

type SuggestionSet = 'doc' | 'sheet' | 'slides' | 'other';
const SUGGESTIONS = ['1', '2', '3'] as const;

/**
 * Before the first message: the artifact's own glyph, one line that says what
 * the chat does, and three changes that fit its kind. A pick fills the
 * composer; nothing starts until the person sends.
 */
function AskAgentEmpty({ artifact, disabled, onPick }: { artifact: ArtifactDetail; disabled: boolean; onPick: (text: string) => void }) {
  const t = useTranslations('artifacts.askStart');
  const kind = artifactKind(artifact);
  const Glyph = KIND_GLYPH[kind];
  const set: SuggestionSet = kind === 'doc' || kind === 'sheet' || kind === 'slides' ? kind : 'other';
  return (
    // Left-aligned on the composer's text edge (`px-4`: within 1px of it); the picks hang out by
    // their padding so their words share it.
    <div className="my-auto flex w-full flex-col items-start gap-5 px-4 py-8">
      <div className="flex flex-col items-start gap-3">
        {/* The sheet starts 2.5 of its 16 units in: pull it back so its edge, not its box, meets the text edge. */}
        <Glyph className="size-9 -translate-x-[15.625%]" />
        <h2 className="text-foreground text-base font-medium text-balance">{t('title')}</h2>
      </div>
      <ul className="-mx-3 flex w-[calc(100%+1.5rem)] max-w-md flex-col gap-1" aria-label={t('suggestions')}>
        {SUGGESTIONS.map((n) => {
          const text = t(`${set}${n}`);
          return (
            <li key={n}>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onPick(text)}
                className="group/pick text-muted-foreground hover:text-foreground hover:bg-accent/60 focus-visible:ring-ring/50 flex w-full items-center gap-3 rounded-md px-3 py-2 text-left text-sm transition-colors outline-none focus-visible:ring-[3px] disabled:pointer-events-none disabled:opacity-50"
              >
                <span className="min-w-0 flex-1">{text}</span>
                <ArrowUpIcon aria-hidden className="size-3.5 shrink-0 opacity-0 transition-opacity group-hover/pick:opacity-100 group-focus-visible/pick:opacity-100" />
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * The artifact this chat edits, as a tab joined to the composer card's top edge (`cardTab`).
 *
 * Every line is a border of the same token, and every join is a box edge, so each line snaps to
 * the same device pixels in every engine and zoom. The tab is in flow directly above the card:
 * its bottom edge is the card's top edge. Its `::after` is one border-width of background on the
 * card's top border, between the tab's sides. Hidden while a grey layer (a queued message, the
 * waking notice) sits between it and the card.
 */
function ArtifactTab({ artifact }: { artifact: ArtifactDetail }) {
  const Glyph = KIND_GLYPH[artifactKind(artifact)];
  return (
    <div
      data-composer-tab
      className="relative z-20 flex [[data-smooth-height]:has([data-composer-stack]>:not(:empty))~*>&]:hidden"
    >
      <span className="bg-background text-foreground after:border-t-background relative flex max-w-[calc(100%-1rem)] min-w-0 items-center gap-1.5 rounded-t-lg border border-b-0 px-2.5 py-1 text-xs after:absolute after:inset-x-0 after:top-full after:box-content after:h-0 after:border-t">
        <Glyph className="size-3.5" />
        <span className="truncate">{artifact.title}</span>
        <TabFoot />
      </span>
    </div>
  );
}

/**
 * The tab's foot: a concave quarter circle from the tab's right border into the card's top border.
 *
 * The arc is the bottom-left border of a `rounded-bl-full` square. `left-full` puts the square's
 * left border on the tab's right border; its bottom border lands on the card's top border (the
 * square ends one border-width below the tab). So the arc starts and ends exactly on both lines.
 * The background square under it erases the two borders inside the curve.
 */
function TabFoot() {
  return (
    <span aria-hidden className="bg-background pointer-events-none absolute top-full left-full -mt-2.5">
      <span className="border-border box-content block size-2.5 rounded-bl-full border-b border-l" />
    </span>
  );
}
