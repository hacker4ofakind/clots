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

/** Starts a discussion of a card. Given only while the chat's session waits for answers on its cards. */
export const DiscussContext = createContext<((target: DiscussionTarget) => void) | undefined>(undefined);

export const useDiscuss = () => useContext(DiscussContext);
