import type { NativeRules } from "./rules.js";

/**
 * Claude Code's rules reach a session only through `applyFlagSettings`: one given in the query's `settings` option could not be taken
 * back while the session runs (see scripts/spike-permissions.ts). Each push carries the whole list, which replaces the one before.
 */
export interface Pushable {
  applyFlagSettings(settings: { permissions: NativeRules }): Promise<void>;
}

/** How long a running session gets to take a change. */
export const PUSH_TIMEOUT_MS = 5_000;
/** How long a new session gets to take its rules: its process is still starting. */
export const FIRST_PUSH_TIMEOUT_MS = 60_000;

export async function pushRules(session: Pushable, rules: NativeRules, timeoutMs = PUSH_TIMEOUT_MS): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      session.applyFlagSettings({ permissions: rules }),
      new Promise<never>((_resolve, reject) => (timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs))),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Every running session, so that a change to the rules reaches it at once. */
export class LiveQueries {
  private sessions = new Map<Pushable, { clot: string; denyOnly: boolean }>();

  /** Returns what takes the session out again. A `denyOnly` session cannot put anything to the user, so it gets no ask rules. */
  register(clot: string, session: Pushable, o: { denyOnly?: boolean } = {}): () => void {
    this.sessions.set(session, { clot, denyOnly: o.denyOnly === true });
    return () => void this.sessions.delete(session);
  }

  /** Gives every running session of these Clots its rules as they are now. A push that fails is logged: the session has them from its next turn. Returns how many failed. */
  async push(clots: string[] | "all", rulesFor: (clot: string) => NativeRules): Promise<number> {
    const wanted = [...this.sessions].filter(([, s]) => clots === "all" || clots.includes(s.clot));
    const taken = await Promise.all(
      wanted.map(([session, { clot, denyOnly }]) => {
        const rules = rulesFor(clot);
        return pushRules(session, denyOnly ? { ask: [], deny: rules.deny } : rules).then(
          () => true,
          (error) => (console.warn(`[${clot}] a running session did not take the new permission rules: ${error instanceof Error ? error.message : String(error)}`), false),
        );
      }),
    );
    return taken.filter((ok) => !ok).length;
  }
}
