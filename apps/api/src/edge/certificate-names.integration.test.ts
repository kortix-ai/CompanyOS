/**
 * The deployment-wide budget for new preview certificate names on a self-host
 * (edge/certificate-names.ts), against a real migrated database.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { edgeCertificateNames } from '@kortix/db';

const { db } = await import('../shared/db');
const { approvePreviewCertificateName, NEW_PREVIEW_NAMES_PER_WEEK } = await import('./certificate-names');

const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date('2026-12-05T00:00:00Z');
const at = (days: number) => new Date(T0.getTime() + days * DAY);
const host = (i: number) => `dev-p${3000 + i}-sbx-01aaaaaaaaaaaaaaaaaaaaaaaa.p.acme.com`;

beforeEach(async () => {
  await db.delete(edgeCertificateNames);
});

describe('new preview certificate names, deployment-wide', () => {
  test('25 new names a week; past that a new name waits, and a name approved before still renews', async () => {
    expect(NEW_PREVIEW_NAMES_PER_WEEK).toBe(25);
    for (let i = 0; i < 25; i++) expect(await approvePreviewCertificateName(host(i), at(0))).toBe(true);
    expect(await approvePreviewCertificateName(host(25), at(1))).toBe(false);
    expect(await approvePreviewCertificateName(host(0).toUpperCase(), at(1))).toBe(true);

    expect(await approvePreviewCertificateName(host(25), at(6))).toBe(false);
    // A week after the first names, their slots come back.
    expect(await approvePreviewCertificateName(host(25), at(7))).toBe(true);
    expect(await approvePreviewCertificateName(host(26), at(7))).toBe(true);
  });

  test('asks that arrive at once never pass the budget', async () => {
    for (let i = 0; i < 20; i++) await approvePreviewCertificateName(host(i), at(0));
    const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => approvePreviewCertificateName(host(100 + i), at(0))));
    expect(answers.filter(Boolean)).toHaveLength(5);
    expect(await db.select().from(edgeCertificateNames)).toHaveLength(25);
  });
});
