"use client";

import type { KeyboardEvent } from "react";
import type { Resolved } from "../ctx";

/** The handlers an element's `click`, `hover`, `focus` and `blur` attributes stand for. A click on something that is no button also makes it one for the keyboard. */
export function events(r: Resolved, interactive = false) {
  const click = r.events.click;
  return {
    onClick: click ? () => click() : undefined,
    onMouseEnter: r.events.hover ? () => r.events.hover!() : undefined,
    onFocus: r.events.focus ? () => r.events.focus!() : undefined,
    onBlur: r.events.blur ? () => r.events.blur!() : undefined,
    ...(click && !interactive
      ? {
          role: "button" as const,
          tabIndex: 0,
          onKeyDown: (e: KeyboardEvent) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              click();
            }
          },
        }
      : {}),
  };
}

/** The style and the class every drawn element takes from its attributes. */
export function boxProps(r: Resolved) {
  return { style: r.style, className: r.className };
}

export const str = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
