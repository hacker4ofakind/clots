import type { Store } from "../store.js";

/** The Clot whose sessions run on a ChatGPT plan. */
const CHATGPT = "engine:chatgpt-clot";

/** The Clot on the ChatGPT plan. `named` is what an old configuration's `engineTest` says: it counts once, and for a Clot whose session is not Claude Code's. */
export function chatgptClot(store: Store, named: string | undefined, exists: (clot: string) => boolean): string | undefined {
  const kept = store.getState(CHATGPT);
  if (kept !== undefined) return exists(kept) ? kept : undefined;
  if (named === undefined || !exists(named)) return undefined;
  const session = store.activeSession(named);
  if (session?.started && !store.engine.get(session.id)) return undefined;
  store.setState(CHATGPT, named);
  return named;
}

/** The Clot on the ChatGPT plan was deleted: one made later with its name is another. */
export function forgetChatgptClot(store: Store, clot: string): void {
  store.deleteStateIf(CHATGPT, clot);
}
