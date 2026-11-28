/**
 * Keeps what the user changes in a Clapboard (its `stored()` variables) safe. A change is sent 500 ms after it is made, together with
 * any that came meanwhile; one still waiting when the page is hidden or closed is sent at once with a request that outlives the page.
 * Each change carries the time it was made on this device: the daemon keeps the newest write of a variable.
 */
export interface StoredSyncDeps {
  /** Sends the changes the usual way; a rejection keeps them for the next try. */
  send: (changes: { name: string; value: unknown; at: number }[]) => Promise<void>;
  /** Sends them in a request that survives the page going away (`fetch` with `keepalive`). */
  sendNow: (changes: { name: string; value: unknown; at: number }[]) => void;
  /** A timer: injected, so a test can run time by hand. */
  schedule: (fn: () => void, ms: number) => unknown;
  cancel: (handle: unknown) => void;
  now: () => number;
}

export const STORED_DEBOUNCE_MS = 500;

export class StoredSync {
  private pending = new Map<string, { value: unknown; at: number }>();
  private timer: unknown;
  private sending = false;

  constructor(private d: StoredSyncDeps) {}

  /** A variable changed. */
  change(name: string, value: unknown): void {
    this.pending.set(name, { value, at: this.d.now() });
    if (this.timer === undefined) this.timer = this.d.schedule(() => void this.flush(), STORED_DEBOUNCE_MS);
  }

  private take(): { name: string; value: unknown; at: number }[] {
    const changes = [...this.pending].map(([name, c]) => ({ name, ...c }));
    this.pending.clear();
    return changes;
  }

  private clear(): void {
    if (this.timer !== undefined) this.d.cancel(this.timer);
    this.timer = undefined;
  }

  /** Sends what is waiting. A failure puts the changes back (unless something newer came for the variable), to go with the next flush. */
  async flush(): Promise<void> {
    this.clear();
    if (this.sending || this.pending.size === 0) return;
    const changes = this.take();
    this.sending = true;
    try {
      await this.d.send(changes);
    } catch {
      for (const c of changes) if (!this.pending.has(c.name)) this.pending.set(c.name, { value: c.value, at: c.at });
      this.timer ??= this.d.schedule(() => void this.flush(), STORED_DEBOUNCE_MS * 10);
    } finally {
      this.sending = false;
    }
  }

  /** The page is being hidden or closed: what waits is sent now, in a request that does not depend on the page. */
  flushNow(): void {
    this.clear();
    if (this.pending.size === 0) return;
    this.d.sendNow(this.take());
  }

  /** Whether anything is waiting to be sent. */
  get dirty(): boolean {
    return this.pending.size > 0;
  }
}
