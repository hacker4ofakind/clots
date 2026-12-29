/**
 * Characters a reader is not shown: controls, direction marks, zero widths, variation selectors and tags. One definition for the
 * daemon, which lets none into a file someone approves, and for the card, which draws those that are there. A joiner or a selector
 * inside an emoji is what makes the emoji, so one written as Unicode forms it is no such thing.
 */
const PICTOGRAPH = "\\p{Extended_Pictographic}(?:\\ufe0f|\\p{Emoji_Modifier})?";
const HIDDEN =
  "[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u00ad\\u034f\\u061c\\u115f\\u1160\\u17b4\\u17b5\\u180b-\\u180f\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\u3164\\ufe00-\\ufe0f\\ufeff\\uffa0\\ufff9-\\ufffb\\u{e0000}-\\u{e0fff}]";
const TOKENS = new RegExp(`${PICTOGRAPH}(?:\\u200d${PICTOGRAPH})*|[0-9#*]\\ufe0f\\u20e3|(${HIDDEN})`, "gu");

/** One line with every such character written by its number, such as ⟦U+200B⟧; the same line when it has none. */
export const drawUnseen = (line: string): string => line.replace(TOKENS, (all, hidden: string | undefined) => (hidden === undefined ? all : `⟦U+${hidden.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟧`));

/** Whether a line has one. */
export const hasUnseen = (line: string): boolean => drawUnseen(line) !== line;
