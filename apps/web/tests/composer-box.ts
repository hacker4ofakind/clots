/** The message box in a test: jsdom cannot type into a contenteditable, so the editor behind it is driven. */
import { act, fireEvent, screen } from "@testing-library/react";
import type { Editor } from "@tiptap/react";
import { plainDoc, toMarkdown } from "@/lib/composer-markdown";

export const textbox = () => screen.getByRole("textbox");
export const editor = () => (textbox() as HTMLElement & { editor: Editor }).editor;
export const value = () => toMarkdown(editor());
export const caretAtEnd = () => editor().state.selection.from === editor().state.doc.content.size - 1;
/** Replaces what is in the box with plain text, as typing it over a selection of everything would. */
export const type = (text: string) => act(() => void editor().commands.setContent(plainDoc(text), { emitUpdate: true }));
/** One character at a time at the caret, so that the editor's own shortcuts (`**`, `- `) apply. */
export const keys = (text: string) =>
  act(() => {
    for (const char of text) {
      const view = editor().view;
      const { from, to } = view.state.selection;
      const insert = () => view.state.tr.insertText(char, from, to);
      if (!view.someProp("handleTextInput", (handle) => handle(view, from, to, char, insert))) view.dispatch(insert());
    }
  });
export const press = (key: string, more: KeyboardEventInit = {}) => void fireEvent.keyDown(textbox(), { key, ...more });

// jsdom lays nothing out, and the editor asks where its caret is to scroll to it.
const rect = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 } as DOMRect;
for (const proto of [Range.prototype, Text.prototype, Element.prototype] as { getClientRects?: unknown; getBoundingClientRect?: unknown }[]) {
  proto.getClientRects = () => [rect];
  proto.getBoundingClientRect ??= () => rect;
}
