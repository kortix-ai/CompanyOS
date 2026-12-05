/**
 * A per-process budget of paths: the loads in flight of the config version
 * routes (a list's sample of a version's changes, a detail's changed paths
 * and its files and diff) hold paths against one ceiling, so the paths they
 * hold in one process together never pass it, however many requests run.
 *
 * - `hold(n, signal)` resolves once `n` paths fit, with the function that
 *   gives them back; a second call of it gives back nothing.
 * - First come, first served: an ask waits while an ask before it waits, so
 *   small asks never pass a large one for ever.
 * - A wait stops when its signal aborts: it rejects with the signal's reason
 *   and leaves the queue, and an ask behind it that fits then is granted. A
 *   signal that aborted already holds nothing.
 * - An ask over the ceiling could never fit: a RangeError at once.
 */
export class PathBudget {
  private held = 0;
  private readonly queue: Array<{ n: number; grant: () => void }> = [];

  constructor(readonly max: number) {}

  /** The paths held now. */
  get inUse(): number {
    return this.held;
  }

  /** The asks that wait. */
  get waiting(): number {
    return this.queue.length;
  }

  /** Hold `n` paths once they fit; the function it resolves with gives them back. */
  hold(n: number, signal?: AbortSignal): Promise<() => void> {
    if (!Number.isInteger(n) || n < 0 || n > this.max) return Promise.reject(new RangeError(`An ask of ${n} paths never fits in a budget of ${this.max}.`));
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.queue.length === 0 && this.held + n <= this.max) {
      this.held += n;
      return Promise.resolve(this.giveBack(n));
    }
    return new Promise<() => void>((resolve, reject) => {
      const onAbort = () => {
        const at = this.queue.indexOf(ask);
        if (at < 0) return;
        this.queue.splice(at, 1);
        reject(signal!.reason);
        this.drain();
      };
      const ask = {
        n,
        grant: () => {
          signal?.removeEventListener('abort', onAbort);
          this.held += n;
          resolve(this.giveBack(n));
        },
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queue.push(ask);
    });
  }

  private giveBack(n: number): () => void {
    let given = false;
    return () => {
      if (given) return;
      given = true;
      this.held -= n;
      this.drain();
    };
  }

  /** Grant the asks at the head of the queue while they fit. */
  private drain(): void {
    while (this.queue.length > 0 && this.held + this.queue[0]!.n <= this.max) this.queue.shift()!.grant();
  }
}
