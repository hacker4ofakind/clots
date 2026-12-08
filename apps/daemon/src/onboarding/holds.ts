import type { Store } from "../store.js";
import { readSnapshot, writeSnapshot, type Snapshot } from "./snapshot.js";

/**
 * What waits while onboarding runs: the first Clot's queue (the Clot asks `running` before it starts anything) and the notices about
 * it, kept in the snapshot until the end.
 */
const HELD_MAX = 50;

/** Keeps a notice for after onboarding; false when it is not this Clot's chat that is locked, so it is posted now. */
export function holdNote(store: Store, clot: string, text: string): boolean {
  const snapshot = readSnapshot(store);
  if (snapshot?.clot !== clot) return false;
  const heldNotes = [...snapshot.heldNotes, text];
  const over = Math.max(0, heldNotes.length - HELD_MAX);
  writeSnapshot(store, { ...snapshot, heldNotes: heldNotes.slice(over), ...(over > 0 ? { droppedNotes: (snapshot.droppedNotes ?? 0) + over } : {}) });
  return true;
}

/** The held notices as they are posted at the end, with a line for what had to be dropped. */
export function releasedNotes(snapshot: Snapshot): string[] {
  const dropped = snapshot.droppedNotes ?? 0;
  return [...snapshot.heldNotes, ...(dropped === 0 ? [] : [`${dropped} earlier ${dropped === 1 ? "notice from during setup is" : "notices from during setup are"} not shown.`])];
}
