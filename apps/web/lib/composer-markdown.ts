import { Extension, InputRule, type AnyExtension, type Editor, type JSONContent } from "@tiptap/core";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { Markdown } from "@tiptap/markdown";
import StarterKit, { type StarterKitOptions } from "@tiptap/starter-kit";
import { Marked } from "marked";

/**
 * Markdown in the message box. What the box holds is sent as the Markdown that was typed: nothing is escaped, and what the box cannot
 * format (a link, a table, HTML, an image) stays as its own characters. Each line is a paragraph, as in a plain text box.
 */

const nothing = () => undefined;
const marked = new Marked();
// A tokenizer that returns `undefined` finds nothing, so these stay text. The parser would otherwise drop or rewrite them.
marked.use({ gfm: true, breaks: true, tokenizer: { html: nothing, tag: nothing, table: nothing, link: nothing, reflink: nothing, autolink: nothing, url: nothing, def: nothing, escape: nothing } });

/**
 * `- ` or `1. ` at the start of a list's only item changes what kind of list it is: Tab makes a sublist of the same kind, and
 * the editor's own shortcut cannot start a list where an item's first line is, so the marker would stay as typed.
 */
const marker = (find: RegExp, kind: "bulletList" | "orderedList") =>
  new InputRule({
    find,
    handler: ({ state, range }) => {
      const $from = state.doc.resolve(range.from);
      const depth = $from.depth - 2;
      const list = depth < 0 ? undefined : $from.node(depth);
      if (!list || $from.node(depth + 1).type.name !== "listItem" || list.childCount !== 1 || $from.index(depth + 1) !== 0 || list.type.name === kind) return null;
      state.tr.delete(range.from, range.to).setNodeMarkup($from.before(depth), state.schema.nodes[kind]);
    },
  });
const sublistKind = Extension.create({ name: "sublistKind", addInputRules: () => [marker(/^[-+*]\s$/, "bulletList"), marker(/^1\.\s$/, "orderedList")] });

export function markdownExtensions(options: Partial<StarterKitOptions> = {}): AnyExtension[] {
  return [
    StarterKit.configure({ ...options, link: false, underline: false, trailingNode: false }),
    sublistKind,
    TaskList,
    TaskItem.configure({ nested: true }),
    // Four spaces nest under a bullet and under a number alike.
    Markdown.configure({ marked: marked as never, indentation: { style: "space", size: 4 } }),
  ];
}

/** The serializer escapes Markdown characters and encodes `<` and `&`; what the user typed is meant as typed. */
export function keepTypedText(editor: Editor): void {
  (editor.markdown as unknown as { encodeTextForMarkdown: (text: string) => string }).encodeTextForMarkdown = (text) => text;
}

export function toMarkdown(editor: Editor): string {
  const blocks = editor.getJSON().content ?? [];
  let out = "";
  blocks.forEach((block, i) => {
    const empty = block.type === "paragraph" && !block.content?.length;
    let text = empty ? "" : editor.markdown!.serialize({ type: "doc", content: [block] });
    // A line break inside a block is written as the break it is, without the two spaces Markdown would ask for.
    if (block.type !== "codeBlock") text = text.replace(/ {2}\n/g, "\n");
    // Two lines of text are one line break apart; any other two blocks need a blank line, or the second is read as part of the first.
    if (i > 0) out += block.type === "paragraph" && blocks[i - 1]!.type === "paragraph" ? "\n" : "\n\n";
    out += text;
  });
  return out.trim() === "" ? "" : out;
}

/** The lines of a paragraph, each a paragraph of its own. */
function lines(paragraph: JSONContent): JSONContent[] {
  const out: JSONContent[][] = [[]];
  for (const node of paragraph.content ?? []) {
    if (node.type === "hardBreak") out.push([]);
    else out[out.length - 1]!.push(node);
  }
  return out.map((content) => ({ type: "paragraph", content }));
}

/** A stored draft or a rewound message as the box's content. */
export function fromMarkdown(editor: Editor, text: string): JSONContent {
  const parsed = editor.markdown!.parse(text).content ?? [];
  const content = parsed.flatMap((block, i) => {
    if (block.type !== "paragraph") return [block];
    const before = parsed[i - 1];
    // Two paragraphs the parser keeps apart had a blank line between them.
    const gap = before?.type === "paragraph" && before.content?.length && block.content?.length ? [{ type: "paragraph" }] : [];
    return [...gap, ...lines(block)];
  });
  return { type: "doc", content: content.length ? content : [{ type: "paragraph" }] };
}

/** Text put in the box as it is, one paragraph per line: a chosen command keeps the space after it. */
export function plainDoc(text: string): JSONContent {
  return { type: "doc", content: text.split("\n").map((line) => ({ type: "paragraph", content: line ? [{ type: "text", text: line }] : [] })) };
}
