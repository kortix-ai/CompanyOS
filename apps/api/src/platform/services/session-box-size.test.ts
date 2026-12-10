import { describe, expect, test } from 'bun:test';

import { sessionBoxSize, sessionSizeOf } from './session-box-size';

const image = { cpu: 2, memoryGb: 4, diskGb: 20 };

describe('the size a session box is created at', () => {
  test('nothing asked: the image size (no resource spec on the create)', () => {
    expect(sessionBoxSize(image, null)).toBeNull();
    expect(sessionBoxSize(image, {})).toBeNull();
  });

  test('a bigger size asked: the image size raised to it, field by field', () => {
    expect(sessionBoxSize(image, { cpu: 6, memoryGb: 12, diskGb: 40 })).toEqual({ cpu: 6, memoryGb: 12, diskGb: 40 });
    expect(sessionBoxSize(image, { memoryGb: 16 })).toEqual({ cpu: 2, memoryGb: 16, diskGb: 20 });
  });

  test('never below the image: Platinum refuses a box under its template', () => {
    expect(sessionBoxSize(image, { cpu: 1, memoryGb: 2, diskGb: 8 })).toBeNull();
    expect(sessionBoxSize({ cpu: 6, memoryGb: 12, diskGb: 40 }, { memoryGb: 8 })).toBeNull();
  });

  test('an image without a recorded size counts as the platform default 2 vCPU / 4 GB / 20 GB', () => {
    expect(sessionBoxSize(null, { memoryGb: 4 })).toBeNull();
    expect(sessionBoxSize(undefined, { memoryGb: 12 })).toEqual({ cpu: 2, memoryGb: 12, diskGb: 20 });
  });
});

describe('a size saved on the session row', () => {
  test('reads metadata.size, whole positive numbers only', () => {
    expect(sessionSizeOf({ size: { cpu: 8, memoryGb: 16, diskGb: 60 } })).toEqual({ cpu: 8, memoryGb: 16, diskGb: 60 });
    expect(sessionSizeOf({ size: { memoryGb: 16 } })).toEqual({ memoryGb: 16 });
    expect(sessionSizeOf({ size: { cpu: -1, memoryGb: 'x' } })).toBeNull();
    expect(sessionSizeOf({})).toBeNull();
    expect(sessionSizeOf(null)).toBeNull();
  });
});
