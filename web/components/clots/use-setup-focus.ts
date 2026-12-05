"use client";

import { useEffect, useRef, type RefObject } from "react";
import type { ComposerHandle } from "./composer";

/** A card's first control: not the links in its words. */
const CONTROL = "input:not([type=hidden]):not([hidden]):not([disabled]), textarea:not([disabled]), button:not([disabled]), [role=radio]:not([disabled])";
const LOOK_MS = 100;
const LOOKS = 30;

/**
 * Where the keyboard goes during the setup chat: to the first control of each new live card (which may draw its controls a moment
 * after it arrives), and back to the message box when setup ends.
 */
export function useSetupFocus({ settingUp, card, scroller, composer }: { settingUp: boolean; card: string | undefined; scroller: RefObject<HTMLElement | null>; composer: RefObject<ComposerHandle | null> }): void {
  const focused = useRef<string>(undefined);
  useEffect(() => {
    if (card === undefined || focused.current === card) return;
    let looks = 0;
    const timer = setInterval(() => {
      const control = scroller.current?.querySelector(`[data-setup-message="${CSS.escape(card)}"][data-state="live"]`)?.querySelector<HTMLElement>(CONTROL);
      if (control) {
        control.focus({ preventScroll: true });
        focused.current = card;
      }
      if (control || (looks += 1) >= LOOKS) clearInterval(timer);
    }, LOOK_MS);
    return () => clearInterval(timer);
  }, [card, scroller]);

  const was = useRef(settingUp);
  useEffect(() => {
    if (was.current && !settingUp) composer.current?.focus();
    was.current = settingUp;
  }, [settingUp, composer]);
}
