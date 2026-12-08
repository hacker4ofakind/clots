"use client";

import { useEffect, useImperativeHandle, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type KeyboardEvent, type Ref } from "react";
import { ArrowUpIcon, PlusIcon, StopIcon, XIcon } from "@phosphor-icons/react";
import { MAX_IMAGES, type CommandInfo } from "@clots/ui-api-schemas";
import { motion, useMotionValue, useTransform } from "motion/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "sonner";
import { api } from "@/lib/api-client";
import { commandLength } from "@/lib/commands";
import { readDraft, writeDraft } from "@/lib/draft";
import { prepareImage } from "@/lib/images";
import { useViewport } from "@/lib/viewport";
import { cn } from "@/lib/utils";
import { useAppState } from "./app-state";
import { AttachmentThumb } from "./attachment-thumb";
import { CommandTextarea } from "./command-textarea";
import { fuzzy, SlashMenu, type Match } from "./slash-menu";

export interface Draft {
  text: string;
  /** Data URLs of the images attached. */
  images: string[];
}

/** What the chat view can ask of the composer from outside. */
export interface ComposerHandle {
  focus(): void;
  /**
   * Puts a message back to be edited and sent again (a rewind). It replaces the box: the text becomes exactly the message's text and the
   * attached pictures exactly its pictures (never cut at the limit); what was typed or attached before is discarded. The caret goes to the end of the restored text.
   */
  restore(text: string, images: string[]): void;
}

/**
 * The message box: attach (desktop), an auto-growing text, send. Typing / opens the slash menu. `clot` keys the draft, `label` is what the box says.
 * While the Clot is `working` and the box is empty, a Stop button takes the place of the send arrow. The setup chat locks it whole.
 */
export function Composer({ clot, label, onSend, disabled, locked, placeholder, working, onStop, ref }: { clot: string; label: string; onSend: (draft: Draft) => void; disabled?: boolean; /** Nothing can be written or sent: the box says `placeholder`. */ locked?: boolean; placeholder?: string; working?: boolean; onStop?: () => void; ref?: Ref<ComposerHandle> }) {
  const { connection } = useAppState();
  const { keyboard } = useViewport();
  const [typed, setTyped] = useState<{ clot: string; text: string }>();
  const [images, setImages] = useState<string[]>([]);
  const [commands, setCommands] = useState<CommandInfo[]>([]);
  const [selected, setSelected] = useState(0);
  const [menuClosed, setMenuClosed] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);

  // A draft survives leaving the chat, per Clot. The stored text is read after hydration (the server has none) and is replaced by what is
  // typed; each keystroke writes it back, so no effect has to, and a remount cannot wipe it.
  const stored = useSyncExternalStore(
    () => () => undefined,
    () => readDraft(clot),
    () => "",
  );
  const text = typed?.clot === clot ? typed.text : stored;
  const edit = (value: string) => {
    setTyped({ clot, text: value });
    writeDraft(clot, value);
    setSelected(0);
    if (value === "" || value === "/") setMenuClosed(false);
  };
  useEffect(() => {
    void api<CommandInfo[]>("/commands").then(setCommands).catch(() => undefined);
  }, []);
  // How far the slash menu has rolled out of the top of the box. The box is lifted by as much, so it grows over the chat
  // and nothing else on the page moves.
  const rolled = useMotionValue(0);
  const lift = useTransform(rolled, (height) => -height);

  const slash = text.startsWith("/") && !text.includes("\n") && !menuClosed;
  const query = text.slice(1);
  const matches = useMemo(
    () =>
      slash
        ? commands
            .map((command) => ({ command, m: fuzzy(command.name, query.trimStart()) }))
            .filter((x): x is { command: CommandInfo; m: { score: number; bold: number[] } } => x.m !== undefined)
            .sort((a, b) => a.m.score - b.m.score)
            .map(({ command, m }): Match => ({ command, bold: m.bold }))
        : [],
    [slash, commands, query],
  );

  // A first word the menu still finds (`/cmp`) is a command being typed, although it is no command's start.
  const command = commandLength(text) || (matches.length > 0 && !/\s/.test(text) ? text.length : 0);

  // A message sent while a turn runs is delivered into it, so the arrow comes back as soon as there is something to send.
  const empty = text.trim() === "" && images.length === 0;
  const showStop = working === true && empty && onStop !== undefined;
  const off = disabled || locked || connection === "down";
  const canSend = (text.trim() !== "" || images.length > 0) && images.length <= MAX_IMAGES && !off;
  const touch = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;

  const send = (words = text) => {
    if (!canSend) return;
    onSend({ text: words, images });
    edit("");
    setImages([]);
  };
  useImperativeHandle(
    ref,
    () => ({
      focus: () => requestAnimationFrame(() => area.current?.focus({ preventScroll: true })),
      restore(restored, pictures) {
        // Replaces the box: whatever was typed or attached is discarded. Through the same path as typing, so the draft survives leaving the chat.
        edit(restored);
        setImages(pictures);
        requestAnimationFrame(() => {
          const el = area.current;
          if (!el) return;
          el.focus();
          el.setSelectionRange(restored.length, restored.length);
        });
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `edit` only closes over `clot`, which is listed.
    [clot],
  );
  const choose = (name: string) => {
    edit(`/${name} `);
    area.current?.focus();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (matches.length > 0) {
      if (e.key === "ArrowDown") return void (e.preventDefault(), setSelected((s) => (s + 1) % matches.length));
      if (e.key === "ArrowUp") return void (e.preventDefault(), setSelected((s) => (s - 1 + matches.length) % matches.length));
      const picked = matches[selected]?.command;
      if (picked && e.key === "Tab") return void (e.preventDefault(), choose(picked.name));
      if (picked && e.key === "Enter" && !e.shiftKey && !touch) {
        e.preventDefault();
        // A command that needs nothing more is run by the one press; one that needs an argument is completed for the user to finish.
        if (!picked.required) send(`/${picked.name}`);
        else if (query.trim().toLowerCase() !== picked.name) choose(picked.name);
        else send();
        return;
      }
      if (e.key === "Escape") return void (e.preventDefault(), setMenuClosed(true));
    }
    if (e.key === "Enter" && !e.shiftKey && !touch) {
      e.preventDefault();
      send();
    }
  };
  const addFiles = async (files: File[]) => {
    const pictures = files.filter((f) => f.type.startsWith("image/"));
    if (pictures.length === 0) return;
    const prepared = await Promise.all(pictures.map((f) => prepareImage(f).catch(() => undefined)));
    if (prepared.some((x) => x === undefined)) toast("That picture could not be read, so it was left out");
    setImages((list) => [...list, ...prepared.filter((x): x is string => x !== undefined).slice(0, Math.max(0, MAX_IMAGES - list.length))]);
  };
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pictures = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
    if (pictures.length === 0) return;
    e.preventDefault();
    void addFiles(pictures);
  };

  return (
    <div className={cn("chat-gutter px-3 pt-2 md:pb-4 md:pt-0", keyboard ? "pb-2" : "pb-[max(env(safe-area-inset-bottom),34px)]")}>
      <div className="flex flex-col">
        <motion.div style={{ marginTop: lift }} className={cn("relative z-20 rounded-composer border border-input bg-popover text-popover-foreground shadow-xs transition-shadow duration-300 focus-within:ring-2 focus-within:ring-ring", matches.length > 0 && "shadow-menu")}>
          <SlashMenu height={rolled} short={keyboard} matches={matches} selected={selected} onSelect={setSelected} onChoose={choose} />
          <div className="flex flex-col gap-2 p-2">
            {images.length > 0 ? (
              <ul className="flex gap-2 px-2 pt-1">
                {images.map((src, i) => (
                  <li key={i} className="relative">
                    <AttachmentThumb src={src} sizes="56px" fit="cover" className="size-14" />
                    <Button type="button" variant="default" size="icon-xs" aria-label="Remove image" onClick={() => setImages((list) => list.filter((_, j) => j !== i))} className="absolute -right-1.5 -top-1.5 size-5 rounded-full bg-foreground text-background hover:bg-foreground-soft">
                      <XIcon size={12} weight="bold" />
                    </Button>
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="flex items-end gap-2">
              <Input ref={file} type="file" accept="image/*" multiple hidden onChange={(e) => void addFiles([...(e.target.files ?? [])])} />
              <Button variant="ghost" size="icon" aria-label="Attach an image" disabled={off} onClick={() => file.current?.click()} className="size-9 rounded-full max-md:hidden">
                <PlusIcon />
              </Button>
              <CommandTextarea
                ref={area}
                command={command}
                rows={1}
                value={text}
                onChange={(e) => edit(e.target.value)}
                onKeyDown={onKeyDown}
                onPaste={onPaste}
                aria-label={`Message ${label}`}
                placeholder={placeholder ?? `Message ${label}…`}
                disabled={locked}
                className="max-h-50 min-h-8.5 flex-1 resize-none rounded-none border-0 bg-transparent px-0 shadow-none ring-0 focus-visible:ring-0"
              />
              {showStop ? (
                <Button type="button" variant="outline" size="icon" aria-label="Stop" onClick={onStop} className="size-8.5 rounded-full max-md:size-9 [&_svg:not([class*='size-'])]:size-4">
                  <StopIcon weight="fill" />
                </Button>
              ) : (
                <Button type="button" size="icon" aria-label="Send" disabled={!canSend} onClick={() => send()} className={cn("size-8.5 rounded-full border-0 max-md:size-9 [&_svg:not([class*='size-'])]:size-4", !canSend && "bg-muted-strong text-muted-foreground disabled:opacity-100")}>
                  <ArrowUpIcon weight="bold" />
                </Button>
              )}
            </div>
          </div>
        </motion.div>
      </div>
    </div>
  );
}
