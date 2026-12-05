/**
 * The computer link as the daemon holds it: the link, the state of the
 * `/computer` mount, and the one status builder `GET /kortix/computer` and
 * `kortixd local status --json` both answer with.
 *
 * This file does not import the mount: `index.ts` starts it (daemon start
 * only), so the HTTP server and its tests never touch `/computer`.
 */
import type { ComputerLinkStatus } from '@kortix/api-contract/computer-link'
import { createComputerLink, isApiReason, type ComputerLink, type ComputerLinkOptions } from './link'
import type { RequesterConfig, Unavailable } from './requester'

export interface MountState {
  state: 'mounted' | 'failed' | 'none'
  detail?: string
  /** Mapped paths, in the order they were mapped. */
  mapped: string[]
}

export interface ComputerLinkService {
  link: ComputerLink
  mount: MountState
  /** What the person sees: the web header, the TUI, `kortixd local status --json`. */
  status(): ComputerLinkStatus
  /**
   * Why there is no computer, including the daemon's own reasons that the
   * status contract does not carry (an API without the route, no control
   * plane, a failed request, a dial that never came).
   */
  reason(): Unavailable | null
}

export function createComputerLinkService(config: RequesterConfig, opts: ComputerLinkOptions = {}): ComputerLinkService {
  const link = createComputerLink(config, opts)
  const mount: MountState = { state: 'none', mapped: [] }
  return {
    link,
    mount,
    reason: () => link.unavailable(),
    status() {
      const linked = link.linked()
      const hello = link.hello()
      const reason = link.unavailable()
      const since = link.since()
      return {
        linked,
        computer: hello ? { name: hello.hostname, os: hello.os, user: hello.user, home: hello.home } : null,
        allows:
          linked && hello
            ? { files: true, write: !hello.readOnly, clipboard: hello.clipboard, open: hello.open, notify: hello.notify }
            : { files: false, write: false, clipboard: false, open: false, notify: false },
        mount: mount.detail ? { state: mount.state, detail: mount.detail } : { state: mount.state },
        mapped: [...mount.mapped],
        unavailable: reason && isApiReason(reason.reason) ? { reason: reason.reason, message: reason.message } : null,
        since: since ? since.toISOString() : null,
      }
    },
  }
}
