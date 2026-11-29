/**
 * Keeps what the user changes in a Clapboard (its `stored()` variables) safe. A change is sent 500 ms after it is made, together with
 * any that came meanwhile; one still waiting when the page is hidden or closed is sent at once with a request that outlives the page.
 * Each change carries the time it was made on this device: the daemon keeps the newest write of a variable, so two requests that
 * arrive out of order, or the same change sent twice, end the same way.
 *
 * A change is also written to the device's own storage the moment it is made, and stays there until a request that carried it has
 * been answered. A page that is closed or reloaded with a request still on the way (one the browser may cut off, or one the new page's
 * own read of the state can overtake) therefore loses nothing: the next page finds the change in storage, shows it, and sends it again.
 */
export interface StoredChange {
  name: string;
  value: unknown;
  at: number;
}

export interface StoredSyncDeps {
  /** Sends the changes the usual way; a rejection keeps them for the next try. */
  send: (changes: StoredChange[]) => Promise<void>;
  /** Sends them in a request that survives the page going away (`fetch` with `keepalive`). A rejection keeps them. */
  sendNow: (changes: StoredChange[]) => Promise<void> | void;
  /** A timer: injected, so a test can run time by hand. */
  schedule: (fn: () => void, ms: number) => unknown;
  cancel: (handle: unknown) => void;
  now: () => number;
  /** The device's own copy of the changes no answered request has carried yet; absent when there is no storage. */
  store?: { load: () => StoredChange[]; save: (changes: StoredChange[]) => void };
}

export const STORED_DEBOUNCE_MS = 500;
/** A change found in storage this young is shown over what the daemon says on load; an older one is only sent again (the daemon keeps the newest). */
export const STORED_RECENT_MS = 60_000;

export class StoredSync {
  private pending = new Map<string, { value: unknown; at: number }>();
  /** Taken from `pending` and on its way, not answered yet. */
  private inflight = new Map<string, { value: unknown; at: number }>();
  /** What the device's storage holds: every change no answered request has carried yet. */
  private unacked = new Map<string, { value: unknown; at: number }>();
  private timer: unknown;
  private sending = false;

  constructor(private d: StoredSyncDeps) {}

  /** A variable changed. */
  change(name: string, value: unknown): void {
    const c = { value, at: this.d.now() };
    this.pending.set(name, c);
    this.unacked.set(name, c);
    this.save();
    this.timer ??= this.d.schedule(() => void this.flush(), STORED_DEBOUNCE_MS);
  }

  /**
   * Called once when the page starts: the changes an earlier page left in storage are put back to be sent, and the ones made lately are
   * returned, for the page to show over the values it read from the daemon (that read may have come before the earlier page's request did).
   */
  recover(): StoredChange[] {
    let found: StoredChange[] = [];
    try {
      found = this.d.store?.load() ?? [];
    } catch {
      return [];
    }
    const recent: StoredChange[] = [];
    for (const c of found) {
      const mine = this.unacked.get(c.name);
      if (mine && mine.at >= c.at) continue;
      this.unacked.set(c.name, { value: c.value, at: c.at });
      this.pending.set(c.name, { value: c.value, at: c.at });
      if (this.d.now() - c.at < STORED_RECENT_MS) recent.push(c);
    }
    // What was adopted is kept under this page's own storage right away.
    if (found.length > 0) this.save();
    if (this.pending.size > 0) this.timer ??= this.d.schedule(() => void this.flush(), 0);
    return recent;
  }

  private save(): void {
    try {
      this.d.store?.save([...this.unacked].map(([name, c]) => ({ name, ...c })));
    } catch {
      // No storage (a private window, a full disk): the requests still go.
    }
  }

  private take(): StoredChange[] {
    const changes = [...this.pending].map(([name, c]) => ({ name, ...c }));
    this.pending.clear();
    return changes;
  }

  private clear(): void {
    if (this.timer !== undefined) this.d.cancel(this.timer);
    this.timer = undefined;
  }

  /** A request that carried `changes` was answered: what storage holds for them goes, unless the variable changed again since. */
  private acknowledge(changes: StoredChange[]): void {
    for (const c of changes) if (this.unacked.get(c.name)?.at === c.at) this.unacked.delete(c.name);
    this.save();
  }

  /** Sends what is waiting. A failure puts the changes back (unless something newer came for the variable), to go with the next flush. */
  async flush(): Promise<void> {
    this.clear();
    if (this.sending || this.pending.size === 0) return;
    const changes = this.take();
    for (const c of changes) this.inflight.set(c.name, { value: c.value, at: c.at });
    this.sending = true;
    try {
      await this.d.send(changes);
      this.acknowledge(changes);
    } catch {
      for (const c of changes) if (!this.pending.has(c.name)) this.pending.set(c.name, { value: c.value, at: c.at });
      this.timer ??= this.d.schedule(() => void this.flush(), STORED_DEBOUNCE_MS * 10);
    } finally {
      this.sending = false;
      for (const c of changes) if (this.inflight.get(c.name)?.at === c.at) this.inflight.delete(c.name);
      // A change made while this request was on the way waits for the next one: it must not be stranded because the timer had fired already.
      if (this.pending.size > 0) this.timer ??= this.d.schedule(() => void this.flush(), STORED_DEBOUNCE_MS);
    }
  }

  /**
   * The page is being hidden or closed: what waits, and what is on the way (the browser may cut that request off), is sent now in a request that
   * does not depend on the page. The daemon keeps the newest write of a variable, so sending a change twice does no harm.
   */
  flushNow(): void {
    this.clear();
    const all = new Map([...this.inflight, ...this.pending]);
    if (all.size === 0) return;
    // A browser lets a page leave behind only 64 KB of such requests in all: one is sent, and the rest stays in storage and goes the usual way.
    const [changes = [], ...later] = chunkChanges([...all].map(([name, c]) => ({ name, ...c })));
    this.pending.clear();
    for (const c of later.flat()) this.pending.set(c.name, { value: c.value, at: c.at });
    if (this.pending.size > 0) this.timer ??= this.d.schedule(() => void this.flush(), STORED_DEBOUNCE_MS);
    for (const c of changes) this.inflight.set(c.name, { value: c.value, at: c.at });
    void Promise.resolve(this.d.sendNow(changes)).then(
      () => {
        this.acknowledge(changes);
        for (const c of changes) if (this.inflight.get(c.name)?.at === c.at) this.inflight.delete(c.name);
      },
      () => {
        // Kept in storage for the next page; if this page stays, the next change or flush tries again.
        for (const c of changes) if (!this.pending.has(c.name)) this.pending.set(c.name, { value: c.value, at: c.at });
        for (const c of changes) if (this.inflight.get(c.name)?.at === c.at) this.inflight.delete(c.name);
      },
    );
  }

  /** The board was taken down: what waits for it, and what storage holds, is dropped, so a board published again under the name starts clean. */
  discard(): void {
    this.clear();
    this.pending.clear();
    this.inflight.clear();
    this.unacked.clear();
    this.save();
  }

  /** Whether anything is waiting to be sent. */
  get dirty(): boolean {
    return this.pending.size > 0;
  }
}

/** The most changes, and the most JSON bytes, one request carries (the daemon takes 50 and 256 KB; a request that outlives the page, 64 KB). */
export const REQUEST_MAX_CHANGES = 50;
export const REQUEST_MAX_BYTES = 60_000;

/** Splits changes into requests the daemon accepts. One change bigger than the byte limit goes alone, and the daemon decides on it. */
export function chunkChanges(changes: StoredChange[]): StoredChange[][] {
  const out: StoredChange[][] = [];
  let current: StoredChange[] = [];
  // The request body is {"changes":[...]}: 13 bytes around the changes and a comma between them.
  let bytes = 13;
  for (const c of changes) {
    const size = new TextEncoder().encode(JSON.stringify(c)).length + 1;
    if (current.length > 0 && (current.length >= REQUEST_MAX_CHANGES || bytes + size > REQUEST_MAX_BYTES)) {
      out.push(current);
      current = [];
      bytes = 13;
    }
    current.push(c);
    bytes += size;
  }
  if (current.length > 0) out.push(current);
  return out;
}
