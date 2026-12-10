"use client";

import { useLayoutEffect, useRef, useState, type ComponentType, type Ref } from "react";
import { ArrowCounterClockwiseIcon, ArrowsClockwiseIcon, CalendarBlankIcon, CreditCardIcon, FolderSimpleIcon, LightningIcon, ListChecksIcon, ShieldCheckIcon, TerminalWindowIcon, XIcon, type IconProps } from "@phosphor-icons/react";
import type { CommandInfo } from "@clots/ui-api-schemas";
import { AnimatePresence, motion, useIsPresent, useReducedMotion, type MotionValue, type Transition } from "motion/react";
import { Command, CommandItem, CommandList } from "@/components/ui/command";
import { cn } from "@/lib/utils";

/** A command matches what was typed as a prefix, or else as letters in order. Returns what to show in bold, or undefined for no match. */
export function fuzzy(name: string, query: string): { score: number; bold: number[] } | undefined {
  const q = query.toLowerCase();
  const n = name.toLowerCase();
  if (q === "") return { score: 0, bold: [] };
  if (n.startsWith(q)) return { score: 0, bold: Array.from({ length: q.length }, (_, i) => i) };
  const bold: number[] = [];
  let at = 0;
  for (const ch of q) {
    const found = n.indexOf(ch, at);
    if (found < 0) return undefined;
    bold.push(found);
    at = found + 1;
  }
  return { score: 1 + bold[bold.length - 1]!, bold };
}

export interface Match {
  command: CommandInfo;
  bold: number[];
}

/** The icon each command shows; the first word of its name decides. */
const ICONS: Record<string, ComponentType<IconProps>> = {
  effort: LightningIcon,
  close: XIcon,
  rules: ListChecksIcon,
  permissions: ShieldCheckIcon,
  memory: FolderSimpleIcon,
  spend: CreditCardIcon,
  calendar: CalendarBlankIcon,
  composio: ArrowCounterClockwiseIcon,
};

function CommandIcon({ name }: { name: string }) {
  const Icon = name === "composio reconnect" ? ArrowsClockwiseIcon : (ICONS[name.split(" ")[0]!] ?? TerminalWindowIcon);
  return <Icon size={16} aria-hidden />;
}

export function Highlight({ text, bold }: { text: string; bold: number[] }) {
  return (
    <>
      {[...text].map((ch, i) => (bold.includes(i) ? <b key={i} className="font-bold text-foreground">{ch}</b> : <span key={i}>{ch}</span>))}
    </>
  );
}

/** The roll of the menu's top edge, and the glide of the rows that stay when the matches change. */
const ROLL: Transition = { type: "spring", duration: 0.42, bounce: 0.12 };
/** Rolling back in has no bounce and takes less time: the user is done with it. */
const FOLD: Transition = { type: "spring", duration: 0.28, bounce: 0 };
const GLIDE: Transition = { type: "spring", duration: 0.26, bounce: 0.1 };
const INSTANT: Transition = { duration: 0 };
/** The wait between a row coming out and the one above it, in seconds. */
const STAGGER = 0.028;

interface MenuProps {
  matches: Match[];
  selected: number;
  onSelect: (index: number) => void;
  onChoose: (name: string) => void;
  /** How far the menu has rolled out, in pixels. The composer lifts itself by as much. */
  height: MotionValue<number>;
  /** There is little room above: the list scrolls sooner. */
  short?: boolean;
}

/**
 * The commands that match what is typed after the slash, as the top part of the composer: it rolls out of the composer's own box,
 * the bottom row first, grows and shrinks with the matches, and rolls back in. It lists every match with its icon, name, options and
 * what it does, and marks the chosen one. The text box keeps the focus and decides which command is chosen (arrow keys, Tab, Enter);
 * the menu only shows it, and a click chooses. Matching is the fuzzy one above, so the list does its own filtering. A phone's rows
 * leave the description out.
 */
export function SlashMenu(props: MenuProps) {
  return <AnimatePresence>{props.matches.length > 0 ? <Roll key="menu" {...props} /> : null}</AnimatePresence>;
}

function Roll({ matches, selected, onSelect, onChoose, height, short }: MenuProps) {
  const present = useIsPresent();
  const still = useReducedMotion();
  const content = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(0);
  // Only the rows of the first roll wait their turn; one that comes back while the menu is open does not.
  const [opened, setOpened] = useState(false);

  useLayoutEffect(() => {
    const el = content.current!;
    const measure = () => setSize(el.offsetHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const order = matches.map((m) => m.command.name).join();

  return (
    // `clip`, not `hidden`: cmdk scrolls the chosen row into view, and a hidden box can be scrolled.
    <motion.div
      inert={!present}
      style={{ height }}
      initial={{ height: 0 }}
      animate={{ height: size }}
      exit={{ height: 0, transition: still ? INSTANT : FOLD }}
      transition={still ? INSTANT : ROLL}
      onAnimationComplete={() => size > 0 && setOpened(true)}
      className="relative overflow-clip rounded-t-[calc(var(--radius-composer)-1px)]"
    >
      {/* Held to the bottom, so the rows stand still while the top edge moves past them. */}
      <motion.div ref={content} exit={still ? undefined : { opacity: 0, y: 6 }} transition={{ duration: 0.18 }} className="absolute inset-x-0 bottom-0">
        <Command shouldFilter={false} loop label="Commands" value={matches[selected]?.command.name ?? ""} onValueChange={(name) => onSelect(Math.max(0, matches.findIndex((m) => m.command.name === name)))} className="h-auto rounded-none! bg-transparent p-0">
          <motion.div layoutScroll className={cn("no-scrollbar overflow-y-auto px-2 pt-2", short ? "max-h-60" : "max-h-[min(25rem,55dvh)]")}>
            <CommandList label="Commands" className="max-h-none overflow-visible [&_[cmdk-list-sizer]]:relative [&_[cmdk-list-sizer]]:flex [&_[cmdk-list-sizer]]:flex-col">
              <AnimatePresence mode="popLayout" anchorY="bottom">
                {matches.map((match, i) => (
                  <Row key={match.command.name} match={match} chosen={i === selected} order={order} delay={opened ? 0 : (matches.length - 1 - i) * STAGGER} still={still} onChoose={onChoose} />
                ))}
              </AnimatePresence>
            </CommandList>
          </motion.div>
          <div className="mx-4 mt-2 h-px bg-border" />
        </Command>
      </motion.div>
    </motion.div>
  );
}

function Row({ match: { command, bold }, chosen, order, delay, still, onChoose, ref }: { match: Match; chosen: boolean; order: string; delay: number; still: boolean | null; onChoose: (name: string) => void; ref?: Ref<HTMLDivElement> }) {
  const present = useIsPresent();
  return (
    <motion.div
      ref={ref}
      aria-hidden={present ? undefined : true}
      layout="position"
      layoutDependency={order}
      initial={still ? false : { opacity: 0, y: 12, filter: "blur(4px)" }}
      animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
      exit={{ opacity: 0, filter: "blur(4px)", transition: still ? INSTANT : { duration: 0.12 } }}
      transition={still ? INSTANT : { ...ROLL, delay, layout: ROLL }}
      className="w-full"
    >
      <CommandItem
        value={command.name}
        disabled={!present}
        onMouseDown={(e) => e.preventDefault()}
        onSelect={() => onChoose(command.name)}
        // The corners follow the composer's: its radius, less its border and the space around the row.
        className="isolate min-h-9.5 gap-3 rounded-[calc(var(--radius-composer)-9px)]! px-3 py-1.5 text-body data-selected:bg-transparent data-[disabled=true]:opacity-100 max-md:h-12 max-md:text-chat md:grid md:grid-cols-[16px_170px_minmax(0,1fr)_auto] md:gap-2.5 [&>svg:last-child]:hidden"
      >
        {/* One highlight for the whole list, which slides to the chosen row. */}
        {chosen && present ? <motion.span aria-hidden layoutId="slash-chosen" layoutDependency={`${order}:${command.name}`} transition={still ? INSTANT : GLIDE} className="absolute inset-0 -z-10 bg-muted dark:bg-muted-strong" style={{ borderRadius: "calc(var(--radius-composer) - 9px)" }} /> : null}
        <CommandIcon name={command.name} />
        <span className="font-mono text-code">
          /<Highlight text={command.name} bold={bold} />
        </span>
        <span className="text-label leading-normal font-normal text-muted-foreground max-md:ml-auto md:truncate">{command.options}</span>
        <span className="hidden truncate text-right text-label leading-normal font-normal text-muted-foreground md:block">{command.description}</span>
      </CommandItem>
    </motion.div>
  );
}
