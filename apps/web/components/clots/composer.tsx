"use client";

import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, useSyncExternalStore, type Ref } from "react";
import { ArrowUpIcon, PlusIcon, StopIcon, XIcon } from "@phosphor-icons/react";
import { MAX_IMAGES, type CommandInfo } from "@clots/ui-api-schemas";
import { motion, useMotionValue, useTransform } from "motion/react";
import type { Editor } from "@tiptap/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "sonner";
import { api } from "@/lib/api-client";
import { commandLength } from "@/lib/commands";
import { fromMarkdown, plainDoc } from "@/lib/composer-markdown";
import { readDraft, writeDraft } from "@/lib/draft";
import { prepareImage } from "@/lib/images";
import { useViewport } from "@/lib/viewport";
import { cn } from "@/lib/utils";
import { useAppState } from "./app-state";
import { AttachmentThumb } from "./attachment-thumb";
import { ComposerEditor, type Caret } from "./composer-editor";
import { discussionDraftKey, type DiscussionTarget } from "./discussion";
import { fuzzy, SlashMenu, type Match } from "./slash-menu";

export interface Draft {
  text: string;
  /** Data URLs of the images attached. */
  images: string[];
  /** The memory card the message is about, while one is being discussed. */
  discuss?: DiscussionTarget;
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
 * The message box: attach (desktop), an auto-growing text that formats Markdown as it is typed, send. Typing / opens the slash menu. `clot` keys the draft, `label` is what the box says.
 * While the Clot is `working` there is a Stop button: in the send arrow's place while the box is empty, before it once there is something to send.
 * The setup chat locks it whole.
 *
 * While a memory card is discussed (`discussion`), the box holds a text of its own for that card and revision; the chat's own
 * draft and pictures are left as they are and come back after. A comment left unsent when the discussion `ended` by itself is
 * offered back, never sent anywhere else on its own.
 */
export function Composer({ clot, label, onSend, disabled, locked, placeholder, working, onStop, waiting, discussion, ended, onExitDiscussion, ref }: { clot: string; label: string; onSend: (draft: Draft) => void; disabled?: boolean; /** Nothing can be written or sent: the box says `placeholder`. */ locked?: boolean; placeholder?: string; working?: boolean; onStop?: () => void; /** The session waits for answers before it closes. */ waiting?: boolean; discussion?: DiscussionTarget; /** A discussion that is over but was not left by the user. */ ended?: DiscussionTarget; onExitDiscussion?: () => void; ref?: Ref<ComposerHandle> }) {
  const { connection } = useAppState();
  const { keyboard } = useViewport();
  const [typed, setTyped] = useState<{ key: string; text: string }>();
  // What the box's text is kept under: the chat's own draft, or the comment on the card being discussed.
  const key = discussion ? discussionDraftKey(clot, discussion) : clot;
  const [images, setImages] = useState<string[]>([]);
  const [commands, setCommands] = useState<CommandInfo[]>([]);
  const [selected, setSelected] = useState(0);
  const [menuClosed, setMenuClosed] = useState(false);
  const [caret, setCaret] = useState<Caret>({ lead: "", word: "" });
  const area = useRef<Editor>(null);
  /** The next Enter is the editor's own: a new line, not a send. */
  const plain = useRef(false);
  const file = useRef<HTMLInputElement>(null);

  // A draft survives leaving the chat, per Clot. The stored text is read after hydration (the server has none) and is replaced by what is
  // typed; each keystroke writes it back, so no effect has to, and a remount cannot wipe it.
  const stored = useSyncExternalStore(
    () => () => undefined,
    () => readDraft(key),
    () => "",
  );
  const text = typed?.key === key ? typed.text : stored;
  const edit = (value: string) => {
    setTyped({ key, text: value });
    writeDraft(key, value);
    setSelected(0);
    if (value === "" || value === "/") setMenuClosed(false);
  };
  // The editor refills itself when this changes, so it takes another draft's text at once.
  const draft = useCallback(() => readDraft(key), [key]);
  // What was typed for another draft is not this one's: it is read from storage again.
  if (typed && typed.key !== key) setTyped(undefined);
  /** The unsent comment of a discussion that ended by itself, until it is taken back or dropped. */
  const [dropped, setDropped] = useState<string>();
  const endedKey = ended ? discussionDraftKey(clot, ended) : undefined;
  const left = useSyncExternalStore(
    () => () => undefined,
    () => (endedKey && endedKey !== dropped ? readDraft(endedKey) : ""),
    () => "",
  );
  const takeBack = () => {
    const own = readDraft(clot);
    const next = own === "" ? left : `${own}\n\n${left}`;
    const editor = area.current;
    editor?.commands.setContent(fromMarkdown(editor, next), { emitUpdate: false });
    writeDraft(endedKey!, "");
    setDropped(endedKey);
    edit(next);
    editor?.commands.focus("end");
  };
  const discard = () => {
    writeDraft(endedKey!, "");
    setDropped(endedKey);
  };
  useEffect(() => {
    void api<CommandInfo[]>("/commands").then(setCommands).catch(() => undefined);
  }, []);
  // How far the slash menu has rolled out of the top of the box. The box is lifted by as much, so it grows over the chat
  // and nothing else on the page moves.
  const rolled = useMotionValue(0);
  const lift = useTransform(rolled, (height) => -height);

  const search = useCallback(
    (query: string) =>
      commands
        .map((command) => ({ command, m: fuzzy(command.name, query.trimStart()) }))
        .filter((x): x is { command: CommandInfo; m: { score: number; bold: number[] } } => x.m !== undefined)
        .sort((a, b) => a.m.score - b.m.score)
        .map(({ command, m }): Match => ({ command, bold: m.bold })),
    [commands],
  );
  // A comment on a card is words only: no command is offered in it.
  const slash = !discussion && text.startsWith("/") && !text.includes("\n") && !menuClosed;
  const whole = useMemo(() => (slash ? search(text.slice(1)) : []), [slash, search, text]);
  // Typed in front of a message already written, the command is only what is before the caret. A caret moved into a command
  // that is there in full is not one being typed.
  const partial = !discussion && whole.length === 0 && !menuClosed && caret.lead !== "" && !commands.some((c) => `/${c.name}` === caret.word);
  const lead = partial ? caret.lead : "";
  const before = useMemo(() => (lead ? search(lead.slice(1)) : []), [lead, search]);
  const inFront = before.length > 0;
  const matches = inFront ? before : whole;
  const query = (inFront ? lead : text).slice(1);

  // A first word the menu still finds (`/cmp`) is a command being typed, although it is no command's start.
  const command = discussion ? 0 : commandLength(text) || (inFront ? lead.length : matches.length > 0 && !/\s/.test(text) ? text.length : 0);
  // The chat's pictures wait aside while a card is discussed.
  const attached = discussion ? [] : images;

  // A message sent while a turn runs is delivered into it, so the arrow comes back as soon as there is something to send; the turn can still be stopped.
  const empty = text.trim() === "" && attached.length === 0;
  const showStop = working === true && onStop !== undefined;
  const off = disabled || locked || connection === "down";
  const canSend = (text.trim() !== "" || attached.length > 0) && attached.length <= MAX_IMAGES && !off;
  const touch = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;

  const send = (words = text) => {
    if (!canSend) return;
    onSend({ text: words.replace(/^\n+|\n+$/g, ""), images: attached, ...(discussion ? { discuss: { proposal: discussion.proposal, revision: discussion.revision, title: discussion.title } } : {}) });
    area.current?.commands.setContent(plainDoc(""), { emitUpdate: false });
    edit("");
    if (!discussion) setImages([]);
  };
  useImperativeHandle(
    ref,
    () => ({
      focus: () => requestAnimationFrame(() => area.current?.view.dom.focus({ preventScroll: true })),
      restore(restored, pictures) {
        // Replaces the box: whatever was typed or attached is discarded. Through the same path as typing, so the draft survives leaving the chat.
        const editor = area.current;
        editor?.commands.setContent(fromMarkdown(editor, restored), { emitUpdate: false });
        edit(restored);
        setImages(pictures);
        requestAnimationFrame(() => area.current?.commands.focus("end"));
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `edit` only closes over `key`, which is listed.
    [key],
  );
  const choose = (name: string) => {
    const editor = area.current;
    if (!editor) return;
    // In front of a message, only what was typed of the command is replaced.
    if (inFront) {
      const { state, view } = editor;
      view.dispatch(state.tr.replaceWith(1, 1 + lead.length, state.schema.text(`/${name} `)));
      editor.commands.focus();
      return;
    }
    editor.commands.setContent(plainDoc(`/${name} `), { emitUpdate: false });
    edit(`/${name} `);
    editor.commands.focus("end");
  };
  const onKeyDown = (e: KeyboardEvent): boolean => {
    const editor = area.current;
    if (!editor || plain.current) return false;
    if (e.key === "Escape" && discussion) return onExitDiscussion?.(), true;
    if (matches.length > 0) {
      if (e.key === "ArrowDown") return setSelected((s) => (s + 1) % matches.length), true;
      if (e.key === "ArrowUp") return setSelected((s) => (s - 1 + matches.length) % matches.length), true;
      const picked = matches[selected]?.command;
      if (picked && e.key === "Tab") return choose(picked.name), true;
      if (picked && e.key === "Enter" && !e.shiftKey && !touch) {
        // A command that needs nothing more is run by the one press; one that needs an argument is completed for the user to finish.
        // In front of a message it is only ever completed: sending the command alone would throw the message away.
        if (!picked.required && !inFront) send(`/${picked.name}`);
        else if (inFront || query.trim().toLowerCase() !== picked.name) choose(picked.name);
        else send();
        return true;
      }
      if (e.key === "Escape") return setMenuClosed(true), true;
    }
    if (e.key !== "Enter" || e.ctrlKey || e.metaKey) return false;
    const { $from } = editor.state.selection;
    // A line of three backticks opens a code block rather than being sent.
    const fence = /^```([a-z]*)$/.exec($from.parent.type.name === "paragraph" ? $from.parent.textContent : "");
    if (fence) return editor.chain().deleteRange({ from: $from.start(), to: $from.end() }).setCodeBlock({ language: fence[1]! }).run();
    if (e.shiftKey) {
      // Shift+Enter does what Enter does in an editor: a new line, the next item of a list, out of a list from an empty one.
      plain.current = true;
      editor.commands.keyboardShortcut("Enter");
      plain.current = false;
      return true;
    }
    if (touch) return false;
    send();
    return true;
  };
  const addFiles = async (files: File[]) => {
    if (discussion) return void toast("A comment on a card is text only");
    const pictures = files.filter((f) => f.type.startsWith("image/"));
    if (pictures.length === 0) return;
    const prepared = await Promise.all(pictures.map((f) => prepareImage(f).catch(() => undefined)));
    if (prepared.some((x) => x === undefined)) toast("That picture could not be read, so it was left out");
    setImages((list) => [...list, ...prepared.filter((x): x is string => x !== undefined).slice(0, Math.max(0, MAX_IMAGES - list.length))]);
  };
  return (
    <div className={cn("chat-gutter px-3 pt-2 md:pb-4 md:pt-0", keyboard ? "pb-2" : "pb-[max(env(safe-area-inset-bottom),34px)]")}>
      <div className="flex flex-col">
        {waiting ? (
          <p role="status" data-closing-note className="px-2 pb-1.5 text-caption text-muted-foreground">
            Waiting up to five minutes. Messages queue for the next session. You can still answer cards later.
          </p>
        ) : null}
        {left !== "" ? (
          <div data-unsent-comment className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2 pb-1.5 text-caption text-muted-foreground">
            <p className="min-w-0 basis-full truncate">
              Your unsent comment on “{ended!.title}” was kept: {left}
            </p>
            <Button type="button" variant="link" size="xs" onClick={takeBack} className="h-auto p-0 max-md:h-11">
              Add to message
            </Button>
            <Button type="button" variant="link" size="xs" onClick={discard} className="h-auto p-0 max-md:h-11">
              Discard
            </Button>
          </div>
        ) : null}
        <motion.div style={{ marginTop: lift }} className={cn("relative z-20 rounded-composer border border-input bg-popover text-popover-foreground shadow-xs transition-shadow duration-300 focus-within:ring-2 focus-within:ring-ring", matches.length > 0 && "shadow-menu")}>
          <SlashMenu height={rolled} short={keyboard} matches={matches} selected={selected} onSelect={setSelected} onChoose={choose} />
          <div className="flex flex-col gap-2 p-2">
            {discussion ? (
              <div className="flex items-center gap-2 pl-2 text-caption text-muted-foreground" data-discussing>
                <p role="status" className="min-w-0 flex-1 truncate">
                  Discussing “{discussion.title}”
                </p>
                <Button type="button" variant="ghost" size="xs" onClick={onExitDiscussion} className="max-md:h-11">
                  Exit discussion
                </Button>
              </div>
            ) : null}
            {attached.length > 0 ? (
              <ul className="flex gap-2 px-2 pt-1">
                {attached.map((src, i) => (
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
              <Button variant="ghost" size="icon" aria-label="Attach an image" disabled={off || discussion !== undefined} onClick={() => file.current?.click()} className="size-9 rounded-full max-md:hidden">
                <PlusIcon />
              </Button>
              <ComposerEditor
                ref={area}
                draft={draft}
                command={command}
                onChange={edit}
                onCaret={(next) => {
                  if (next.lead === "/") setMenuClosed(false);
                  setCaret((was) => (was.lead === next.lead && was.word === next.word ? was : next));
                }}
                onKeyDown={onKeyDown}
                onFiles={(files) => void addFiles(files)}
                label={`Message ${label}`}
                placeholder={placeholder ?? (discussion ? "Comment on this card…" : `Message ${label}…`)}
                disabled={locked}
              />
              {showStop ? (
                <Button type="button" variant="ghost" size="icon" aria-label="Stop" onClick={onStop} className="size-8.5 rounded-full max-md:size-9 [&_svg:not([class*='size-'])]:size-4">
                  <StopIcon weight="fill" />
                </Button>
              ) : null}
              {showStop && empty ? null : (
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
