/**
 * Characters a reader is not shown: controls, direction marks, zero widths, variation selectors and tags, by what Unicode says of
 * them, so that none is missed for not being on a list. The few format characters that do draw a sign are left out. One definition for the
 * daemon, which lets none into a file someone approves, and for the card, which draws those that are there. A joiner or a selector
 * inside an emoji is what makes the emoji, so one written as Unicode forms it is no such thing.
 */
const PICTOGRAPH = "\\p{Extended_Pictographic}(?:\\ufe0f|\\p{Emoji_Modifier})?";
const DRAWN = "[\\u0600-\\u0605\\u06dd\\u070f\\u0890\\u0891\\u08e2\\u{110bd}\\u{110cd}]";
const HIDDEN = `(?!${DRAWN})[\\p{Default_Ignorable_Code_Point}\\p{Cf}\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u2028\\u2029]`;
const TOKENS = new RegExp(`${PICTOGRAPH}(?:\\u200d${PICTOGRAPH})*|[0-9#*]\\ufe0f\\u20e3|(${HIDDEN})`, "gu");

/** One line with every such character written by its number, such as ⟦U+200B⟧; the same line when it has none. */
export const drawUnseen = (line: string): string => line.replace(TOKENS, (all, hidden: string | undefined) => (hidden === undefined ? all : `⟦U+${hidden.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟧`));

/** Whether a line has one. */
export const hasUnseen = (line: string): boolean => drawUnseen(line) !== line;
