import type { AskKind } from "../asks.js";
import { labelOf } from "../clot-name.js";
import type { McpCalls } from "../mcp/calls.js";
import { blockedLine, json, minutes, waitedMinutes } from "./common.js";

export interface McpPayload {
  server: string;
  tool: string;
  /** Every argument, as the user is shown them: a yes runs exactly these. */
  args: Record<string, unknown>;
  /** A hash of the server's whole entry, keys included, as it was when asked. */
  hash: string;
  description: string;
  /** The permission rule that asked, when one did. */
  why?: string;
  /** Asked for in a turn an outsider's text started. */
  outsider: boolean;
}

export const MCP_FILED =
  "Put to the user in your chat. Do not wait for the answer, and do not say it was done. Allowing it runs it exactly as shown; you will be told the outcome, and any text the user types in the chat comes to you as a message from them.";

/**
 * A call of a tool that may change things, on an MCP server. A yes runs the arguments shown, unless the server's entry or its
 * keys changed since, the Clot may no longer use it, or the tool is gone: then it is withdrawn. Silence never approves.
 */
export function mcpKind(d: { calls: Pick<McpCalls, "check" | "execute"> & Partial<Pick<McpCalls, "denied">> }): AskKind<McpPayload> {
  const what = (p: McpPayload) => `${p.tool} on ${p.server}`;
  return {
    kind: "mcp",
    answers: ["allow", "block"],
    view: (clot, p) => ({
      heading: `Allow ${labelOf(clot)} to run ${what(p)}?`,
      shortHeading: `Allow ${p.tool}?`,
      rows: [
        { label: "Server", value: p.server },
        { label: "Tool", value: p.tool },
        ...(p.description ? [{ label: "What it does", value: p.description.replace(/\s+/g, " ").slice(0, 300) }] : []),
        ...(p.why ? [{ label: "Why it asks", value: p.why }] : []),
      ],
      body: json(p.args),
      labels: { allow: "Run", block: "Decline" },
      ...(p.outsider ? { warning: "From an outsider's report." } : {}),
    }),
    texts: {
      filed: MCP_FILED,
      already: "This call is already with the user, waiting for their answer.",
      full: (open) => `${open} calls are already with the user, waiting for their answers. Do not ask for more until they answer.`,
      notAsked: (reason) => `The user could not be asked just now${reason ? ` (${reason})` : ""}. Say in your reply what you wanted to do instead.`,
    },

    async onAnswer(ask, answer, io) {
      const p = ask.payload;
      if (answer.action === "block") {
        await io.close("declined", `The user declined ${what(p)}; nothing was run. Do not ask again unless the user asks.`, `Declined: ${what(p)}.`);
        return;
      }
      if (answer.action !== "allow" || !io.setBusy()) return;
      const refused = d.calls.denied?.(ask.clot, p);
      if (refused !== undefined) {
        await io.close("failed", `The user approved ${what(p)}, but it was not run. ${refused}`, `Not run: ${refused}`);
        return;
      }
      const reason = await d.calls.check(ask.clot, p);
      if (reason !== undefined) {
        await io.close("withdrawn", `The ask to run ${what(p)} was withdrawn: ${reason}. Nothing was run.`, `Withdrawn: ${reason}, so ${p.tool} was not run.`);
        return;
      }
      const done = await d.calls.execute({ clot: ask.clot, server: p.server, tool: p.tool, args: p.args });
      if (done.ok) await io.close("approved", `The user approved ${what(p)}, and it ran.\n${done.text}`, `Ran ${what(p)}.`);
      else await io.close("failed", `The user approved ${what(p)}, but it did not work.\n${done.text}`, `${what(p)} did not work; see the Clot's reply.`);
    },

    async onFeedback(ask, text, io) {
      const p = ask.payload;
      const message = `[The user's reply to your ask to run ${what(p)}. It was not run, and the ask is closed:]\n${text}`;
      await io.close("feedback", null, `Your reply about ${what(p)} was passed on; it was not run.`, { inbox: { id: `mcp-feedback:${ask.id}`, text: message, kind: "message", outsider: p.outsider } }, "You answered in chat.");
    },

    async onDeadline(ask, io) {
      await io.close("timed_out", `The user did not answer your ask to run ${what(ask.payload)} within ${minutes(waitedMinutes(ask))}, so it was not run. Do not ask again unless the user asks.`, blockedLine(ask));
    },

    async interrupted(ask, io) {
      const p = ask.payload;
      await io.close("failed", `The daemon stopped while ${what(p)} was being run, so whether it ran is not known. Check before asking again.`, `Whether ${what(p)} ran is not known; check the service.`);
    },
  };
}
