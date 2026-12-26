import { expect, test } from 'bun:test'
import { createComputerLinkRequester } from '@/services/computer-link/requester'

test('computer link accepts a relay answer after the old 15-second caller budget', async () => {
  const api = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch() {
      await Bun.sleep(16_000)
      return Response.json({ status: 'unavailable', reason: 'computer_offline', message: 'Your computer is offline.' })
    },
  })
  const requester = createComputerLinkRequester(() => ({ apiUrl: `http://127.0.0.1:${api.port}/v1`, sandboxToken: 'test-token' }))
  try {
    const answer = new Promise<string>((resolve) => requester.onUnavailable((value) => resolve(value.reason)))
    requester.request()
    expect(await answer).toBe('computer_offline')
  } finally {
    requester.stop()
    api.stop(true)
  }
}, 20_000)
