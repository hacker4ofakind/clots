"use client";

import { useImperativeHandle, useLayoutEffect, useRef, useState, type ComponentProps, type PointerEvent, type Ref } from "react";
import { flushSync } from "react-dom";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

/** The command's face. The textarea, the mirror and the ruler must set it the same way, or the caret drifts. */
const MONO = "font-mono md:text-body";
/** What decides where the textarea's text falls, shared with the mirror over it. */
const TYPE = "py-1.25 text-base leading-6 md:text-chat max-md:pl-2";
const MAX_HEIGHT = 200;

type Props = Omit<ComponentProps<"textarea">, "value" | "ref"> & { /** How many characters from the start are a command. */ command: number; value: string; ref?: Ref<HTMLTextAreaElement> };

/**
 * A textarea whose command is set in mono and the rest in sans. A textarea has one font, so a mirror over it draws what is seen
 * (the two faces and the selection), and the textarea under it keeps only the caret, its own text invisible. The textarea takes
 * whichever metrics put that caret on the mirror's letters, and nothing visible changes when it switches:
 * - caret past the command: sans, its first line indented by what the mono command is wider than the same letters in sans;
 * - caret inside the command (or the pointer over it, so that a click lands on the letter under it): mono.
 * A command wider than the box would wrap differently in the two, so it is left in sans, with no mirror.
 */
export function CommandTextarea({ command, value, className, ref, onSelect, onScroll, onFocus, onBlur, onKeyDown, onClick, onPointerDown, onPointerMove, ...props }: Props) {
  const area = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const words = useRef<HTMLSpanElement>(null);
  const sans = useRef<HTMLSpanElement>(null);
  const mono = useRef<HTMLSpanElement>(null);
  const [selection, setSelection] = useState<[number, number]>([0, 0]);
  const [focused, setFocused] = useState(false);
  /** Whether the pointer that is down is over the command; null when no pointer decides. */
  const [pointed, setPointed] = useState<boolean | null>(null);
  const [widths, setWidths] = useState({ sans: 0, mono: 0, box: 0, scrollbar: 0 });
  useImperativeHandle(ref, () => area.current!, []);

  const head = value.slice(0, command);
  const [start, end] = selection;
  const mirrored = command > 0 && widths.mono <= widths.box;
  const monospaced = mirrored && (pointed ?? (start === end && start < command));
  const indent = mirrored && !monospaced ? widths.mono - widths.sans : 0;

  // A value set from outside (a chosen command, a restored message) moves the caret without a select event.
  useLayoutEffect(() => {
    const el = area.current;
    if (el) setSelection([el.selectionStart, el.selectionEnd]);
  }, [value]);

  useLayoutEffect(() => {
    if (command === 0) return;
    const measure = () => {
      const el = area.current;
      if (!el) return;
      const width = (span: HTMLElement | null) => span?.getBoundingClientRect().width ?? 0;
      const style = getComputedStyle(el);
      const next = { sans: width(sans.current), mono: width(mono.current), box: el.clientWidth - (parseFloat(style.paddingLeft) || 0), scrollbar: el.offsetWidth - el.clientWidth };
      setWidths((was) => (was.sans === next.sans && was.mono === next.mono && was.box === next.box && was.scrollbar === next.scrollbar ? was : next));
    };
    measure();
    // The faces arriving, the type size changing at the desktop breakpoint and the box resizing all move the widths.
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    for (const el of [sans.current, mono.current, area.current]) if (el) observer.observe(el);
    return () => observer.disconnect();
  }, [head, command, value]);

  // Grows with the text that is seen, which is the mirror's while there is one: the textarea may wrap otherwise while it is mono.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    const full = mirrored ? (mirror.current?.firstElementChild as HTMLElement).offsetHeight : el.scrollHeight;
    el.style.height = `${Math.min(full, MAX_HEIGHT)}px`;
    el.style.overflowY = full > MAX_HEIGHT ? "auto" : "hidden";
    if (mirror.current) mirror.current.scrollTop = el.scrollTop;
  }, [value, mirrored, widths]);

  /** The text from one index to another, with what is selected of it marked as the system marks a selection. */
  const draw = (from: number, to: number) => {
    const a = Math.min(Math.max(start, from), to);
    const b = Math.min(Math.max(end, from), to);
    if (!focused || a === b) return value.slice(from, to);
    return (
      <>
        {value.slice(from, a)}
        <span className="bg-[Highlight] text-[HighlightText]">{value.slice(a, b)}</span>
        {value.slice(b, to)}
      </>
    );
  };

  const point = (e: PointerEvent<HTMLTextAreaElement>) => {
    const box = words.current?.getBoundingClientRect();
    // Before the browser places the caret, so that it reads the letters under the pointer.
    if (box) flushSync(() => setPointed(e.clientY <= box.bottom + 4 && e.clientX <= box.right));
  };

  return (
    <div className="relative flex min-w-0 flex-1 self-center">
      <Textarea
        {...props}
        ref={area}
        value={value}
        data-command={mirrored ? head : undefined}
        spellCheck={command === 0 || value.length > command + 1}
        style={{ textIndent: indent }}
        onSelect={(e) => {
          setSelection([e.currentTarget.selectionStart, e.currentTarget.selectionEnd]);
          onSelect?.(e);
        }}
        onScroll={(e) => {
          if (mirror.current) mirror.current.scrollTop = e.currentTarget.scrollTop;
          onScroll?.(e);
        }}
        onFocus={(e) => {
          setFocused(true);
          onFocus?.(e);
        }}
        onBlur={(e) => {
          setFocused(false);
          setPointed(null);
          onBlur?.(e);
        }}
        onKeyDown={(e) => {
          setPointed(null);
          onKeyDown?.(e);
        }}
        onClick={(e) => {
          setPointed(null);
          onClick?.(e);
        }}
        onPointerDown={(e) => {
          point(e);
          onPointerDown?.(e);
        }}
        onPointerMove={(e) => {
          if (e.buttons) point(e);
          onPointerMove?.(e);
        }}
        // `transition-none`: the text must not fade between invisible and seen.
        className={cn(TYPE, "transition-none", className, mirrored && "text-transparent caret-foreground selection:bg-transparent selection:text-transparent", monospaced && MONO)}
      />
      {command > 0 ? (
        <>
          <div ref={mirror} aria-hidden data-slot="command-mirror" className={cn("pointer-events-none absolute inset-y-0 left-0 overflow-hidden", !mirrored && "invisible")} style={{ right: widths.scrollbar }}>
            <div className={cn("wrap-break-word whitespace-pre-wrap", TYPE)}>
              {/* `leading-none` leaves the line's height and baseline to the sans around it. */}
              <span ref={words} className={cn(MONO, "leading-none")}>
                {draw(0, command)}
              </span>
              {draw(command, value.length)}
              {/* A last line break has no height of its own. */}
              {value.endsWith("\n") ? " " : null}
            </div>
          </div>
          <span aria-hidden className="pointer-events-none invisible absolute top-0 left-0 h-0 w-0 overflow-hidden">
            <span ref={sans} className="block w-max text-base whitespace-pre md:text-chat">
              {head}
            </span>
            <span ref={mono} className={cn("block w-max text-base whitespace-pre", MONO)}>
              {head}
            </span>
          </span>
        </>
      ) : null}
    </div>
  );
}
