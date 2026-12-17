"use client";

import { useSyncExternalStore } from "react";

/**
 * TEMPORARY, to be deleted with the direction that loses: which of two designs of a memory proposal's choice the card shows.
 * "a" is the questionnaire, "b" the three buttons with a Confirm that is always there. `?card=a` or `?card=b` on any page picks
 * one and keeps it in this browser; with neither, it is "b".
 */
export type CardDirection = "a" | "b";

const KEY = "clots:card-direction";

function read(): CardDirection {
  try {
    const asked = new URLSearchParams(location.search).get("card");
    if (asked === "a" || asked === "b") {
      localStorage.setItem(KEY, asked);
      return asked;
    }
    return localStorage.getItem(KEY) === "a" ? "a" : "b";
  } catch {
    return "b";
  }
}

export const useCardDirection = (): CardDirection =>
  useSyncExternalStore(
    () => () => undefined,
    read,
    () => "b",
  );
