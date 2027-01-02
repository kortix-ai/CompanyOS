import { describe, expect, it } from 'vitest';
import { dbSsl } from '../src/fixtures/db-ssl';

describe('flow database TLS', () => {
  it.each([
    'postgres://postgres:postgres@localhost:5432/postgres',
    'postgres://postgres:postgres@127.0.0.1:5432/postgres',
  ])('keeps local connections plain: %s', (url) => {
    expect(dbSsl(url)).toBe(false);
  });

  it('uses the existing remote TLS configuration', () => {
    expect(dbSsl('postgres://postgres:postgres@db.example.test:5432/postgres'))
      .toEqual({ rejectUnauthorized: false });
  });
});
