/**
 * A per-process memo of immutable reads (the config version routes keep what
 * they read of a version): a least recently used map of promises, bounded by
 * entries AND by bytes.
 *
 * - An entry counts its bytes (`weigh`) once its load resolves; a load in
 *   flight counts as an entry of 0 bytes.
 * - A load that rejects, or whose value `keep` refuses, leaves the memo: the
 *   next request loads again.
 * - When either bound is passed, the least recently used entries leave first.
 *   A value heavier than the byte bound alone is never kept.
 * - A load settles on its own entry only: a key that was evicted and loaded
 *   again while the first load was in flight keeps the second load.
 * - Requests share a load in flight, each with its own `signal` (its
 *   deadline). A caller whose signal aborts stops waiting at once, with the
 *   signal's reason. The load's own signal aborts when every caller that
 *   waits with a signal has stopped, unless a caller without a signal waits
 *   on it: one request's deadline never stops a load another request still
 *   waits for. A load that stops leaves the memo at once, so no later caller
 *   waits on it.
 */
interface Entry<T> {
  value: Promise<T>;
  bytes: number;
  settled: boolean;
  /** Callers that wait on the load in flight with a signal. */
  waiting: number;
  /** A caller without a signal waits on it: the load never stops. */
  pinned: boolean;
  stop: AbortController;
}

export class VersionMemo<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private kept = 0;

  constructor(
    private readonly bounds: { entries: number; bytes: number },
    private readonly weigh: (value: T) => number,
  ) {}

  /**
   * The memoized value of `key`, else `load(signal)`'s; `keep` decides whether
   * a loaded value is kept (default: always). `signal` ends this caller's wait
   * (see the header); a caller whose signal aborted already starts no load.
   */
  get(key: string, load: (signal: AbortSignal) => Promise<T>, keep: (value: T) => boolean = () => true, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return this.wait(key, hit, signal);
    }
    const stop = new AbortController();
    const entry: Entry<T> = { value: load(stop.signal), bytes: 0, settled: false, waiting: 0, pinned: false, stop };
    this.entries.set(key, entry);
    this.evict();
    entry.value.then(
      (value) => {
        entry.settled = true;
        if (this.entries.get(key) !== entry) return;
        let bytes = Number.POSITIVE_INFINITY;
        try {
          if (keep(value)) bytes = this.weigh(value);
        } catch {
          // A value it cannot weigh is not kept.
        }
        if (!(bytes <= this.bounds.bytes)) {
          this.entries.delete(key);
          return;
        }
        entry.bytes = bytes;
        this.kept += bytes;
        this.evict();
      },
      () => {
        entry.settled = true;
        if (this.entries.get(key) === entry) this.entries.delete(key);
      },
    );
    return this.wait(key, entry, signal);
  }

  /** Entries kept or in flight. */
  get size(): number {
    return this.entries.size;
  }

  /** The bytes of the entries kept. */
  get bytes(): number {
    return this.kept;
  }

  /** Whether `key` is kept or in flight. */
  has(key: string): boolean {
    return this.entries.has(key);
  }

  clear(): void {
    this.entries.clear();
    this.kept = 0;
  }

  /** `entry`'s value for one caller, or its `signal`'s reason once that aborts first. */
  private wait(key: string, entry: Entry<T>, signal: AbortSignal | undefined): Promise<T> {
    if (entry.settled) return entry.value;
    if (!signal) {
      entry.pinned = true;
      return entry.value;
    }
    entry.waiting++;
    return new Promise<T>((resolve, reject) => {
      let waits = true;
      const leave = () => {
        if (!waits) return false;
        waits = false;
        entry.waiting--;
        signal.removeEventListener('abort', onAbort);
        return true;
      };
      const onAbort = () => {
        if (!leave()) return;
        if (entry.waiting === 0 && !entry.pinned && !entry.settled) {
          if (this.entries.get(key) === entry) this.entries.delete(key);
          entry.stop.abort(signal.reason);
        }
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      entry.value.then(
        (value) => {
          leave();
          resolve(value);
        },
        (err: unknown) => {
          leave();
          reject(err);
        },
      );
    });
  }

  /** Least recently used first, until both bounds hold. */
  private evict(): void {
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.bounds.entries && this.kept <= this.bounds.bytes) return;
      this.entries.delete(key);
      this.kept -= entry.bytes;
    }
  }
}
