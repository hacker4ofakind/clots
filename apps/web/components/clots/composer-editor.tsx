"use client";

import { useEffect, useImperativeHandle, useRef, type Ref } from "react";
import { Extension } from "@tiptap/core";
import { Placeholder } from "@tiptap/extensions";
import { Fragment, Slice } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import { fromMarkdown, keepTypedText, markdownExtensions, plainDoc, toMarkdown } from "@/lib/composer-markdown";
import { cn } from "@/lib/utils";
import { PROSE } from "./prose";

/** The `/command` at the start of the box, set in mono. `length` is read at each draw. */
const commandMark = (length: () => number) =>
  Extension.create({
    name: "commandMark",
    addProseMirrorPlugins: () => [
      new Plugin({
        props: {
          decorations: ({ doc }) => {
            const first = doc.firstChild;
            const end = Math.min(length(), first?.type.name === "paragraph" ? first.content.size : 0);
            return end > 0 ? DecorationSet.create(doc, [Decoration.inline(1, 1 + end, { class: "font-mono md:text-body", "data-command": "" })]) : null;
          },
        },
      }),
    ],
  });

const attrs = (className: string) => ({ HTMLAttributes: { class: className } });

/** A command's name being typed in front of text that is already there. */
export interface Caret {
  /** From the start of the message to the caret, when that is a `/` and no space yet; empty otherwise, and with nothing after it. */
  lead: string;
  /** The whole first word. */
  word: string;
}

function caretOf({ state }: Editor): Caret {
  const { $from, empty } = state.selection;
  const first = empty && $from.depth === 1 && $from.index(0) === 0 && $from.parent.type.name === "paragraph";
  const line = first ? $from.parent.textContent : "";
  const before = line.slice(0, $from.parentOffset);
  return { lead: /^\/\S*$/.test(before) && before.length < line.length ? before : "", word: line.split(/\s/)[0]! };
}

interface Props {
  /** What the box is filled from when it appears and when the Clot changes. */
  draft: () => string;
  label: string;
  placeholder: string;
  disabled?: boolean;
  /** How many characters from the start are a command. */
  command: number;
  onChange: (markdown: string) => void;
  onCaret: (caret: Caret) => void;
  /** Called before the editor acts on a key; `true` means it was taken. */
  onKeyDown: (event: KeyboardEvent) => boolean;
  onFiles: (files: File[]) => void;
  ref: Ref<Editor | null>;
}

/** The text of the message box: Markdown is formatted as it is typed (`**bold**`, `- ` for a list, Tab to indent, ``` for code). */
export function ComposerEditor({ draft, label, placeholder, disabled, command, onChange, onCaret, onKeyDown, onFiles, ref }: Props) {
  const latest = useRef({ command, placeholder });
  // Written after the render, and read by the editor when it draws.
  useEffect(() => {
    latest.current = { command, placeholder };
  });

  const editor = useEditor({
    immediatelyRender: false,
    editable: !disabled,
    // Pasted text is left as it is: a shortcut that applied to it would rewrite what was pasted.
    enablePasteRules: false,
    extensions: [
      ...markdownExtensions({
        bulletList: attrs(PROSE.ul),
        orderedList: attrs(PROSE.ol),
        listItem: attrs(PROSE.li),
        blockquote: attrs(PROSE.blockquote),
        code: attrs(PROSE.code),
        codeBlock: { ...attrs(PROSE.pre), enableTabIndentation: true },
        horizontalRule: attrs("my-2 border-border"),
        heading: attrs("font-semibold [h1&]:text-section [h2&]:text-section"),
      }),
      // eslint-disable-next-line react-hooks/refs -- read when the editor draws, not while React renders.
      Placeholder.configure({ placeholder: () => latest.current.placeholder, showOnlyWhenEditable: false }),
      // eslint-disable-next-line react-hooks/refs -- as above.
      commandMark(() => latest.current.command),
    ],
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": label,
        "aria-placeholder": placeholder,
        ...(disabled ? { "aria-disabled": "true" } : {}),
        class: cn(
          "max-h-50 min-h-8.5 overflow-y-auto py-1.25 text-base leading-6 break-words whitespace-pre-wrap outline-none [overflow-wrap:anywhere] max-md:pl-2 md:text-chat",
          "[&_ul[data-type=taskList]]:list-none [&_ul[data-type=taskList]]:pl-0 [&_ul[data-type=taskList]_li]:flex [&_ul[data-type=taskList]_li]:gap-2 [&_ul[data-type=taskList]_li>div]:min-w-0 [&_ul[data-type=taskList]_li>div]:flex-1",
          "[&>p.is-editor-empty:first-child]:before:pointer-events-none [&>p.is-editor-empty:first-child]:before:float-left [&>p.is-editor-empty:first-child]:before:h-0 [&>p.is-editor-empty:first-child]:before:text-muted-foreground [&>p.is-editor-empty:first-child]:before:content-[attr(data-placeholder)]",
          disabled && "cursor-not-allowed opacity-50",
        ),
      },
      handleKeyDown: (_view, event) => !event.isComposing && onKeyDown(event),
      // A `/` that starts the message starts a command, so it does not take the formatting of what it is typed in front of.
      handleTextInput: (view, from, to, text) => {
        if (from !== 1 || !text.startsWith("/") || view.state.doc.firstChild?.type.name !== "paragraph") return false;
        view.dispatch(view.state.tr.replaceWith(from, to, view.state.schema.text(text)).scrollIntoView());
        return true;
      },
      handlePaste: (view, event) => {
        const data = event.clipboardData;
        if (!data) return false;
        const pictures = [...data.files].filter((f) => f.type.startsWith("image/"));
        if (pictures.length > 0) {
          onFiles(pictures);
          return true;
        }
        // Another program's formatting is not brought in: its text is. What was copied from a box like this one keeps its own.
        const text = data.getData("text/plain");
        if (!text || data.getData("text/html").includes("data-pm-slice")) return false;
        const { state } = view;
        const clean = text.replace(/\r\n?/g, "\n");
        // One line of the text is one line of the box, blank ones included.
        const tr = state.selection.$from.parent.type.spec.code ? state.tr.insertText(clean) : state.tr.replaceSelection(new Slice(Fragment.fromJSON(state.schema, plainDoc(clean).content), 1, 1));
        view.dispatch(tr.scrollIntoView());
        return true;
      },
    },
    onUpdate: ({ editor }) => onChange(toMarkdown(editor)),
    onTransaction: ({ editor }) => onCaret(caretOf(editor)),
  });

  // Filled when the editor appears, and again for another Clot's chat in the same box.
  useEffect(() => {
    if (!editor) return;
    keepTypedText(editor);
    editor.commands.setContent(fromMarkdown(editor, draft()), { emitUpdate: false });
  }, [editor, draft]);
  useImperativeHandle<Editor | null, Editor | null>(ref, () => editor, [editor]);
  // `useEditor` takes `editable` only at the start.
  useEffect(() => {
    editor?.setEditable(!disabled, false);
  }, [editor, disabled]);

  // The mark and the placeholder are read at a draw, which a change of props alone does not cause.
  useEffect(() => {
    editor?.view.dispatch(editor.state.tr);
  }, [editor, command, placeholder]);

  // The editor is made in the browser: until then its place is held, saying what the box will.
  if (!editor) return <div aria-hidden className="min-h-8.5 min-w-0 flex-1 self-center truncate py-1.25 text-base leading-6 text-muted-foreground max-md:pl-2 md:text-chat">{placeholder}</div>;
  return <EditorContent editor={editor} className="min-w-0 flex-1 self-center" />;
}
