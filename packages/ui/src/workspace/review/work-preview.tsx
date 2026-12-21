'use client';

import type { ApiReviewAnchor, ApiReviewFile } from '@kortix/sdk';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ProjectFilesProvider } from '../../files/project/context';
import { useProjectFileSource } from '../../files/project/file-source';
import { binaryBlobKeys, useBinaryBlob } from '../../files/project/hooks/use-binary-blob';
import { fileContentKeys } from '../../files/project/hooks/use-file-content';
import { FileContentRenderer } from '../../files/viewer/file-content-renderer';
import { FileSourceProvider } from '../../files/viewer/file-source';
import { getFileCategory } from '../../files/viewer/preview-policy';
import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Skeleton } from '../../primitives/skeleton';
import { anchorLabel, useCommentClicks } from './output-comments';

type PreviewStatus = 'loading' | 'ready' | 'error';

interface PreviewProps {
  projectId: string;
  file: ApiReviewFile;
  onStatus?: (status: PreviewStatus) => void;
  onMark?: (anchor: ApiReviewAnchor) => void;
  anchor?: ApiReviewAnchor;
}

export function WorkPreview(props: PreviewProps) {
  return (
    <ProjectFilesProvider value={{ projectId: props.projectId, ref: props.file.ref }}>
      <PreviewBody key={JSON.stringify(props.file)} {...props} />
    </ProjectFilesProvider>
  );
}

function PreviewBody({ projectId, file, onStatus, onMark, anchor }: PreviewProps) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const qc = useQueryClient();
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<PreviewStatus>('loading');
  const kind = getFileCategory(file.path);
  const media = kind === 'video' || kind === 'image' || kind === 'audio';
  const { blobUrl, error } = useBinaryBlob(media ? file.path : null);
  const player = useRef<HTMLMediaElement | null>(null);
  const failed = status === 'error' || Boolean(error);
  useEffect(() => {
    onStatus?.(failed ? 'error' : status);
  }, [status, failed, onStatus]);

  useEffect(() => {
    if (player.current && anchor?.ms != null) {
      player.current.currentTime = anchor.ms / 1000;
      player.current.pause();
    }
  }, [anchor, blobUrl]);

  if (failed) {
    return (
      <div className="bg-muted flex min-h-32 flex-wrap items-center justify-center gap-3 rounded-lg p-4 text-sm">
        <span role="alert">{t('unavailable')}</span>
        <Button
          variant="outline"
          onClick={() => {
            const keys = media ? binaryBlobKeys : fileContentKeys;
            void qc.resetQueries({
              queryKey: keys.file(projectId, file.ref, file.path),
            });
            setAttempt(attempt + 1);
            setStatus('loading');
          }}
        >
          {t('retry')}
        </Button>
      </div>
    );
  }

  if (!media) {
    return <DocumentPreview key={attempt} file={file} onStatus={setStatus} onMark={onMark} />;
  }
  if (!blobUrl) return <Skeleton className="aspect-video w-full rounded-lg" />;

  if (kind === 'image') {
    return (
      <div className="bg-muted flex justify-center rounded-lg">
        <div className="relative max-w-full">
          <img
            key={attempt}
            alt={file.path}
            src={blobUrl}
            className="block max-h-[60svh] max-w-full rounded-lg"
            onLoad={() => setStatus('ready')}
            onError={() => setStatus('error')}
          />
          {onMark && (
            <button
              type="button"
              aria-label={t('pin')}
              className="focus-visible:ring-ring absolute inset-0 cursor-crosshair rounded-lg focus-visible:ring-2"
              onClick={(e) => {
                const bounds = e.currentTarget.getBoundingClientRect();
                if (e.detail === 0) return onMark({ path: file.path });
                onMark({
                  path: file.path,
                  x: (e.clientX - bounds.left) / bounds.width,
                  y: (e.clientY - bounds.top) / bounds.height,
                });
              }}
            />
          )}
          {anchor?.x != null && anchor.y != null && (
            <span
              aria-hidden
              className="bg-foreground ring-background pointer-events-none absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2"
              style={{ left: anchor.x * 100 + '%', top: anchor.y * 100 + '%' }}
            />
          )}
        </div>
      </div>
    );
  }
  const Player = kind === 'video' ? 'video' : 'audio';
  return (
    <Player
      key={attempt}
      controls
      playsInline
      preload="metadata"
      src={blobUrl}
      aria-label={file.path}
      className="bg-muted max-h-[60svh] w-full rounded-lg"
      ref={(node) => {
        player.current = node;
      }}
      onLoadedMetadata={() => setStatus('ready')}
      onError={() => setStatus('error')}
    />
  );
}

function DocumentPreview({
  file,
  onStatus,
  onMark,
}: Pick<PreviewProps, 'file' | 'onStatus' | 'onMark'>) {
  const projectSource = useProjectFileSource();
  const source = useMemo(
    () => ({
      ...projectSource,
      id: 'change-head',
      editablePreview: false,
      save: undefined,
    }),
    [projectSource],
  );
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const t = useTranslations('hardcodedUi.reviewV2.comments');
  useCommentClicks(root, !!onMark, file.path, ({ anchor }) => {
    if (Object.keys(anchor).length)
      onMark?.({
        path: file.path,
        location: anchorLabel(anchor, (key, values) => t(key as never, values as never)),
      });
  });
  return (
    <div
      className="border-border h-[56svh] min-h-56 overflow-hidden rounded-lg border"
      ref={setRoot}
    >
      <FileSourceProvider value={source}>
        <FileContentRenderer
          filePath={file.path}
          readOnly
          showHeader={false}
          onStatusChange={onStatus}
        />
      </FileSourceProvider>
    </div>
  );
}
