import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@supabase/supabase-js';
import sharp from 'sharp';

const USER = '00000000-0000-4000-8000-000000000001';
const INTERNAL = 'http://supabase-kong:8000';
const PUBLIC = 'https://sampleco.kortix.cloud';
const S3 = 'https://files.example.com';

const { config } = await import('../config');
const settings = config as { SUPABASE_URL: string; SUPABASE_PUBLIC_URL?: string };

let s3 = false;
let uploaded: string[] = [];

// The real supabase-js client builds the public URL; only the upload is faked.
mock.module('../object-store/bucket-storage', () => ({
  storageBackend: () => (s3 ? 's3' : 'supabase'),
  bucketStorage: (bucket: string) => ({
    upload: async (path: string) => {
      uploaded.push(`${bucket}/${path}`);
      return { data: {}, error: null };
    },
    getPublicUrl: (path: string) =>
      s3
        ? { data: { publicUrl: `${S3}/${bucket}/${path}` } }
        : createClient(settings.SUPABASE_URL, 'test-key').storage.from(bucket).getPublicUrl(path),
  }),
}));
mock.module('../object-store/storage-drain', () => ({
  withStorageWrite: (run: () => Promise<unknown>) => run(),
}));

const { storeAvatar } = await import('./avatar');

const image = () =>
  sharp({ create: { width: 8, height: 8, channels: 3, background: '#336699' } }).png().toBuffer();

async function store(): Promise<URL> {
  const url = await storeAvatar(USER, await image());
  expect(url).not.toBeNull();
  return new URL(url as string);
}

beforeEach(() => {
  s3 = false;
  uploaded = [];
  settings.SUPABASE_URL = INTERNAL;
  settings.SUPABASE_PUBLIC_URL = PUBLIC;
});

describe('storeAvatar URL', () => {
  test('uses the public origin when SUPABASE_URL is an internal host (self-host)', async () => {
    const url = await store();
    expect(url.origin).toBe(PUBLIC);
    expect(url.pathname).toBe(`/storage/v1/object/public/avatars/${USER}/profile.png`);
    expect(url.searchParams.get('v')).toBeTruthy();
    expect(uploaded).toEqual([`avatars/${USER}/profile.png`]);
  });

  test('keeps SUPABASE_URL when no separate public origin is set (managed cloud)', async () => {
    settings.SUPABASE_URL = 'https://project.supabase.co';
    settings.SUPABASE_PUBLIC_URL = undefined;
    expect((await store()).origin).toBe('https://project.supabase.co');
  });

  test('leaves an S3 public URL unchanged', async () => {
    s3 = true;
    const url = await store();
    expect(url.origin + url.pathname).toBe(`${S3}/avatars/${USER}/profile.png`);
  });
});
