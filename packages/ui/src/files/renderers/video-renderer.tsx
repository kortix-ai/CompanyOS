'use client';

import { useTranslations } from '../../i18n';

import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { KortixLoader } from '../../primitives/kortix-loader';
import Loading from '../../primitives/loading';
import { Slider } from '../../primitives/slider';
import { usePreviewFit } from '../viewer/preview-fit';
import { cn } from '../../lib/utils';
import {
  CornersOutIcon as Maximize,
  CornersInIcon as Minimize,
  PauseIcon as Pause,
  PlayIcon as Play,
  SpeakerHighIcon as Volume2,
  SpeakerSlashIcon as VolumeX,
} from '@phosphor-icons/react';
import React, { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { DownloadIcon } from '../../icons/download';

interface VideoRendererProps {
  url: string;
  className?: string;
  compact?: boolean; // For inline/thumbnail view
  autoPlay?: boolean;
  loop?: boolean;
  onDownload?: () => void;
  /** Owns a load failure (a stream falls back to a Blob read) instead of the error state. */
  onError?: () => void;
}

/** A player that got no data for this long shows its error: a request that hangs fires no event. */
export const VIDEO_STALL_MS = 60_000;

function formatTime(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

/**
 * The controls float on a black gradient over arbitrary video frames, so the
 * theme tokens do not apply: white on black stays legible on any footage. The
 * bar is a hairline; its round thumb shows under the pointer or the keyboard.
 */
const VIDEO_SLIDER = cn(
  '[&_[data-slot=slider-control]]:h-5',
  '[&_[data-slot=slider-track]]:h-1! [&_[data-slot=slider-track]]:bg-white/30',
  '[&_[data-slot=slider-range]]:bg-white',
  '[&_[data-slot=slider-thumb]]:size-3 [&_[data-slot=slider-thumb]]:bg-white [&_[data-slot=slider-thumb]]:opacity-0',
  '[&_[data-slot=slider-thumb]]:transition-opacity hover:[&_[data-slot=slider-thumb]]:opacity-100 focus-within:[&_[data-slot=slider-thumb]]:opacity-100 pointer-coarse:[&_[data-slot=slider-thumb]]:opacity-100',
  '[&_[data-slot=slider-thumb]]:focus-within:ring-white/40 [&_[data-slot=slider-thumb]]:focus-within:ring-offset-0 [&_[data-slot=slider-thumb]]:active:scale-100',
);

const CONTROL = 'text-white hover:bg-white/15 hover:text-white focus-visible:ring-white';
/** How long the controls stay after the last pointer move while the video plays. */
const CONTROLS_MS = 2500;
/** One press of an arrow key. */
const SEEK_STEP_S = 5;

export async function requestVideoFullscreen(
  element: { requestFullscreen?: () => Promise<void> },
  /** iPhone: only the video itself goes full screen there. */
  video?: { webkitEnterFullscreen?: () => void } | null,
) {
  if (element.requestFullscreen) await element.requestFullscreen();
  else video?.webkitEnterFullscreen?.();
}

/** The progress bar. It follows the video on every frame, so a short clip glides and does not step. */
function Scrubber({ video, playing, time, duration, label }: {
  video: RefObject<HTMLVideoElement | null>;
  playing: boolean;
  time: number;
  duration: number;
  label: string;
}) {
  const [frame, setFrame] = useState<number | null>(null);
  useEffect(() => {
    if (!playing) return;
    let id = requestAnimationFrame(function follow() {
      if (video.current) setFrame(video.current.currentTime);
      id = requestAnimationFrame(follow);
    });
    return () => {
      cancelAnimationFrame(id);
      setFrame(null);
    };
  }, [playing, video]);
  return (
    <Slider
      value={[Math.min(frame ?? time, duration)]}
      max={duration || 1}
      step={0.01}
      disabled={!duration}
      onValueChange={([next = 0]) => {
        if (!video.current) return;
        video.current.currentTime = next;
        setFrame(playing ? next : null);
      }}
      thumbLabel={label}
      formatValue={formatTime}
      className={VIDEO_SLIDER}
    />
  );
}

export function VideoRenderer({
  url,
  className,
  compact = false,
  autoPlay = false,
  loop = false,
  onDownload,
  onError,
}: VideoRendererProps) {
  const tHardcodedUi = useTranslations('hardcodedUi');
  const t = useTranslations('videoPlayer');
  // `null` outside a <PreviewFitProvider> — see image-renderer.tsx for why
  // `report` below is then an inert no-op everywhere but the Easy panel.
  const previewFit = usePreviewFit();
  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showControls, setShowControls] = useState(true);
  /** The video waits for data in the middle of playing. */
  const [isWaiting, setIsWaiting] = useState(false);
  /** Before the first play and after the end, the centre offers Play; a pause keeps the frame clear. */
  const [atRest, setAtRest] = useState(!autoPlay);
  const controlsTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Handle fullscreen changes
  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(!!containerRef.current && document.fullscreenElement === containerRef.current);
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', handleFullscreenChange);
  }, []);

  // Auto-hide controls
  const resetControlsTimeout = useCallback(() => {
    if (controlsTimeoutRef.current) {
      clearTimeout(controlsTimeoutRef.current);
    }
    setShowControls(true);
    if (isPlaying && !compact) {
      controlsTimeoutRef.current = setTimeout(() => {
        setShowControls(false);
      }, CONTROLS_MS);
    }
  }, [isPlaying, compact]);

  useEffect(() => {
    resetControlsTimeout();
    return () => {
      if (controlsTimeoutRef.current) {
        clearTimeout(controlsTimeoutRef.current);
      }
    };
  }, [isPlaying, resetControlsTimeout]);

  // Video event handlers
  const handleLoadedMetadata = () => {
    const video = videoRef.current;
    if (video) {
      setDuration(video.duration);
      previewFit?.report({ width: video.videoWidth, height: video.videoHeight });
      setIsLoading(false);
    }
  };

  // The element loads from the moment React creates it. Behind a Suspense
  // boundary the commit can come later than the file, and the events that fired
  // before it reached no handler: read what the element already knows.
  useEffect(() => {
    if ((videoRef.current?.readyState ?? 0) >= 1) handleLoadedMetadata();
    // Once per file: later loads fire their own events.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);

  // The browser refused the file, so `handleLoadedMetadata` will never run and
  // no size is coming. Same "never, not not-yet" contract as the image and PDF
  // renderers; inert outside a <PreviewFitProvider>.
  useEffect(() => {
    if (!previewFit || !hasError) return;
    previewFit.reportUnmeasurable();
  }, [previewFit, hasError]);

  const fail = useCallback(() => {
    if (onError) {
      onError();
      return;
    }
    setHasError(true);
    setIsLoading(false);
  }, [onError]);

  useEffect(() => {
    const video = videoRef.current;
    if (!isLoading || !video) return;
    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        // Idle: the browser waits for Play before it downloads (data saver). Nothing failed.
        if (video.networkState === video.NETWORK_IDLE) setIsLoading(false);
        else fail();
      }, VIDEO_STALL_MS);
    };
    arm();
    video.addEventListener('progress', arm);
    return () => {
      clearTimeout(timer);
      video.removeEventListener('progress', arm);
    };
  }, [isLoading, url, fail]);

  const handleTimeUpdate = () => {
    if (videoRef.current) {
      setCurrentTime(videoRef.current.currentTime);
    }
  };

  const handleError = (e: React.SyntheticEvent<HTMLVideoElement, Event>) => {
    const videoElement = e.currentTarget;
    const error = videoElement.error;
    // Only log meaningful errors — skip aborted loads (e.g. blob URL revoked on file switch)
    if (error && error.code !== MediaError.MEDIA_ERR_ABORTED) {
      console.warn('[VideoRenderer] Video error:', {
        code: error.code,
        message: error.message,
        url: videoElement.src?.slice(0, 100),
        networkState: videoElement.networkState,
      });
    }
    fail();
  };

  const handleCanPlay = () => {
    setIsLoading(false);
  };

  // Controls. The element is the truth: its events move the state.
  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (!video.paused) {
      video.pause();
      return;
    }
    // An unhandled play() rejection pages Better Stack as
    // `NotAllowedError: The play method is not allowed…` (the UA's
    // autoplay policy). On rejection the element stays paused — keep the
    // toggle state truthful instead of letting the promise escape.
    void video.play().catch(() => setIsPlaying(false));
  };

  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    const silent = video.muted || video.volume === 0;
    if (silent && video.volume === 0) video.volume = 1;
    video.muted = !silent;
  };

  const handleVolumeChange = ([next = 0]: number[]) => {
    if (!videoRef.current) return;
    videoRef.current.volume = next;
    videoRef.current.muted = next === 0;
  };

  const seekBy = (seconds: number) => {
    const video = videoRef.current;
    if (!video || !duration) return;
    video.currentTime = Math.min(duration, Math.max(0, video.currentTime + seconds));
    setCurrentTime(video.currentTime);
  };

  const toggleFullscreen = async () => {
    if (!containerRef.current) return;

    if (isFullscreen) {
      await document.exitFullscreen();
    } else {
      await requestVideoFullscreen(containerRef.current, videoRef.current as { webkitEnterFullscreen?: () => void } | null);
    }
  };

  /** The keys of a video player. They work while the player holds the focus, and go no further. */
  const handleKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey || !(event.target instanceof HTMLElement)) return;
    const onVolume = !!event.target.closest('[data-volume]');
    const key = event.key.toLowerCase();
    // Space on a button presses that button.
    if (key === 'k' || (key === ' ' && !event.target.closest('button'))) togglePlay();
    else if (key === 'm') toggleMute();
    else if (key === 'f') void toggleFullscreen();
    else if (key === 'arrowleft' && !onVolume) seekBy(-SEEK_STEP_S);
    else if (key === 'arrowright' && !onVolume) seekBy(SEEK_STEP_S);
    else return;
    event.preventDefault();
    event.stopPropagation();
    resetControlsTimeout();
  };

  // A tap that brings the hidden controls back does not also pause the video.
  const tapRevealed = useRef(false);

  // Compact view for inline display
  if (compact) {
    return (
      <div
        className={cn(
          'relative overflow-hidden rounded-3xl bg-black/5 dark:bg-black/20',
          className,
        )}
      >
        {isLoading && (
          <div className="bg-muted/50 absolute inset-0 flex items-center justify-center">
            <KortixLoader size="medium" />
          </div>
        )}
        {hasError ? (
          <div className="flex h-full flex-col items-center justify-center p-4 text-center">
            <p className="text-muted-foreground text-sm font-medium">
              {tHardcodedUi.raw(
                'componentsFileRenderersVideoRenderer.line201JsxTextFailedToLoadVideo',
              )}
            </p>
          </div>
        ) : (
          <div className="group relative">
            <video
              ref={videoRef}
              src={url}
              className="h-auto max-h-80 w-full object-contain"
              autoPlay={autoPlay}
              loop={loop}
              muted={isMuted}
              playsInline
              onLoadedMetadata={handleLoadedMetadata}
              onTimeUpdate={handleTimeUpdate}
              onError={handleError}
              onCanPlay={handleCanPlay}
              onPlay={() => setIsPlaying(true)}
              onPause={() => setIsPlaying(false)}
              onEnded={() => setIsPlaying(false)}
            />
            {/* Compact overlay controls */}
            <div className="absolute inset-0 flex items-center justify-center bg-black/20 opacity-0 transition-opacity group-hover:opacity-100">
              <Button
                variant="ghost"
                size="icon"
                className="h-12 w-12 rounded-full bg-white/90 shadow-md hover:bg-white dark:bg-black/90 dark:hover:bg-black"
                onClick={togglePlay}
              >
                {isPlaying ? <Pause className="h-6 w-6" /> : <Play className="ml-0.5 h-6 w-6" />}
              </Button>
            </div>
            {/* Progress bar at bottom */}
            <div className="absolute right-0 bottom-0 left-0 h-1 bg-black/30">
              <div
                className="h-full bg-white/80"
                style={{ width: `${duration ? (currentTime / duration) * 100 : 0}%` }}
              />
            </div>
          </div>
        )}
      </div>
    );
  }

  // Full view for file viewer
  return (
    <div
      ref={containerRef}
      className={cn('group relative h-full w-full overflow-hidden bg-black outline-none', !showControls && 'cursor-none', className)}
      // A click on the video gives the player the keys; Tab goes to its buttons.
      tabIndex={-1}
      role="group"
      onKeyDownCapture={handleKeyDown}
      onPointerDown={(event) => { tapRevealed.current = event.pointerType === 'touch' && !showControls; }}
      onPointerMove={resetControlsTimeout}
      onPointerLeave={() => { if (isPlaying) setShowControls(false); }}
    >
      {/* Loading state */}
      {isLoading && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-black">
          <Loading className="text-white" />
        </div>
      )}

      {/* Error state */}
      {hasError ? (
        <div className="flex h-full flex-col items-center justify-center p-6 text-center">
          <p className="mb-2 font-medium text-white">
            {tHardcodedUi.raw(
              'componentsFileRenderersVideoRenderer.line267JsxTextFailedToLoadVideo',
            )}
          </p>
          <p className="text-sm text-white/60">
            {tHardcodedUi.raw(
              'componentsFileRenderersVideoRenderer.line268JsxTextTheVideoCouldNotBePlayed',
            )}
          </p>
        </div>
      ) : (
        <>
          <video
            ref={videoRef}
            src={url}
            className="h-full w-full object-contain"
            autoPlay={autoPlay}
            loop={loop}
            playsInline
            onClick={() => {
              if (tapRevealed.current) resetControlsTimeout();
              else togglePlay();
            }}
            onDoubleClick={() => void toggleFullscreen()}
            onLoadedMetadata={handleLoadedMetadata}
            onTimeUpdate={handleTimeUpdate}
            onVolumeChange={(event) => {
              setVolume(event.currentTarget.volume);
              setIsMuted(event.currentTarget.muted);
            }}
            onError={handleError}
            onCanPlay={handleCanPlay}
            onWaiting={() => setIsWaiting(true)}
            onPlaying={() => setIsWaiting(false)}
            onPlay={() => {
              setIsPlaying(true);
              setAtRest(false);
            }}
            onPause={() => {
              setIsPlaying(false);
              setIsWaiting(false);
            }}
            onEnded={() => {
              setIsPlaying(false);
              setAtRest(true);
            }}
          />

          {!isLoading && (isWaiting || atRest) && (
            <div aria-hidden className="pointer-events-none absolute inset-0 flex items-center justify-center">
              {isWaiting ? (
                <Loading className="text-white" />
              ) : (
                <span className="flex size-12 items-center justify-center rounded-full bg-black/60 text-white">
                  <Play weight="fill" className="size-5" />
                </span>
              )}
            </div>
          )}

          <div
            className={cn(
              'duration-normal absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/70 to-transparent px-3 pt-8 pb-2 transition-opacity ease-out has-focus-visible:pointer-events-auto has-focus-visible:opacity-100',
              showControls ? 'opacity-100' : 'pointer-events-none opacity-0',
            )}
          >
            <Scrubber video={videoRef} playing={isPlaying} time={currentTime} duration={duration} label={t('seek')} />
            <div className="flex items-center gap-1">
              <VideoControl label={t(isPlaying ? 'pause' : 'play')} shortcut="K" onClick={togglePlay}>
                {isPlaying ? <Pause weight="fill" /> : <Play weight="fill" />}
              </VideoControl>
              <span className="min-w-0 truncate px-1 text-xs text-white tabular-nums">
                {formatTime(currentTime)} / {formatTime(duration)}
              </span>
              <div data-volume className="group/volume ml-auto flex items-center gap-1">
                {/* At rest the bar leaves the picture to the video. A phone sets the volume with its own buttons. */}
                <Slider
                  value={[isMuted ? 0 : volume]}
                  max={1}
                  step={0.05}
                  onValueChange={handleVolumeChange}
                  thumbLabel={t('volume')}
                  formatValue={(value) => `${Math.round(value * 100)}%`}
                  className={cn(
                    'duration-normal w-16 opacity-0 transition-opacity ease-out group-focus-within/volume:opacity-100 group-hover/volume:opacity-100 pointer-coarse:hidden',
                    VIDEO_SLIDER,
                  )}
                />
                <VideoControl label={t(isMuted || volume === 0 ? 'unmute' : 'mute')} shortcut="M" onClick={toggleMute}>
                  {isMuted || volume === 0 ? <VolumeX /> : <Volume2 />}
                </VideoControl>
              </div>
              {onDownload && (
                <VideoControl label={tHardcodedUi.raw('i18nComplete.textd6eafe823591')} onClick={onDownload}>
                  <DownloadIcon />
                </VideoControl>
              )}
              <VideoControl label={t(isFullscreen ? 'exitFullScreen' : 'fullScreen')} shortcut="F" onClick={() => void toggleFullscreen()}>
                {isFullscreen ? <Minimize /> : <Maximize />}
              </VideoControl>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function VideoControl({ label, shortcut, onClick, children }: { label: string; shortcut?: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <Hint label={shortcut ? `${label} (${shortcut})` : label} side="top">
      <Button type="button" variant="ghost" size="icon" aria-label={label} onClick={onClick} className={CONTROL}>
        {children}
      </Button>
    </Hint>
  );
}
