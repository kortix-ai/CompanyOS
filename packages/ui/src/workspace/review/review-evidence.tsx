'use client';

import type { ReviewInboxItem, ReviewInboxPart } from '@kortix/sdk';
import {
  ChatCircleTextIcon, FileTextIcon, FilmStripIcon, GitDiffIcon, GitPullRequestIcon, ImageIcon,
  PlugsConnectedIcon, ShieldCheckIcon, WarningCircleIcon,
} from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { ProjectFilesProvider, useProjectContext } from '../../files/project/context';
import { binaryBlobKeys, useBinaryBlob } from '../../files/project/hooks/use-binary-blob';
import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { Skeleton } from '../../primitives/skeleton';

const icons = {
  image: ImageIcon, capture: ImageIcon, video: FilmStripIcon, diff: GitDiffIcon, kortix_doc: FileTextIcon,
  change_request: GitPullRequestIcon, question: ChatCircleTextIcon, permission: ShieldCheckIcon,
  connector: PlugsConnectedIcon, tool: PlugsConnectedIcon,
};

export function EvidenceIcon({ type }: { type: string }) {
  const Icon = Object.hasOwn(icons, type) ? icons[type as keyof typeof icons] : FileTextIcon;
  return <Icon aria-hidden className="size-4 shrink-0" />;
}

/** Never request media belonging to a row outside the scroll pane. */
export function ReviewVisual({ item }: { item: ReviewInboxItem }) {
  const target = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const part = item.main_visual;
  useEffect(() => {
    if (!target.current || !part.path || !part.ref) return;
    if (typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(target.current);
    return () => observer.disconnect();
  }, [part]);
  return (
    <span ref={target} className="bg-muted text-muted-foreground flex aspect-video h-9 shrink-0 items-center justify-center overflow-hidden rounded-md" aria-hidden>
      {visible && part.path && part.ref ? (
        <ProjectFilesProvider value={{ projectId: item.project_id, ref: part.ref }}>
          <Media key={part.path + part.ref} part={part} thumbnail />
        </ProjectFilesProvider>
      ) : <EvidenceIcon type={item.kind === 'output' ? part.type : item.kind} />}
    </span>
  );
}

function Media({ part, thumbnail = false, onReady }: {
  part: ReviewInboxPart;
  thumbnail?: boolean;
  onReady?: (ready: boolean) => void;
}) {
  const t = useTranslations('hardcodedUi.assignedReview');
  const video = useTranslations('hardcodedUi.componentsFileRenderersVideoRenderer');
  const qc = useQueryClient();
  const ctx = useProjectContext();
  const [failed, setFailed] = useState(false);
  const { blobUrl, error } = useBinaryBlob(part.path ?? null);
  const reject = () => {
    setFailed(true);
    onReady?.(false);
  };
  if (error || failed) return thumbnail
    ? <WarningCircleIcon className="size-4" />
    : (
      <div className="flex flex-col items-center gap-2 py-8">
        <p role="alert" className="text-muted-foreground text-sm">
          {part.type === 'video' ? video('line268JsxTextTheVideoCouldNotBePlayed') : t('unavailable')}
        </p>
        <Button
          variant="outline"
          onClick={() => {
            if (ctx && part.ref && part.path) {
              void qc.resetQueries({ queryKey: binaryBlobKeys.file(ctx.projectId, part.ref, part.path) });
            }
            setFailed(false);
          }}
        >
          {t('retry')}
        </Button>
      </div>
    );
  if (!blobUrl) return <Skeleton className="aspect-video w-full rounded-lg" />;
  const className = thumbnail ? 'size-full object-cover' : 'bg-muted block max-h-[56svh] w-full rounded-lg object-contain';
  return part.type === 'video' ? (
    <video
      src={blobUrl}
      aria-label={part.path}
      muted={thumbnail}
      controls={!thumbnail}
      playsInline
      preload={thumbnail ? 'metadata' : 'auto'}
      className={className}
      onLoadedData={() => onReady?.(true)}
      onError={reject}
    />
  ) : (
    // A protected, local blob URL cannot be optimized by a remote image service.
    // eslint-disable-next-line @next/next/no-img-element
    <img src={blobUrl} alt={thumbnail ? '' : part.path} className={className} onLoad={() => onReady?.(true)} onError={reject} />
  );
}

export function ReviewEvidence({ projectId, part, onReady }: {
  projectId: string;
  part: ReviewInboxPart;
  onReady: (ready: boolean) => void;
}) {
  const t = useTranslations('hardcodedUi.assignedReview');
  const text = part.type === 'diff' ? part.patch : part.type === 'kortix_doc' ? part.text : null;
  useEffect(() => {
    if (text) onReady(true);
  }, [text, onReady]);
  if (part.ref && part.path && ['image', 'video', 'capture'].includes(part.type)) {
    return (
      <ProjectFilesProvider value={{ projectId, ref: part.ref }}>
        <Media part={part} onReady={onReady} />
      </ProjectFilesProvider>
    );
  }
  if (!text) return <p role="alert" className="text-muted-foreground py-8 text-center text-sm">{t('unavailable')}</p>;
  return (
    <pre className={cn(
      'border-border max-h-[56svh] overflow-auto rounded-lg border p-4 text-sm',
      part.type === 'diff' ? 'font-mono' : 'font-sans leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]',
    )}>{text}</pre>
  );
}
