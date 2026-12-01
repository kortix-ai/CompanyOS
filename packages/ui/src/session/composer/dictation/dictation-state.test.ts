import { describe, expect, test } from 'bun:test';
import {
  dictationInsert,
  levelFromRms,
  microphoneProblem,
  pickRecordingType,
  pushLevel,
  toneFromSamples,
} from './dictation-state';

describe('pickRecordingType', () => {
  test('prefers WebM/Opus, falls back to MP4 on Safari, and to the browser default', () => {
    expect(pickRecordingType((t) => t.startsWith('audio/webm'))).toBe('audio/webm;codecs=opus');
    expect(pickRecordingType((t) => t === 'audio/mp4')).toBe('audio/mp4');
    expect(pickRecordingType(() => false)).toBe('');
    expect(pickRecordingType(() => { throw new Error('old browser'); })).toBe('');
  });
});

describe('levelFromRms', () => {
  test('maps silence to 0, speech into the meter, and clips loud input at 1', () => {
    expect(levelFromRms(0)).toBe(0);
    expect(levelFromRms(0.0005)).toBe(0); // about -66 dBFS
    expect(levelFromRms(0.03)).toBeGreaterThan(0.2); // normal speech
    expect(levelFromRms(0.03)).toBeLessThan(0.6);
    expect(levelFromRms(1)).toBe(1);
    expect(levelFromRms(Number.NaN)).toBe(0);
  });
});

test('pushLevel keeps the newest bars only', () => {
  expect(pushLevel([0.1, 0.2], 0.3, 2)).toEqual([0.2, 0.3]);
  expect(pushLevel([], 0.5, 3)).toEqual([0.5]);
});

describe('dictationInsert', () => {
  test('adds a space after a word, none after whitespace or at the start', () => {
    expect(dictationInsert('d', 'open the session')).toBe(' open the session');
    expect(dictationInsert(' ', 'open the session')).toBe('open the session');
    expect(dictationInsert('', '  open the session ')).toBe('open the session');
  });
  test('joins leading punctuation and drops an empty transcript', () => {
    expect(dictationInsert('d', ', then deploy')).toBe(', then deploy');
    expect(dictationInsert('d', '   ')).toBe('');
  });
});

test('microphoneProblem names the refusal from getUserMedia', () => {
  expect(microphoneProblem({ name: 'NotAllowedError' })).toBe('denied');
  expect(microphoneProblem({ name: 'NotFoundError' })).toBe('missing');
  expect(microphoneProblem({ name: 'NotReadableError' })).toBe('busy');
  expect(microphoneProblem(new Error('x'))).toBe('unsupported');
});

describe('toneFromSamples', () => {
  const rate = 48_000;
  const voice = (hz: number) => {
    const block = new Float32Array(2048);
    // A fundamental plus two harmonics, like a voiced vowel.
    for (let i = 0; i < block.length; i++) {
      const t = i / rate;
      block[i] =
        0.5 * Math.sin(2 * Math.PI * hz * t) +
        0.3 * Math.sin(2 * Math.PI * 2 * hz * t) +
        0.15 * Math.sin(2 * Math.PI * 3 * hz * t);
    }
    return block;
  };

  test('reads a low voice low and a high voice high, on a log scale', () => {
    const low = toneFromSamples(voice(100), rate)!;
    const mid = toneFromSamples(voice(180), rate)!;
    const high = toneFromSamples(voice(320), rate)!;
    expect(low).toBeCloseTo(Math.log2(100 / 80) / Math.log2(5), 1);
    expect(high).toBeCloseTo(Math.log2(320 / 80) / Math.log2(5), 1);
    expect(low).toBeLessThan(mid);
    expect(mid).toBeLessThan(high);
  });

  test('returns null for silence and for noise', () => {
    expect(toneFromSamples(new Float32Array(2048), rate)).toBeNull();
    let seed = 7;
    const noise = new Float32Array(2048).map(() => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647 - 0.5;
    });
    expect(toneFromSamples(noise, rate)).toBeNull();
  });
});
