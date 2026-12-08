"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { SpinnerIcon } from "@phosphor-icons/react";
import { cn } from "@/lib/utils";
import { coverLayout, HIDDEN_CLOSE_MS, reconnectDelay, type Size } from "./stream-math";
import { useInputReport } from "./use-browser";

/** The user's own cursor over the picture while the Clot has the browser: a small ring, not an arrow. noVNC sets its cursor inline, hence !important. */
const RING_CURSOR = `[data-stream-screen][data-view-only] canvas { cursor: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='22' height='22'%3E%3Ccircle cx='11' cy='11' r='8' fill='none' stroke='white' stroke-width='4'/%3E%3Ccircle cx='11' cy='11' r='8' fill='none' stroke='%23111' stroke-width='2'/%3E%3C/svg%3E") 11 11, crosshair !important; }`;

type Link = "connecting" | "up" | "reconnecting" | "paused";

/** The relay's address: the web app's own host, which forwards to the daemon (the browser never talks to the daemon). */
function streamUrl(clot: string): string {
  const scheme = window.location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${window.location.host}/api/d/clots/${encodeURIComponent(clot)}/browser/stream`;
}

/**
 * The Clot's screen, drawn by noVNC straight into the pane (no iframe, no controls of its own). The picture covers the pane: the screen
 * is scaled until it fills both sides, centred, and what overflows is cropped, so a wider pane shows more. noVNC scales to its container,
 * so the container is given the covering size and clipped to the pane. View-only until `control` (the relay drops input anyway). noVNC hides the local cursor over its canvas (the Clot's own pointer is drawn in the picture); that is right
 * while the user steers, and wrong while the Clot does, so without control the user's cursor is a small ring, which cannot be mistaken for
 * the Clot's arrow (the rule below). It is only how the cursor looks: view-only sends the browser no pointer events.
 * A broken stream is opened again after a growing wait with a "Reconnecting" overlay; a page hidden for a minute closes it.
 */
export function Stream({ clot, control }: { clot: string; control: boolean }) {
  const area = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<{ viewOnly: boolean; focus: () => void; clipboardPasteFrom: (text: string) => void; sendKey: (keysym: number, code: string | null, down?: boolean) => void }>(undefined);
  const controlRef = useRef(control);
  useEffect(() => {
    controlRef.current = control;
  }, [control]);
  const [pane, setPane] = useState<Size>({ width: 0, height: 0 });
  const [link, setLink] = useState<Link>("connecting");

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const measure = () => setPane({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useInputReport(clot, area, control);

  useEffect(() => {
    let stopped = false;
    let rfb: InstanceType<typeof import("@novnc/novnc").default> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let hidden: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;

    const close = () => {
      clearTimeout(retry);
      const old = rfb;
      rfb = undefined;
      rfbRef.current = undefined;
      old?.disconnect();
    };
    const open = async () => {
      if (stopped || rfb || !host.current) return;
      setLink(attempt === 0 ? "connecting" : "reconnecting");
      const { default: RFB } = await import("@novnc/novnc");
      if (stopped || rfb || !host.current) return;
      const next = new RFB(host.current, streamUrl(clot));
      next.scaleViewport = true;
      next.qualityLevel = 8;
      next.compressionLevel = 2;
      next.viewOnly = !controlRef.current;
      next.background = "transparent";
      rfb = next;
      rfbRef.current = next;
      // Text copied in the browser goes to the user's clipboard, while the user has control (the relay lets the request through only then).
      next.addEventListener("clipboard", (event) => {
        const detail = (event as CustomEvent<{ text: string }>).detail;
        if (!controlRef.current) return;
        void navigator.clipboard?.writeText(detail.text).catch(() => undefined);
      });
      next.addEventListener("connect", () => {
        attempt = 0;
        setLink("up");
        if (controlRef.current) next.focus();
      });
      next.addEventListener("disconnect", () => {
        if (rfb !== next) return;
        rfb = undefined;
        rfbRef.current = undefined;
        if (stopped || document.hidden) return;
        setLink("reconnecting");
        retry = setTimeout(() => void open(), reconnectDelay(attempt));
        attempt += 1;
      });
    };
    const onVisibility = () => {
      if (document.hidden) {
        hidden = setTimeout(() => {
          close();
          setLink("paused");
        }, HIDDEN_CLOSE_MS);
      } else {
        clearTimeout(hidden);
        attempt = 0;
        void open();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    void open();
    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", onVisibility);
      clearTimeout(hidden);
      close();
    };
  }, [clot]);

  // Input is the relay's to allow; this only makes the viewer send it (and take the keyboard) while the user has control.
  useEffect(() => {
    const rfb = rfbRef.current;
    if (!rfb) return;
    rfb.viewOnly = !control;
    if (control) rfb.focus();
  }, [control, link]);

  // Paste: noVNC stops the paste keystroke, so the page would never get a paste event. The keystroke is kept from noVNC but not cancelled, so the
  // browser still fires its own paste event (no permission prompt); that event's text goes to the remote clipboard, then the keystroke is sent on.
  // Only while the user has control. The text is never stored or logged: it is often a password.
  useEffect(() => {
    const el = area.current;
    if (!el || !control) return;
    const CTRL = 0xffe3;
    const SHIFT = 0xffe1;
    let chord: { shift: boolean; insert: boolean } | undefined;
    const onKey = (event: KeyboardEvent) => {
      const insert = event.key === "Insert" && event.shiftKey && !event.ctrlKey && !event.metaKey;
      const paste = event.key.toLowerCase() === "v" && (event.ctrlKey || event.metaKey) && !event.altKey;
      if (!insert && !paste) return;
      chord = { shift: event.shiftKey, insert };
      event.stopImmediatePropagation();
    };
    const send = (c: { shift: boolean; insert: boolean }) => {
      const rfb = rfbRef.current;
      if (!rfb) return;
      const keys: [number, string][] = c.insert ? [[SHIFT, "ShiftLeft"], [0xff63, "Insert"]] : [[CTRL, "ControlLeft"], ...(c.shift ? [[SHIFT, "ShiftLeft"] as [number, string]] : []), [c.shift ? 0x56 : 0x76, "KeyV"]];
      for (const [sym, code] of keys) rfb.sendKey(sym, code, true);
      for (const [sym, code] of [...keys].reverse()) rfb.sendKey(sym, code, false);
    };
    const onPaste = (event: ClipboardEvent) => {
      const text = event.clipboardData?.getData("text/plain");
      const c = chord;
      chord = undefined;
      // Only a paste meant for the view: after its keystroke, or into the view itself (not the chat's composer).
      if (!text || (!c && !el.contains(event.target as Node))) return;
      event.preventDefault();
      rfbRef.current?.clipboardPasteFrom(text);
      // From the context menu there is no keystroke: the text is on the remote clipboard for its own paste.
      if (c) setTimeout(() => send(c), 60);
    };
    el.addEventListener("keydown", onKey, true);
    document.addEventListener("paste", onPaste);
    return () => {
      el.removeEventListener("keydown", onKey, true);
      document.removeEventListener("paste", onPaste);
    };
  }, [control]);

  const layout = coverLayout(pane);
  return (
    <div ref={area} data-stream data-link={link} className="relative size-full overflow-hidden bg-muted">
      <div ref={host} data-stream-screen data-view-only={control ? undefined : ""} className={cn("absolute", control ? "cursor-text" : "cursor-default")} style={{ left: layout.left, top: layout.top, width: layout.width, height: layout.height }} />
      {control ? null : <style>{RING_CURSOR}</style>}
      {link !== "up" ? (
        <div role="status" className="absolute inset-0 grid place-items-center bg-background/70 text-body text-muted-foreground backdrop-blur-[1px]">
          <p className="flex items-center gap-2">
            {link === "paused" ? null : <SpinnerIcon className="size-4 animate-spin" aria-hidden />}
            {link === "connecting" ? "Connecting" : link === "reconnecting" ? "Reconnecting" : "Paused while this page was hidden"}
          </p>
        </div>
      ) : null}
    </div>
  );
}
