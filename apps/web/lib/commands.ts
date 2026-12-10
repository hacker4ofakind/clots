/**
 * Which part of a message is a command, so the composer can set it in mono. It only recognizes them; the daemon's `parseCommand`
 * (`@clots/daemon/commands`) is what runs them. Each entry is one way to write a command, word by word, and every shorter start of
 * it counts too (`/close`, `/composio reconnect`). `*` is any one word: the account `/composio reconnect` takes.
 */
const FORMS = ["close nosummary", "close without summary", "effort low", "effort medium", "rules undo", "permissions undo", "memory undo", "spend", "calendar undo", "composio undo", "composio reconnect *"].map((form) => form.split(" "));

/**
 * How many characters of `text`, counted from its start, are a command: 0 when it holds none. A word still being typed (nothing
 * follows it) counts as soon as it can still become one.
 */
export function commandLength(text: string): number {
  if (!text.startsWith("/")) return 0;
  const word = /([ \t]*)(\S+)/y;
  let forms = FORMS;
  let length = 0;
  word.lastIndex = 1;
  for (let i = 0; ; i++) {
    const found = word.exec(text);
    // The first word sits against the slash; each later one follows a space on the same line.
    if (!found || (found[1] === "") !== (i === 0)) return length;
    const typed = found[2]!.toLowerCase();
    const typing = word.lastIndex === text.length;
    forms = forms.filter((form) => {
      const expected = form[i];
      return expected !== undefined && (expected === "*" || expected === typed || (typing && expected.startsWith(typed)));
    });
    if (forms.length === 0) return length;
    length = word.lastIndex;
  }
}
