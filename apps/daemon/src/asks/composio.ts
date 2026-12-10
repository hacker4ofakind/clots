import { labelOf } from "../clot-name.js";
import type { AskKind } from "../asks.js";
import type { ComposioActions } from "../composio/actions.js";
import type { Composio } from "../composio/component.js";
import type { Audience } from "../composio/rating.js";
import { blockedLine, json, minutes, waitedMinutes } from "./common.js";

export interface ComposioPayload {
  /** `<toolkit>:<account>` */
  account: string;
  audience: Audience;
  slug: string;
  toolName: string;
  description: string;
  /** Every argument, as the user is shown them: a yes runs exactly these. */
  args: Record<string, unknown>;
  /** Why it asks: the account's audience, the fixed list, or the reviewer's own words. */
  why: string;
  /** Asked for in a turn an outsider's text started. */
  outsider: boolean;
}

export const COMPOSIO_FILED =
  "Put to the user in your chat. Do not wait for the answer, and do not say it was done. Allowing it runs it exactly as shown; you will be told the outcome, and any text the user types in the chat comes to you as a message from them.";

/**
 * A write in a Composio account that the rating sent to the user: a public account, the fixed list, or a
 * reviewer that said ask. A yes runs the stored arguments exactly, through the same path as a direct write
 * (so it is logged and has its undo); a no declines it; any other reply goes to the main session as the
 * user's feedback and closes the ask. It is blocked at its deadline and never withdrawn, except that a yes first
 * checks the account is still configured, with the audience and toolkit it was shown.
 *
 * The Clot is not in a turn when the user answers, so how the call ended reaches it by its kind: a call that ran
 * is a note, queued for its next message or event; anything else a yes ended in (it failed, its outcome is not
 * known, it was withdrawn, the daemon stopped) is handed to it as a message, which wakes it.
 */
export function composioKind(d: { actions: Pick<ComposioActions, "executeWrite"> & Partial<Pick<ComposioActions, "denied">>; composio: Composio }): AskKind<ComposioPayload> {
  /** A call that did not run, handed to the Clot as a message from the daemon: it starts a turn, so the Clot tells the user. */
  const wake = (ask: { id: number; payload: ComposioPayload }, text: string) => ({
    inbox: { id: `composio-failed:${ask.id}`, text: `[From the daemon] ${text} Tell the user what happened, and ask again only if it is still needed.`, kind: "message" as const, outsider: ask.payload.outsider },
  });
  return {
    kind: "composio",
    answers: ["allow", "block"],
    view: (clot, p) => ({
      heading: `Allow ${labelOf(clot)} to run ${p.toolName}?`,
      shortHeading: `Allow ${p.toolName}?`,
      rows: [
        { label: "Account", value: `${p.account} (${p.audience})` },
        { label: "Tool", value: p.slug },
        ...(p.description ? [{ label: "What it does", value: p.description.replace(/\s+/g, " ").slice(0, 300) }] : []),
        { label: "Why it asks", value: p.why },
      ],
      body: json(p.args),
      labels: { allow: "Run", block: "Decline" },
      ...(p.outsider ? { warning: "From an outsider's report." } : {}),
    }),
    texts: {
      filed: COMPOSIO_FILED,
      already: "This write is already with the user, waiting for their answer.",
      full: (open) => `${open} writes are already with the user, waiting for their answers. Do not ask for more until they answer.`,
      notAsked: (reason) => `The user could not be asked just now${reason ? ` (${reason})` : ""}. Say in your reply what you wanted to do instead.`,
    },

    async onAnswer(ask, answer, io) {
      const p = ask.payload;
      if (answer.action === "block") {
        await io.close("declined", `The user declined ${p.toolName} in ${p.account}; nothing was changed. Do not ask again unless the user asks.`, `Declined: ${p.toolName} in ${p.account}.`);
        return;
      }
      if (answer.action !== "allow" || !io.setBusy()) return;
      const refused = d.actions.denied?.(ask.clot, p.slug);
      if (refused !== undefined) {
        await io.close("failed", null, `Not run: ${refused}`, wake(ask, `The user approved ${p.toolName} in ${p.account}, but it was not run. ${refused}`));
        return;
      }
      // What the user saw must still be what is there: the account may have been changed or removed since.
      const account = d.composio.account(p.account);
      const tool = account && (await d.composio.tool(p.slug).catch(() => undefined));
      if (!account || account.audience !== p.audience || !tool || tool.toolkit !== account.toolkit) {
        await io.close("withdrawn", null, `Withdrawn: ${p.account} changed since ${p.toolName} was asked about.`, wake(ask, `The ask to run ${p.toolName} in ${p.account} was withdrawn: the account changed since it was shown. Nothing was changed.`));
        return;
      }
      const done = await d.actions.executeWrite({ clot: ask.clot, account, tool, args: p.args, reviewed: false });
      if (done.ok) await io.close("approved", `The user approved ${p.toolName} in ${p.account}, and it ran.\n${done.text}`, null);
      else await io.close("failed", null, done.text, wake(ask, `The user approved ${p.toolName} in ${p.account}, but it did not run: ${done.text}`));
    },

    async onFeedback(ask, text, io) {
      const p = ask.payload;
      const message = `[The user's reply to your ask to run ${p.toolName} in ${p.account}. It was not run, and the ask is closed:]\n${text}`;
      await io.close("feedback", null, `Your reply about ${p.toolName} in ${p.account} was passed on; it was not run.`, { inbox: { id: `composio-feedback:${ask.id}`, text: message, kind: "message", outsider: p.outsider } }, "You answered in chat.");
    },

    async onDeadline(ask, io) {
      const p = ask.payload;
      await io.close("timed_out", `The user did not answer your ask to run ${p.toolName} in ${p.account} within ${minutes(waitedMinutes(ask))}, so it was not run. Do not ask again unless the user asks.`, blockedLine(ask));
    },

    async interrupted(ask, io) {
      const p = ask.payload;
      await io.close("failed", null, `Whether ${p.toolName} in ${p.account} ran is not known; check the service.`, wake(ask, `The daemon stopped while ${p.toolName} in ${p.account} was being run, so whether it ran is not known. Check ${p.account.split(":")[0]} before asking again.`));
    },
  };
}
