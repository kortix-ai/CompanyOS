import { describe, expect, mock, test } from 'bun:test';

mock.module('../shared/db', () => ({ db: {} }));

const { createServingHostnames } = await import('./domain-lookup');

describe('the serving-hostname snapshot behind the on-demand TLS gate', () => {
  test('a flood of made-up names costs one load per 2 s, whatever its rate', async () => {
    let loads = 0;
    let now = 0;
    const serves = createServingHostnames(async () => {
      loads++;
      return ['app.shop.example'];
    }, () => now);
    for (let i = 0; i < 1_000; i++) expect(await serves(`x${i}.example.org`)).toBe(false);
    expect(await serves('app.shop.example')).toBe(true);
    expect(loads).toBe(1);
    now = 2_000;
    expect(await serves('y.example.org')).toBe(false);
    expect(loads).toBe(2);
  });

  test('asks that arrive together share one load', async () => {
    let loads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const serves = createServingHostnames(async () => {
      loads++;
      await gate;
      return ['app.shop.example'];
    }, () => 0);
    const asks = Promise.all([serves('a.example.org'), serves('app.shop.example'), serves('b.example.org')]);
    release();
    expect(await asks).toEqual([false, true, false]);
    expect(loads).toBe(1);
  });

  test('a domain connected or removed shows within 2 s', async () => {
    let names = ['old.shop.example'];
    let now = 0;
    const serves = createServingHostnames(async () => names, () => now);
    expect(await serves('old.shop.example')).toBe(true);
    names = ['new.shop.example'];
    now = 1_999;
    expect(await serves('new.shop.example')).toBe(false);
    now = 2_000;
    expect(await serves('new.shop.example')).toBe(true);
    expect(await serves('old.shop.example')).toBe(false);
  });

  test('a failed load refuses the ask, and the next ask loads again', async () => {
    let down = true;
    const serves = createServingHostnames(async () => {
      if (down) throw new Error('database down');
      return ['app.shop.example'];
    }, () => 0);
    await expect(serves('app.shop.example')).rejects.toThrow('database down');
    down = false;
    expect(await serves('app.shop.example')).toBe(true);
  });
});
