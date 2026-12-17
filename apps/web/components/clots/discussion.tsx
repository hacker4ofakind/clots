"use client";

import { createContext, useContext } from "react";

/** The memory card a message is about: its proposal and the revision shown, and the memory's name. */
export interface DiscussionTarget {
  proposal: number;
  revision: number;
  title: string;
}

/** What an unsent comment about a card is kept under, apart from the chat's own draft. */
export const discussionDraftKey = (clot: string, target: Pick<DiscussionTarget, "proposal" | "revision">): string => `${clot}:discuss:${target.proposal}:${target.revision}`;

/** The card being discussed and the decision window it was chosen in. */
export type PickedDiscussion = DiscussionTarget & { window: number };

/** Looking at localStorage can throw where storage is blocked: then nothing is kept and the choice lives in the page. */
const browserStore = (): Storage | undefined => {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
};

const pickedKey = (clot: string): string => `discussing:${clot}`;

/** Which card was being discussed, kept so that a reload or a visit elsewhere can still offer back an unsent comment. */
export function readPicked(clot: string, store: Pick<Storage, "getItem"> | undefined = browserStore()): PickedDiscussion | undefined {
  return parsePicked(pickedRaw(clot, store));
}

/** The stored text itself, for a store that compares it by value. */
export function pickedRaw(clot: string, store: Pick<Storage, "getItem"> | undefined = browserStore()): string {
  try {
    return store?.getItem(pickedKey(clot)) ?? "";
  } catch {
    return "";
  }
}

export function parsePicked(raw: string): PickedDiscussion | undefined {
  try {
    const value: unknown = JSON.parse(raw === "" ? "null" : raw);
    const p = value as Partial<PickedDiscussion> | null;
    return p && typeof p.proposal === "number" && typeof p.revision === "number" && typeof p.title === "string" && typeof p.window === "number" ? { proposal: p.proposal, revision: p.revision, title: p.title, window: p.window } : undefined;
  } catch {
    return undefined;
  }
}

export function writePicked(clot: string, picked: PickedDiscussion | undefined, store: Pick<Storage, "setItem" | "removeItem"> | undefined = browserStore()): void {
  try {
    if (picked) store?.setItem(pickedKey(clot), JSON.stringify(picked));
    else store?.removeItem(pickedKey(clot));
  } catch {
    // Storage is blocked or full: the comment is still kept under its own draft key, only the pointer is lost.
  }
}

/** Starts a discussion of a card. Given only while the chat's session waits for answers on its cards. */
export const DiscussContext = createContext<((target: DiscussionTarget) => void) | undefined>(undefined);

export const useDiscuss = () => useContext(DiscussContext);
