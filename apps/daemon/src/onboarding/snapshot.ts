import type { Step } from "@clots/ui-api-schemas";
import type { Store } from "../store.js";
import type { Answers } from "./script.js";

/**
 * Onboarding's state: two values in `state`. `onboarding:chat` is one versioned snapshot of a chat under way, always written whole;
 * `onboarding:done` says it is over for good. The setup checklist keeps keys of its own under `onboarding:`, so nothing here ever
 * clears by prefix.
 */
const CHAT_KEY = "onboarding:chat";
const DONE_KEY = "onboarding:done";
const VERSION = 1;

export interface Snapshot {
  v: typeof VERSION;
  /** The Clot that talks the user through setup: the first one when it began, which the rail's order no longer decides. */
  clot: string;
  step: Step;
  /** Raised each time a card is posted, so every posting has a message ID of its own. */
  gen: number;
  /** The ID of the message that holds the live card. */
  card: string;
  answers: Answers;
  heldNotes: string[];
  /** How many held notices were dropped to stay within the limit. */
  droppedNotes?: number;
}

/** What is still of use once onboarding is over: the project Clot, whose build card can still ask to try again. */
export interface DoneRecord {
  project?: Answers["project"];
}

const parse = <T>(text: string): T | undefined => {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
};

export const isDone = (store: Store): boolean => store.getState(DONE_KEY) !== undefined;

export const doneRecord = (store: Store): DoneRecord => parse<DoneRecord>(store.getState(DONE_KEY) ?? "{}") ?? {};

/** Ends onboarding for good. */
export function writeDone(store: Store, record: DoneRecord = {}): void {
  store.inTransaction(() => {
    store.setState(DONE_KEY, JSON.stringify(record));
    store.deleteState(CHAT_KEY);
  });
}

export function writeSnapshot(store: Store, snapshot: Snapshot): void {
  store.setState(CHAT_KEY, JSON.stringify(snapshot));
}

/**
 * The chat under way, or undefined with none. A snapshot this version cannot read (written by a newer or an older one) ends
 * onboarding: it is never guessed at.
 */
export function readSnapshot(store: Store): Snapshot | undefined {
  const text = store.getState(CHAT_KEY);
  if (text === undefined || isDone(store)) return undefined;
  const snapshot = parse<Snapshot>(text);
  if (snapshot?.v === VERSION) return snapshot;
  console.warn("[onboarding] the stored setup chat is of a version this daemon does not know: setup is over");
  writeDone(store);
  return undefined;
}

export const newSnapshot = (o: Pick<Snapshot, "clot" | "step" | "gen" | "card" | "answers">): Snapshot => ({ v: VERSION, ...o, heldNotes: [] });
