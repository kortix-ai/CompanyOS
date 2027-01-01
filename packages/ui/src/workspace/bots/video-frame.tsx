'use client';

import { PlayIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState, type RefObject } from 'react';

import type { FileSource, MediaStreamResult } from '../../files/viewer/file-source';

/** The widest frame kept: twice the card, for a sharp screen. */
const FRAME_WIDTH = 640;
/** A video that shows no frame in this time keeps its glyph. */
export const FRAME_TIMEOUT_MS = 30_000;

/**
 * The moments to try, in seconds. A video often opens on black, a title card
 * or a fade, so the first try is a little way in. Pure.
 */
export function frameTimes(duration: number): number[] {
  if (!Number.isFinite(duration) || duration <= 0) return [0];
  return [Math.min(3, duration * 0.25), duration * 0.5, duration * 0.75];
}

/** True when the pixels (RGBA) are all about one colour: a black, white or faded frame. Pure. */
export function isBlankFrame(pixels: ArrayLike<number>): boolean {
  let low = 255;
  let high = 0;
  for (let at = 0; at + 2 < pixels.length; at += 4) {
    const light = pixels[at]! * 0.3 + pixels[at + 1]! * 0.59 + pixels[at + 2]! * 0.11;
    low = Math.min(low, light);
    high = Math.max(high, light);
  }
  return high - low < 16;
}

/** "0:08", "12:30", "1:02:03". Pure. */
export function clipLength(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  const two = (value: number) => String(value).padStart(2, '0');
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  return hours ? `${hours}:${two(minutes)}:${two(whole % 60)}` : `${minutes}:${two(whole % 60)}`;
}

/** Draws the video's current frame. False: the frame is blank. */
function draw(video: HTMLVideoElement, canvas: HTMLCanvasElement): boolean {
  const scale = Math.min(1, FRAME_WIDTH / video.videoWidth);
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No canvas');
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  const probe = document.createElement('canvas');
  probe.width = probe.height = 16;
  const sample = probe.getContext('2d');
  if (!sample) return true;
  sample.drawImage(canvas, 0, 0, 16, 16);
  try {
    return !isBlankFrame(sample.getImageData(0, 0, 16, 16).data);
  } catch {
    // Another origin's video draws, but its pixels cannot be read: keep the frame.
    return true;
  }
}

const noStream = (): MediaStreamResult => ({ active: false, url: null, onError: () => {} });

/**
 * A frame of a video with its length, for the file's card. It reads only the
 * parts of the file that the frame needs, and lets the video go once the
 * frame is drawn. A file that cannot be read in parts reports `error`: a card
 * never downloads a whole video.
 */
export function VideoFrame({ source, path, onStatus }: { source: FileSource; path: string; onStatus: (status: 'loading' | 'ready' | 'error') => void }) {
  const stream = (source.useMediaStream ?? noStream)(path);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [length, setLength] = useState<number | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const shown = length !== null;
  const broken = !shown && (!stream.active || !!stream.error || (failed !== null && failed === stream.url));
  useEffect(() => onStatus(shown ? 'ready' : broken ? 'error' : 'loading'), [shown, broken, onStatus]);

  return (
    <>
      <canvas ref={canvas} className="size-full bg-black object-contain" />
      {!shown && !broken && stream.url ? (
        <FrameReader key={stream.url} url={stream.url} canvas={canvas} onFrame={setLength} onFail={() => setFailed(stream.url)} />
      ) : null}
      {shown ? (
        <span className="absolute right-1.5 bottom-1.5 flex items-center gap-1 rounded-sm bg-black/70 px-1.5 py-0.5 text-xs text-white tabular-nums">
          <PlayIcon weight="fill" className="size-3" />
          {length > 0 ? clipLength(length) : null}
        </span>
      ) : null}
    </>
  );
}

/** The unseen video: it goes to each moment until a frame shows something. */
function FrameReader({ url, canvas, onFrame, onFail }: {
  url: string;
  canvas: RefObject<HTMLCanvasElement | null>;
  onFrame: (length: number) => void;
  onFail: () => void;
}) {
  const times = useRef<number[]>([]);
  const fail = useRef(onFail);
  useEffect(() => { fail.current = onFail; });
  useEffect(() => {
    const timer = setTimeout(() => fail.current(), FRAME_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <video
      src={url}
      muted
      playsInline
      preload="auto"
      tabIndex={-1}
      className="absolute inset-0 size-full opacity-0"
      onLoadedMetadata={({ currentTarget: video }) => {
        if (!video.videoWidth) return onFail();
        times.current = frameTimes(video.duration);
        video.currentTime = times.current.shift()!;
      }}
      onSeeked={({ currentTarget: video }) => {
        if (!canvas.current) return;
        try {
          const clear = draw(video, canvas.current);
          const next = times.current.shift();
          if (clear || next === undefined) onFrame(Number.isFinite(video.duration) ? video.duration : 0);
          else video.currentTime = next;
        } catch {
          onFail();
        }
      }}
      onError={onFail}
    />
  );
}
