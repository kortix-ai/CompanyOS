'use client';
import { SessionDotMatrix } from '../../../primitives/dot-matrix/session-dot-matrix';
import { TextShimmer } from '../../../primitives/text-shimmer';
import { useSharedImage } from '../../../files/runtime/hooks/use-shared-image';
import { useFilePreview } from '../../../internal/stores/file-preview-store';
import { ImageFrame, ImageUnavailable } from '../../../files/renderers/image-frame';
import { useElementWidth } from '../../../files/renderers/shared/document-viewer-sidebar';
import { Button } from '../../../primitives/button';
import { useLatestRef } from '../../composer/hooks/use-latest-ref';
import { galleryBoxes, tileRatio } from '../../media/gallery-rows';
import { ChatGptConnectionSlot } from '../../models/chatgpt-connection-button';
import { useModelConnectionGate } from '../../models/use-model-connection-gate';
import { workspaceFileSource } from '../../../files/runtime/file-source';
import { NO_OWNER, useSessionFileSource } from '../../../files/runtime/session-file-source';
import { MediaViewer, type MediaSource, type MediaViewerItem } from '../../media/media-viewer';
import { sessionPersonalUser } from '../../overrides/provider-pool-draft';
import { useSessionIds } from '../../../providers/session-ids';
import { useUiViewerId } from '../../../providers/ui-provider';
import {
  ImageGenRunsContext,
  InTranscriptTurnContext,
  isLocalSandboxFilePath,
  ReadOnlySessionContext,
  TurnLiveContext,
  useToolNavigation,
} from '../shared/infrastructure';
import { ToolRegistry } from '../shared/registry';
import { namedVolumePath } from '../../../internal/files/session-workspace-volume';
import { cn } from '../../../lib/utils';
import { PROVIDER_LABELS } from '../../../internal/lib/provider-branding';
import type { ToolProps } from '../shared/types';
import { useLocale, useTranslations } from '../../../i18n';
import {
  formatImageGenElapsed,
  imageGenGrid,
  type ImageGenGridTile,
  imageGenRetryDelay,
  imageGenView,
  type ImageGenView,
  sessionLogOpenCall,
} from '@kortix/sdk';
import { type FlatModel, useProjectSession } from '@kortix/sdk/react';
import { ArrowsOutSimpleIcon } from '@phosphor-icons/react';
import { type ReactNode, useContext, useEffect, useMemo, useState } from 'react';

/** The one busy signal over the flat frame. Elapsed time counts from the call's start, so a reload keeps it. */
function BusyLabel({ seed, label, startedAt }: { seed: string; label: string; startedAt?: number | null }) {
  const [mountedAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  const timed = startedAt !== undefined;
  useEffect(() => {
    if (!timed) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [timed]);
  return (
    <span className="text-muted-foreground flex flex-wrap items-center justify-center gap-2 text-xs">
      <SessionDotMatrix sessionId={seed} size={14} className="shrink-0" />
      <TextShimmer duration={1} spread={2} className="text-xs">
        {label}
      </TextShimmer>
      {timed ? <span className="tabular-nums">{formatImageGenElapsed(now - (startedAt ?? mountedAt))}</span> : null}
    </span>
  );
}

const retryRtfFormatters = new Map<string, Intl.RelativeTimeFormat>();
function getRetryRtf(locale: string): Intl.RelativeTimeFormat {
  let formatter = retryRtfFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'always' });
    retryRtfFormatters.set(locale, formatter);
  }
  return formatter;
}

/** "Try again in 2 hours." in the viewer's language. */
function useRetryLine(seconds: number | undefined): string | null {
  const t = useTranslations('imageGen');
  const locale = useLocale();
  if (seconds === undefined) return null;
  const { value, unit } = imageGenRetryDelay(seconds);
  // The Serbian catalog is Latin; Intl's `sr` is Cyrillic.
  const when = getRetryRtf(locale === 'sr' ? 'sr-Latn' : locale).format(value, unit);
  return t('retry', { when });
}

/** Stable empty list, as `ModelConnectionBar` passes: the card needs only the routing. */
const NO_MODELS: FlatModel[] = [];

/**
 * Opens the project's model settings on Providers: the model picker's connect
 * action (`useModelConnectionGate`). Shown only to a viewer who can change the
 * project's models (`project.model.write`), in a session private to them;
 * hidden outside a project or without the host's provider modal.
 */
function ConnectModelAction({ provider }: { provider?: string }) {
  const t = useTranslations('sessionUi.modelGate');
  const tProvider = useTranslations('pooledSecrets');
  const { canConnectProvider, canWriteProviders, openConnectProvider, modal } = useModelConnectionGate(NO_MODELS);
  const { projectId, sessionId } = useSessionIds();
  const viewerId = useUiViewerId();
  const session = useProjectSession(projectId ?? '', sessionId ?? '', { enabled: !!projectId && !!sessionId });
  const ownSession = !!viewerId && sessionPersonalUser(session.data) === viewerId;
  if (!canConnectProvider || !canWriteProviders || !ownSession) return null;
  return (
    <>
      {modal}
      <Button variant="outline" className="mt-1" onClick={() => openConnectProvider('providers', provider)}>
        {provider ? tProvider('openProviderInModels', { provider: PROVIDER_LABELS[provider] ?? provider }) : t('connectModel')}
      </Button>
    </>
  );
}

/**
 * The fix for a failure a connection can repair, as the session error banner
 * routes it: the member's own ChatGPT login (`ChatGptConnectionSlot`, which
 * applies `chatGptActionApplies`) when ChatGPT (`openai-codex`) is the provider
 * that failed with `provider_not_connected` or `provider_reauth_required`; the
 * project's model settings for any other provider and for
 * `image_model_unavailable` (R37). None in a read-only view.
 */
function ConnectAction({ code, provider }: { code?: string; provider?: string }) {
  const readOnly = useContext(ReadOnlySessionContext);
  if (readOnly) return null;
  if (provider === 'openai-codex' && code === 'provider_not_connected') return <ChatGptConnectionSlot action="connect" className="mt-1" />;
  if (provider === 'openai-codex' && code === 'provider_reauth_required') return <ChatGptConnectionSlot action="reconnect" className="mt-1" />;
  return <ConnectModelAction provider={code === 'image_model_unavailable' ? undefined : provider} />;
}

type ImageGenImage = ImageGenView['images'][number];

/** A failure in a quiet plate: the message, the suggestion, the retry wait and `action`. No error reads "Stopped". */
function FailureNote({ error, action, fill = false }: { error: ImageGenView['error']; action?: ReactNode; fill?: boolean }) {
  const t = useTranslations('imageGen');
  const retryLine = useRetryLine(error?.retryAfterSeconds);
  return (
    <div
      className={cn(
        'bg-muted flex flex-col items-start gap-1 rounded-lg px-3 py-2.5 text-xs',
        // In a tile: the slot's box, scrolling a long message inside it.
        fill && 'h-full overflow-y-auto',
      )}
    >
      {error ? (
        <>
          <span className="text-foreground">{error.message || t('failed')}</span>
          {error.suggestion ? <span className="text-muted-foreground">{error.suggestion}</span> : null}
          {retryLine ? <span className="text-muted-foreground">{retryLine}</span> : null}
          {action}
        </>
      ) : (
        <span className="text-muted-foreground">{t('stopped')}</span>
      )}
    </div>
  );
}

/** The image's file, when the file API can read its path. */
const filePathOf = (image: ImageGenImage) => (image.imagePath && isLocalSandboxFilePath(image.imagePath) ? image.imagePath : null);

/**
 * One image, from its generating frame to the file. `busy` is what the frame
 * shows while it generates (the busy line, or the glyph alone in a tile); a
 * frame whose file is still on the way says "Loading image". `fill`: a tile
 * of several, which fills the box its row gives it in the image's own shape.
 * The frame shows no prompt and no toolbar: the whole frame opens the image
 * full screen, uncropped.
 */
function ImageGenFrame({
  image,
  onOpen,
  seed,
  busy,
  fill,
  onRatio,
}: {
  image: ImageGenImage;
  /** Opens the full view of every image of the run, at this one. */
  onOpen: () => void;
  seed: string;
  busy: ReactNode;
  fill: boolean;
  /** Reports the shape of the image once it is known (`"<w> / <h>"`), so its row holds it whole. */
  onRatio?: (ratio: string) => void;
}) {
  const t = useTranslations('imageGen');
  const { owner } = useFilePreview();
  const filePath = filePathOf(image);
  // The page's shared image store: the viewer and a `show` of the same bytes draw this URL too (R38).
  // A sandbox still starting (a waking 503, a runtime URL not pinned yet) is a
  // wait, not a failure: the store reports it as loading and the read keeps
  // polling, so the image lands once the box is up. An embedded child's tile
  // reads its own session's computer, never the active one at the same path.
  const { url: blobUrl, error: blobError, retry, naturalRatio, onNaturalSize } = useSharedImage(filePath, image.sha256, { owner });
  // Another surface measured these bytes already: the tile starts at their shape.
  const reportRatio = useLatestRef(onRatio);
  useEffect(() => {
    if (naturalRatio) reportRatio.current?.(naturalRatio);
  }, [naturalRatio, reportRatio]);

  if (image.phase === 'failed' || image.phase === 'stopped') return <FailureNote error={image.error} fill={fill} />;
  if (image.imagePath && !filePath && !image.directUrl) {
    // A path the file API cannot read: name it, as the old card did, instead of loading forever.
    return (
      <div className={cn('bg-muted text-muted-foreground rounded-lg px-3 py-2.5 font-mono text-xs break-all', fill && 'h-full overflow-y-auto')}>
        {image.imagePath}
      </div>
    );
  }
  const generating = image.phase === 'generating';
  const src = generating ? null : (image.directUrl ?? blobUrl);
  const openFullScreen = generating ? undefined : onOpen;
  return (
    <ImageFrame
      className="group"
      aspectRatio={image.aspectRatio}
      fill={fill}
      maxHeight={fill ? undefined : IMAGE_MAX_HEIGHT}
      openLabel={image.prompt ? t('openFullScreenPrompt', { prompt: image.prompt }) : t('openFullScreen')}
      src={src}
      alt={image.prompt || t('generating')}
      path={filePath}
      pending={generating || (!src && !blobError)}
      label={
        generating ? (
          busy
        ) : blobError ? (
          <ImageUnavailable onRetry={retry} />
        ) : !src ? (
          <BusyLabel seed={seed} label={t('loading')} />
        ) : null
      }
      onOpen={openFullScreen}
      naturalRatio={naturalRatio}
      onNaturalSize={(width, height) => {
        onNaturalSize(width, height);
        onRatio?.(`${width} / ${height}`);
      }}
    >
      {src && openFullScreen ? (
        // The one hint that the image opens full screen, on hover only; the whole frame is the button.
        // A child of the frame: a tall image narrows the frame, and the hint stays on its corner.
        <span
          data-image-gen-expand=""
          aria-hidden="true"
          className="bg-popover text-foreground pointer-events-none absolute top-1.5 right-1.5 flex size-6 items-center justify-center rounded-lg opacity-0 shadow-xs transition-opacity duration-fast group-focus-within:opacity-100 group-hover:opacity-100"
        >
          <ArrowsOutSimpleIcon className="size-3.5" />
        </span>
      ) : null}
    </ImageFrame>
  );
}

/**
 * The tallest a lone image may be (R33). The box narrows to
 * keep its ratio, so it never crops more and never letterboxes.
 */
const IMAGE_MAX_HEIGHT = '60vh';

/** `'3 / 2'` → `1.5`; anything unreadable → `1`. */
function ratioValue(ratio: string): number {
  const [w, h] = ratio.split('/').map((part) => Number(part.trim()));
  return w && h ? w / h : 1;
}

/** The height a row of generated images aims for, in px: they are what was asked for, so they stand larger than attached files. */
const ROW_HEIGHT = 300;
/** The width before the first measure: a chat column on a laptop. */
const USUAL_WIDTH = 560;

/** Several images in rows, each whole and in its own shape. Placed by hand, not in row elements: a tile that changes rows keeps its loaded image. */
function ImageRows({ tiles }: { tiles: readonly { key: string; ratio: number; frame: ReactNode }[] }) {
  const [boxRef, width] = useElementWidth<HTMLDivElement>();
  const { boxes, height } = galleryBoxes(tiles.map((tile) => tile.ratio), width || USUAL_WIDTH, ROW_HEIGHT);
  return (
    <div ref={boxRef} data-image-gen-rows={tiles.length} className="relative w-full" style={{ height }}>
      {tiles.map((tile, i) => (
        <div key={tile.key} data-image-gen-tile={i} className="absolute" style={boxes[i]}>
          {tile.frame}
        </div>
      ))}
    </div>
  );
}

/** Ignore the model so a successful provider switch can resolve the same image request. */
function imageRequestSettings(input: unknown, view: ImageGenView): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const refs = 'reference_images' in input ? input.reference_images : undefined;
  const references = Array.isArray(refs) && refs.length > 0 && refs.every((ref) => typeof ref === 'string') ? refs.map(namedVolumePath) : null;
  if (view.action === 'edit' && !references) return undefined;
  const quality = 'quality' in input && typeof input.quality === 'string' ? input.quality : 'auto';
  const transparent = 'transparent_background' in input && input.transparent_background === true;
  const size = ('aspect_ratio' in input && input.aspect_ratio) || ('size' in input && input.size);
  return JSON.stringify([view.action, references, typeof size === 'string' && size !== 'auto' ? view.aspectRatio : 'auto', quality, transparent]);
}

/** The address the full view draws: the page's shared image, so it shows at once. */
function GeneratedImage({ path, sha256, children }: { path: string; sha256?: string; children: (source: MediaSource) => ReactNode }) {
  const { owner } = useFilePreview();
  const { url, error } = useSharedImage(path, sha256, { owner });
  return children({ src: url, failed: !!error });
}

/** The full view of a run's images, in order: each can be copied, saved and opened beside the chat with its prompt. */
function GeneratedImageViewer({ tiles, openKey, onOpenKeyChange }: {
  tiles: readonly { image: ImageGenImage; model: string | null }[];
  openKey: string | null;
  onOpenKeyChange: (key: string | null) => void;
}) {
  const t = useTranslations('mediaViewer');
  const { openInPanel, embedded, owner } = useFilePreview();
  const { enabled: navigationEnabled } = useToolNavigation();
  const ownerSource = useSessionFileSource(owner ?? NO_OWNER, 'skip');
  const source = owner ? ownerSource : workspaceFileSource;
  const seen = new Set<string>();
  const items = tiles.flatMap(({ image, model }): MediaViewerItem[] => {
    const key = imageKey(image);
    // A file written twice in one run is one image.
    if (!key || seen.has(key)) return [];
    seen.add(key);
    const path = filePathOf(image);
    const { directUrl, sha256, prompt } = image;
    const name = path?.split('/').pop() || t('title');
    return [{
      key,
      name,
      kind: 'image',
      source: directUrl || !path ? { src: directUrl } : (draw) => <GeneratedImage key={key} path={path} sha256={sha256}>{draw}</GeneratedImage>,
      ...(path && {
        path,
        onDownload: () => source.download(path, name),
        ...((navigationEnabled || embedded) && {
          onOpenInPanel: () => openInPanel(path, undefined, prompt ? { text: prompt, model, ...(sha256 && { sha256 }) } : undefined),
        }),
      }),
    }];
  });
  return <MediaViewer items={items} openKey={openKey} onOpenKeyChange={onOpenKeyChange} />;
}

/** Names a delivered image in the full view; null while there is nothing to draw. */
const imageKey = (image: ImageGenImage) => (image.phase === 'ready' ? (filePathOf(image) ?? image.directUrl) : null);

export function ImageGenTool({ call }: ToolProps) {
  const t = useTranslations('imageGen');
  // In a transcript turn, the turn says whether an open call still runs.
  const live = useContext(TurnLiveContext);
  const inTurn = useContext(InTranscriptTurnContext);
  // Consecutive image_gen calls of a turn draw as one grid, here, at the first (R38).
  const run = useContext(ImageGenRunsContext).get(call.id);
  /** The image the full view shows; null: closed. */
  const [openKey, setOpenKey] = useState<string | null>(null);
  const { views, callIds, slots } = useMemo(() => {
    const calls = run ? run.map(sessionLogOpenCall) : [call];
    const delivered = new Map<string, number>();
    const current = calls.slice().reverse().flatMap((one) => {
      const view = imageGenView(one, inTurn ? live : undefined);
      const unchanged = { id: one.call_id, view, slots: view.images.map((_, i) => i) };
      const settings = imageRequestSettings(one.input, view);
      if (settings === undefined) return [unchanged];

      // A newer delivery can clear an older failure, not another slot in the same batch.
      const matched = new Map<string, number>();
      const superseded = (prompt: string) => {
        // The image tool trims inputs before making requests and writing results.
        const trimmed = prompt.trim();
        if (!trimmed) return false;
        const seen = (matched.get(trimmed) ?? 0) + 1;
        matched.set(trimmed, seen);
        return seen <= (delivered.get(`${settings}:${trimmed}`) ?? 0);
      };
      if (view.phase === 'failed' && view.prompts.length && !view.error?.limit) {
        const prompts = view.prompts.filter((prompt) => !superseded(prompt));
        return prompts.length ? [{ ...unchanged, view: { ...view, prompts } }] : [];
      }
      if (!view.images.some((image) => image.phase === 'ready' || image.phase === 'failed')) return [unchanged];
      const remaining = view.images.flatMap((image, i) => image.phase === 'failed' && superseded(image.prompt) ? [] : [{ image, i }]);
      for (const image of view.images) {
        const prompt = image.prompt.trim();
        if (image.phase !== 'ready' || !prompt) continue;
        const key = `${settings}:${prompt}`;
        delivered.set(key, (delivered.get(key) ?? 0) + 1);
      }
      if (!remaining.length) return [];
      if (remaining.length === view.images.length) return [unchanged];
      return [{ ...unchanged, view: { ...view, images: remaining.map(({ image }) => image) }, slots: remaining.map(({ i }) => i) }];
    }).reverse();
    return { views: current.map(({ view }) => view), callIds: current.map(({ id }) => id), slots: current.map((item) => item.slots) };
  }, [run, call, inTurn, live]);
  const grid = useMemo(() => imageGenGrid(views), [views]);
  const [ratios, setRatios] = useState<ReadonlyMap<string, string>>(new Map());
  // Calls refused before any image was requested (turn or session cap) draw nothing.
  if (!grid.tiles.length) return null;

  // One action per recovery route, owned by the first tile that needs it.
  const actions = new Map<string, { tile: ImageGenGridTile; control: ReactNode }>();
  for (const tile of grid.tiles) {
    const error = tile.image.error;
    if (!error?.connectModel) continue;
    const route = error.code === 'image_model_unavailable' || !error.provider ? 'providers'
      : error.provider === 'openai-codex' ? `chatgpt:${error.code}` : `provider:${error.provider}`;
    if (!actions.has(route)) {
      actions.set(route, { tile, control: <ConnectAction code={error.code} provider={error.provider} /> });
    }
  }
  const recovery = [...actions.values()];

  // No image is coming: use natural-height notes, not image-sized placeholders.
  if (grid.tiles.every(({ image }) => image.phase === 'failed' || image.phase === 'stopped')) {
    return (
      <div className="flex w-full max-w-md flex-col gap-2">
        {grid.tiles.map((tile, i) => (tile.first || !!views[tile.call]?.images.length) && (
          <FailureNote
            key={`${callIds[tile.call]}:${i}`}
            error={tile.image.error}
            action={recovery.find((item) => item.tile === tile)?.control}
          />
        ))}
      </div>
    );
  }

  // Keep the slots stable when a live or delivered image shares the run.
  const solo = grid.tiles.length === 1;
  const frame = ({ image, call: at, first }: ImageGenGridTile, key?: string) => {
    const callView = views[at]!;
    const edit = callView.action === 'edit';
    const seed = callIds[at]!;
    const several = callView.images.length > 1;
    return (
      <ImageGenFrame
        image={image}
        onOpen={() => setOpenKey(imageKey(image))}
        seed={seed}
        fill={!solo}
        onRatio={key === undefined ? undefined : (ratio) => setRatios((now) => (now.get(key) === ratio ? now : new Map(now).set(key, ratio)))}
        // Each call's first frame carries its busy line, the one status region
        // per call; the others show its glyph alone, hidden from assistive tech.
        busy={
          first ? (
            <BusyLabel
              seed={seed}
              label={several ? t(edit ? 'editingCount' : 'generatingCount', { count: callView.images.length }) : t(edit ? 'editing' : 'generating')}
              startedAt={callView.startedAt}
            />
          ) : (
            <span aria-hidden="true" className="text-muted-foreground">
              <SessionDotMatrix sessionId={seed} size={14} />
            </span>
          )
        }
      />
    );
  };
  // A tile is keyed by its call and place in it: it keeps its frame (and its
  // loaded image) while the run grows.
  // A call's tiles are contiguous, so its place is the distance to its first tile.
  const tileKey = (tile: ImageGenGridTile, i: number) => {
    const index = i - grid.tiles.findIndex((other) => other.call === tile.call);
    return `${callIds[tile.call]}:${slots[tile.call]?.[index] ?? index}`;
  };

  const viewer = (
    <GeneratedImageViewer
      tiles={grid.tiles.map(({ image, call: at }) => ({ image, model: views[at]!.model }))}
      openKey={openKey}
      onOpenKeyChange={setOpenKey}
    />
  );

  if (solo) {
    return (
      <figure className="flex w-full flex-col gap-2">
        {frame(grid.tiles[0]!)}
        {viewer}
      </figure>
    );
  }

  // Each tile has the shape of its own image: the delivered size, then the decoded one; while it generates, the requested one.
  const tiles = grid.tiles.map((tile, i) => {
    const key = tileKey(tile, i);
    return { key, ratio: tileRatio(ratioValue(ratios.get(key) ?? tile.image.aspectRatio)), frame: frame(tile, key) };
  });

  return (
    <figure className="flex w-full flex-col gap-2">
      <ImageRows tiles={tiles} />
      {[...actions].map(([route, { control }]) => <div key={route} className="flex flex-col items-start">{control}</div>)}
      {viewer}
    </figure>
  );
}
ToolRegistry.register('image-gen', ImageGenTool);
