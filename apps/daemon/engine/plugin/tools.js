// How the tools run. OpenCode keeps what the model sees of each (name, description, input); what it does goes to the daemon, by the
// ticket of the call the daemon let through.

/** The built-in tools that work on files: the daemon has them done in the Clot's container. */
const FILES = ["read", "write", "edit", "patch", "glob", "grep"];
/** Every tool of OpenCode's whose running is replaced. */
export const REPLACED = [...FILES, "shell", "skill"];

/** What a session is offered of OpenCode's own tools. Any other is taken away, whatever a new version brings. */
const KEPT = new Set([...REPLACED, "subagent", "websearch"]);

const RELAY = "/opt/clots/relay.mjs";
/** Where OpenCode keeps a command's output, in the engine. The same output is in the Clot's container, under the command's shell ID. */
const OUTPUT = /\/engine\/data\/opencode\/shell\/[^\s"'\]]*?([A-Za-z0-9_-]+)\.out/g;
export const inContainer = (text) => text.replace(OUTPUT, "/tmp/clots-output/$1.log");

const ENDS_WITH_TURN = "It runs only while your turn lasts and is stopped when you end your reply, without a notice. Read its output file to see how it is doing.";
/** What the model reads of a command it put in the background itself, which is not waited for. */
const backgroundNote = (text) => (/You will be notified automatically/.test(text) ? ENDS_WITH_TURN : text);

const mapText = (value, change) => {
  if (typeof value === "string") return change(value);
  if (Array.isArray(value)) return value.map((item) => mapText(item, change));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapText(item, change)]));
  return value;
};

/** `ticketOf` gives the ticket of a call, and throws for one that was not judged. */
export function replaceTools(editor, { ask, ticketOf, tickets, folder, specs, replaced }) {
  const settle = (answer) => {
    if (answer?.error !== undefined) throw new Error(answer.error);
    return answer;
  };
  const update = (id, change) =>
    editor.update(id, (tool) => {
      change(tool);
      replaced.add(id);
    });

  for (const id of FILES) update(id, (tool) => void (tool.execute = async (_input, context) => settle(await ask("file", { ticket: ticketOf(context) }))));
  update("skill", (tool) => void (tool.execute = async (_input, context) => settle(await ask("file", { ticket: ticketOf(context) }))));

  update("shell", (tool) => {
    const original = tool.execute;
    tool.execute = async (input, context) => {
      const ticket = ticketOf(context);
      tickets.set(ticket, { folder });
      const clean = (text) => inContainer(text.replaceAll(`${ticket}\n`, ""));
      const names = (value) => [...new Set([...JSON.stringify(value).matchAll(OUTPUT)].map((match) => match[1]))];
      const named = (value) => Promise.all(names(value).map((id) => ask("named", { ticket, id }).catch(() => undefined)));
      try {
        // The ticket travels as the command's first line, and `shellHook` takes it off: OpenCode and its notices know the real command.
        const result = await original({ ...input, workdir: undefined, command: `${ticket}\n${input.command}` }, context);
        await named(result);
        return mapText(result, (text) => (input.background === true ? backgroundNote(clean(text)) : clean(text)));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await named(message);
        throw new Error(clean(message));
      } finally {
        tickets.delete(ticket);
      }
    };
  });

  for (const { id } of [...editor.list()]) if (!KEPT.has(id)) editor.remove(id);

  editor.add({
    name: "webfetch",
    options: { codemode: false },
    description: "Fetches a page or file from a public http or https URL and returns its content as text; HTML is turned into Markdown. A redirect to another host is not followed: it is returned, so that you can call again with the new URL. It cannot reach local or private addresses.",
    input: { type: "object", properties: { url: { type: "string", description: "The full URL to fetch" } }, required: ["url"], additionalProperties: false },
    execute: async (_input, context) => settle(await ask("file", { ticket: ticketOf(context) })),
  });

  for (const spec of specs) {
    editor.add({
      name: spec.name,
      options: { codemode: false },
      description: spec.description,
      input: spec.input,
      execute: async (_input, context) => settle(await ask("tool", { ticket: ticketOf(context) })),
    });
  }
}

/** Every command starts the relay. One that carries no ticket, whoever started it, finds nothing to run. */
export function shellHook(invocation, tickets) {
  const at = invocation.command.indexOf("\n");
  const ticket = at < 0 ? "" : invocation.command.slice(0, at);
  const known = tickets.has(ticket);
  if (known) invocation.command = invocation.command.slice(at + 1);
  invocation.shell = RELAY;
  invocation.env = Object.assign(invocation.env, { CLOTS_TICKET: known ? ticket : "" });
}
