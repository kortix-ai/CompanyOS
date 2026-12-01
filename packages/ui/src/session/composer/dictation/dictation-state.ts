/**
 * Dictation — pure rules for the composer's microphone (web and desktop).
 * The recorder (`recorder.ts`) and the hook (`use-composer-dictation.ts`) hold
 * the browser state; everything here is a value in, a value out.
 */

/**
 * Bars of history in the live level meter, newest on the right. The meter
 * spans the composer's width at 4 px a bar, so 400 bars fill a 1600 px card.
 */
export const DICTATION_BARS = 400;

/**
 * The containers a browser may record, best first. Chrome, Edge, Firefox and
 * Electron take WebM/Opus; Safari takes MP4/AAC. Whisper reads all of them.
 */
const RECORDING_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
  'audio/ogg;codecs=opus',
];

/** The MIME type to record, or '' to let the browser choose. */
export function pickRecordingType(isTypeSupported: (type: string) => boolean): string {
  return RECORDING_TYPES.find((type) => {
    try {
      return isTypeSupported(type);
    } catch {
      return false;
    }
  }) ?? '';
}

/**
 * A meter level (0..1) from the RMS of the last samples. Speech sits between
 * about -45 and -10 dBFS; -60 dBFS and below is silence.
 */
export function levelFromRms(rms: number): number {
  if (!Number.isFinite(rms) || rms <= 0) return 0;
  const db = 20 * Math.log10(rms);
  return Math.max(0, Math.min(1, (db + 60) / 50));
}

/** The speaking-voice range the tone spans: a low male voice to a high voice. */
const PITCH_MIN_HZ = 80;
const PITCH_MAX_HZ = 400;
/** A normalized autocorrelation peak below this is unvoiced (breath, noise). */
const VOICED_CLARITY = 0.5;

/**
 * The pitch of a block of samples as a tone, 0 (80 Hz, low) to 1 (400 Hz,
 * high) on a log scale, or null when the block is silent or unvoiced. Plain
 * autocorrelation: the first lag whose correlation comes within 10% of the
 * strongest one is the period, so a voice is not read an octave low.
 */
export function toneFromSamples(samples: Float32Array, sampleRate: number): number | null {
  const n = samples.length;
  let energy = 0;
  for (let i = 0; i < n; i++) energy += samples[i]! * samples[i]!;
  if (energy / n < 1e-7) return null;
  const minLag = Math.max(1, Math.floor(sampleRate / PITCH_MAX_HZ));
  const maxLag = Math.min(n - 1, Math.ceil(sampleRate / PITCH_MIN_HZ));
  if (maxLag <= minLag) return null;
  const clarity = new Float32Array(maxLag + 1);
  let strongest = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    for (let i = 0; i < n - lag; i++) sum += samples[i]! * samples[i + lag]!;
    // Scaled for the shorter overlap, so long lags are not penalized.
    clarity[lag] = (sum / energy) * (n / (n - lag));
    if (clarity[lag]! > strongest) strongest = clarity[lag]!;
  }
  if (strongest < VOICED_CLARITY) return null;
  let period = minLag;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const isPeak = clarity[lag]! >= (clarity[lag - 1] ?? 0) && clarity[lag]! >= (clarity[lag + 1] ?? 0);
    if (isPeak && clarity[lag]! >= strongest * 0.9) {
      period = lag;
      break;
    }
  }
  const hz = sampleRate / period;
  const tone = Math.log2(hz / PITCH_MIN_HZ) / Math.log2(PITCH_MAX_HZ / PITCH_MIN_HZ);
  return Math.max(0, Math.min(1, tone));
}

export function pushLevel(history: readonly number[], level: number, bars = DICTATION_BARS): number[] {
  const next = [...history, level];
  return next.length > bars ? next.slice(next.length - bars) : next;
}

/**
 * The text to insert after `before` (the character left of the caret, or '').
 * A word right before the caret gets a space; punctuation that opens the
 * transcript joins it as written.
 */
export function dictationInsert(before: string, text: string): string {
  const words = text.trim();
  if (!words) return '';
  if (!before || /\s/.test(before) || /^[,.;:!?)]/.test(words)) return words;
  return ` ${words}`;
}

/** What went wrong with the microphone, from a `getUserMedia` refusal. */
export type MicrophoneProblem = 'denied' | 'missing' | 'busy' | 'unsupported';

export function microphoneProblem(error: unknown): MicrophoneProblem {
  const name = error && typeof error === 'object' && 'name' in error ? String((error as { name: unknown }).name) : '';
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') return 'denied';
  if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'DevicesNotFoundError') return 'missing';
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return 'busy';
  return 'unsupported';
}
