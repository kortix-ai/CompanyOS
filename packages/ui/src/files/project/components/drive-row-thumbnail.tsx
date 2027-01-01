'use client';

import { PlayIcon } from '@phosphor-icons/react';
import { useState } from 'react';

import { useNearViewport } from '../../../hooks/use-near-viewport';
import { FileTypeIcon, fileTypeKind } from '../../../icons/file-type-icon';
import type { FileNode } from '../../../internal/files/types';
import { cn } from '../../../lib/utils';
import { useFileExplorerSource } from '../explorer-source';
import { getFileCategory } from './file-content-renderer';
import { getFileIcon } from './file-icon';

/** A picture over this size keeps its glyph: a 33px picture is not worth the download. */
const MAX_PICTURE_BYTES = 10 * 1024 * 1024;

/** What a row's thumbnail shows. Only a picture or a video reads the file; every other kind is its glyph. Pure. */
export function rowThumbnailKind(node: Pick<FileNode, 'name' | 'size' | 'listOnly'>): 'picture' | 'video' | 'glyph' {
  if (node.listOnly) return 'glyph';
  const category = getFileCategory(node.name);
  if (category === 'image') return (node.size ?? 0) > MAX_PICTURE_BYTES ? 'glyph' : 'picture';
  return category === 'video' ? 'video' : 'glyph';
}

const MEDIA = 'absolute inset-0 size-full rounded-md object-cover';

/** The start of a file's row: its picture, a frame of its video, or its kind's glyph. The glyph stays until the picture is there. */
export function DriveRowThumbnail({ node, uploading }: { node: FileNode; uploading?: boolean }) {
  const [near, isNear] = useNearViewport<HTMLSpanElement>();
  const [shown, setShown] = useState(false);
  const kind = uploading ? 'glyph' : rowThumbnailKind(node);
  const family = fileTypeKind(node.name);
  return (
    <span ref={near} aria-hidden className="relative flex size-9 shrink-0 items-center justify-center">
      {shown ? null : family === 'code' || family === 'text' ? (
        getFileIcon(node.name, { className: 'text-muted-foreground size-5' })
      ) : (
        <FileTypeIcon name={node.name} className="size-5" />
      )}
      {isNear && kind === 'picture' ? <Picture path={node.path} shown={shown} onShown={setShown} /> : null}
      {isNear && kind === 'video' ? <VideoStill path={node.path} shown={shown} onShown={setShown} /> : null}
      {shown ? <span className="ring-border absolute inset-0 rounded-md ring-1 ring-inset" /> : null}
    </span>
  );
}

interface MediaProps {
  path: string;
  shown: boolean;
  onShown: (shown: boolean) => void;
}

function Picture({ path, shown, onShown }: MediaProps) {
  const { blobUrl } = useFileExplorerSource().useFileViewerSource().useBinaryBlob(path);
  if (!blobUrl) return null;
  return (
    // eslint-disable-next-line @next/next/no-img-element -- a blob URL of the person's own file
    <img src={blobUrl} alt="" draggable={false} onLoad={() => onShown(true)} onError={() => onShown(false)} className={cn(MEDIA, !shown && 'opacity-0')} />
  );
}

const noStream = () => ({ active: false, url: null });

/** A frame a little way in: the first is often black. It reads only that part of the file. */
function VideoStill({ path, shown, onShown }: MediaProps) {
  const source = useFileExplorerSource().useFileViewerSource();
  const { url } = (source.useMediaStream ?? noStream)(path);
  if (!url) return null;
  return (
    <>
      <video
        src={url}
        muted
        playsInline
        preload="metadata"
        tabIndex={-1}
        onLoadedMetadata={({ currentTarget: video }) => {
          video.currentTime = Number.isFinite(video.duration) ? Math.min(3, video.duration / 4) : 0;
        }}
        onSeeked={() => onShown(true)}
        onError={() => onShown(false)}
        className={cn(MEDIA, !shown && 'opacity-0')}
      />
      {/* audit:allow white on a video frame, in both themes */}
      {shown ? <PlayIcon weight="fill" className="relative size-3.5 text-white drop-shadow-sm" /> : null}
    </>
  );
}
