import type { Store } from "../store.js";

/** Set once no session of Claude Code's own is left. An install from before says "claude-code", or nothing. */
const CURRENT = "engine:current";

/** The session a Clot has to begin again in the stead of: Claude Code ran it directly, and the engine has no record of it. */
export const leftSession = (clot: string): string => `engine:left:${clot}`;
/** Set while a worker's next turn is to begin a new session. */
export const afresh = (worker: string): string => `worker-afresh:${worker}`;

/**
 * For an install whose sessions Claude Code ran directly, without the engine: each Clot and each worker begins again, the Clot from its
 * last chat messages and the worker from its brief. Only marks them, all at once and before any Clot starts. `chatgpt` is the Clot whose
 * sessions were the engine's already.
 */
export function leaveClaudeCode(store: Store, chatgpt: string | undefined): void {
  const from = store.getState(CURRENT);
  if (from === "opencode") return;
  store.inTransaction(() => {
    for (const { id, clot } of store.startedSessions()) if (!store.engine.get(id)) store.setState(leftSession(clot), id);
    for (const { id, clot } of store.startedWorkers()) {
      // One that had gone back to Claude Code still has a record here, of an older session of its ID.
      if (store.engine.get(id) && (from === undefined || clot === chatgpt)) continue;
      store.setState(afresh(id), "1");
      store.engine.setAside(id);
    }
    store.deleteState("engine:move-waiting");
    store.setState(CURRENT, "opencode");
  });
}
