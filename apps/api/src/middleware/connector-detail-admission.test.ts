import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { admitConnectorDetail } from './connector-detail-admission';
import { deadlineGuard, markDeadlineServed } from './request-deadline';

test('a request its deadline answered keeps the permit until the handler settles', async () => {
  const read = Promise.withResolvers<void>();
  let fire = () => {};
  const app = new Hono();
  app.use('/bounded', deadlineGuard(1, markDeadlineServed, { set: (expire) => { fire = expire; return setTimeout(() => {}, 0); }, clear: clearTimeout }));
  app.use('*', admitConnectorDetail);
  app.get('/bounded', async (c) => { await read.promise; return c.text('late'); });
  app.get('/next', (c) => c.text('ok'));

  const bounded = app.request('/bounded');
  fire();
  expect((await bounded).status).toBe(503);
  expect((await app.request('/next')).status).toBe(429);

  read.resolve();
  await Bun.sleep(0);
  expect((await app.request('/next')).status).toBe(200);
});
