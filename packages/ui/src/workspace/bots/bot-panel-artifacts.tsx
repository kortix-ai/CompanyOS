'use client';

import type { Artifact } from '@kortix/sdk';
import { useArtifacts } from '@kortix/sdk/react';
import { useMemo, useState } from 'react';

import { ArtifactGalleryThumb } from '../../artifacts/artifact-session';
import { useLocale, useTranslations } from '../../i18n';
import { relativeTime } from '../../internal/lib/relative-time';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import { InlineMetaTime } from '../../primitives/inline-meta';
import { artifactKindOf, KIND_GLYPH } from '../../primitives/kind-glyphs';
import { Skeleton } from '../../primitives/skeleton';
import { PanelEmpty } from './bot-panel-empty';
import type { BotChatSessionRef } from './use-bot-browser';

/** Cards shown at first, and added by each Show more: every one draws a live page. */
const PAGE = 8;

/** What one Agent published: its own, or made by a session of the chat. Newest change first (pure). */
export function agentArtifacts(artifacts: readonly Artifact[], agentName: string, sessionIds: ReadonlySet<string>): Artifact[] {
  return artifacts
    .filter((item) => item.agent === agentName || (!!item.created_by_session_id && sessionIds.has(item.created_by_session_id)))
    .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
}

const GRID = 'grid grid-cols-1 gap-x-3 gap-y-5 @xs/artifacts:grid-cols-2 @2xl/artifacts:grid-cols-3';

/**
 * The Artifacts tab: what the Agent published, each with its live first page.
 * A card is a link to the artifact, so the app opens it in this panel's place,
 * as a card in the chat does.
 */
export function BotPanelArtifacts({ projectId, agentName, sessions }: { projectId: string; agentName: string; sessions: readonly BotChatSessionRef[] }) {
  const t = useTranslations('botPage.panel');
  const tPage = useTranslations('botPage');
  const locale = useLocale();
  const [shown, setShown] = useState(PAGE);
  const read = useArtifacts(projectId);
  const artifacts = useMemo(
    () => agentArtifacts(read.data ?? [], agentName, new Set(sessions.map((session) => session.session_id))),
    [read.data, agentName, sessions],
  );
  if (!read.data && read.isError)
    return (
      <ErrorState
        size="sm"
        className="py-12"
        title={t('artifactsFailed')}
        action={
          <Button variant="outline" onClick={() => void read.refetch()}>
            {tPage('tryAgain')}
          </Button>
        }
      />
    );
  if (read.data && artifacts.length === 0) return <PanelEmpty>{t('noArtifacts')}</PanelEmpty>;
  return (
    <div className="@container/artifacts min-h-0 flex-1 overflow-y-auto px-3 pt-2 pb-6">
      <ul aria-label={t('tab.artifacts')} aria-busy={!read.data || undefined} className={GRID}>
        {read.data
          ? artifacts.slice(0, shown).map((item) => {
              const Glyph = KIND_GLYPH[artifactKindOf(item)];
              return (
                <li key={item.artifact_id} className="group/artifact relative min-w-0">
                  <div className="bg-muted relative aspect-[16/10] overflow-hidden rounded-lg border">
                    <ArtifactGalleryThumb url={`/workspaces/${projectId}/artifacts/${item.artifact_id}`} />
                    <span aria-hidden className="duration-fast group-hover/artifact:bg-hover absolute inset-0 transition-colors" />
                  </div>
                  <a
                    href={`/workspaces/${projectId}/artifacts/${item.artifact_id}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="after:focus-visible:ring-ring text-foreground mt-2 flex min-w-0 items-center gap-1.5 text-sm outline-none after:absolute after:inset-0 after:rounded-lg after:focus-visible:ring-2"
                  >
                    <Glyph aria-hidden className="text-muted-foreground size-4 shrink-0" />
                    <span className="truncate">{item.title}</span>
                  </a>
                  <p className="text-muted-foreground pl-5.5 text-xs">
                    <InlineMetaTime date={item.updated_at}>{relativeTime(item.updated_at, locale)}</InlineMetaTime>
                  </p>
                </li>
              );
            })
          : Array.from({ length: 4 }, (_, index) => (
              <li key={index} aria-hidden>
                <Skeleton className="aspect-[16/10] w-full rounded-lg" />
                <Skeleton className="mt-2 h-3.5 w-2/3" />
              </li>
            ))}
      </ul>
      {artifacts.length > shown ? (
        <Button variant="outline" className="mt-5" onClick={() => setShown((count) => count + PAGE)}>
          {t('showMore')}
        </Button>
      ) : null}
    </div>
  );
}
