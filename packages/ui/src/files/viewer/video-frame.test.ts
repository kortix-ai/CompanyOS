import { describe, expect, test } from 'bun:test';

import { clipLength, frameTimes, isBlankFrame } from './video-frame';

const pixels = (...lights: number[]) => lights.flatMap((light) => [light, light, light, 255]);

describe('the frame a video card shows', () => {
  test('the first try is past the opening, and later ones follow for a video that is still dark', () => {
    expect(frameTimes(8)).toEqual([2, 4, 6]);
    expect(frameTimes(600)).toEqual([3, 300, 450]);
  });

  test('a video with no known length shows its first frame', () => {
    expect([NaN, Infinity, 0].map(frameTimes)).toEqual([[0], [0], [0]]);
  });

  test('a frame of one colour is blank; one with a picture is not', () => {
    expect(isBlankFrame(pixels(0, 2, 5))).toBe(true);
    expect(isBlankFrame(pixels(255, 250, 255))).toBe(true);
    expect(isBlankFrame(pixels(10, 10, 120))).toBe(false);
  });

  test('the length reads as a clock', () => {
    expect([8.2, 59.7, 750, 3723].map(clipLength)).toEqual(['0:08', '1:00', '12:30', '1:02:03']);
  });
});
