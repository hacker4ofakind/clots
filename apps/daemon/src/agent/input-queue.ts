/**
 * The stream of user messages fed to a running turn. Once closed it accepts
 * nothing more: the process is on its way out, and a message pushed then
 * would never be read. A held queue takes messages but gives none until it is
 * released: the turn's first request waits for what the session must have first.
 */
export class InputQueue<T> implements AsyncIterable<T> {
  private items: T[];
  private closed = false;
  private held: boolean;
  private wake?: () => void;

  constructor(initial: T[] = [], o: { held?: boolean } = {}) {
    this.items = [...initial];
    this.held = o.held === true;
  }

  /** Returns false when the queue has been closed and the item was not accepted. */
  push(item: T): boolean {
    if (this.closed) return false;
    this.items.push(item);
    this.wake?.();
    return true;
  }

  /** Lets a held queue give its messages, in the order they came. */
  release(): void {
    this.held = false;
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  /** Closes a held queue and drops what waits in it: nothing of it is ever given. */
  discard(): void {
    this.items = [];
    this.close();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void> {
    while (true) {
      while (!this.held && this.items.length > 0) yield this.items.shift()!;
      if (this.closed) return;
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}
