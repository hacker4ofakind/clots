"use client";

import { createContext, useContext } from "react";

/** Fetches the open chat's messages again: for a card or widget that learns it is out of date. */
export const ChatRefetch = createContext<() => Promise<void>>(async () => undefined);
export const useChatRefetch = () => useContext(ChatRefetch);
