import type { PermissionAction } from "@clots/ui-api-schemas";
import type { AskKind } from "../asks.js";
import { labelOf } from "../clot-name.js";
import type { DefaultRule } from "../permissions/defaults.js";
import type { PermissionEdits } from "../permissions/edits.js";
import { blockedLine, minutes, waitedMinutes } from "./common.js";

/** A change to the permission rules that needs the user's yes: a loosening, a shared rule from an outsider's turn, or new defaults. */
export type PermissionPayload =
  | { op: "add" | "change" | "remove"; clot?: string; rule: string; /** The rule as it must still be on a yes; absent for one that must not be there. */ from?: PermissionAction; /** Absent for a removal. */ to?: PermissionAction; note?: string; outsider: boolean }
  | { op: "defaults"; rules: DefaultRule[]; outsider: false };

export const PERMISSION_FILED = "Put to the user in your chat. Do not wait for the answer, and do not say it was done. Allowing it changes the rule exactly as shown; you will be told the outcome.";

const diffLine = (action: PermissionAction | undefined, rule: string) => (action === undefined ? "" : `${action}: ${rule}`);

const what = (p: PermissionPayload) => (p.op === "defaults" ? "the new default rules" : `the permission rule ${p.rule}`);

export function permissionKind(d: { edits: Pick<PermissionEdits, "swap"> }): AskKind<PermissionPayload> {
  return {
    kind: "permission",
    answers: ["allow", "block"],
    view: (clot, p) =>
      p.op === "defaults"
        ? {
            heading: "New default rules",
            shortHeading: "New default rules",
            rows: [{ label: "Applies to", value: "All Clots" }],
            previous: "",
            body: p.rules.map((r) => diffLine("ask", r.rule)).join("\n"),
            labels: { allow: "Add them", block: "Decline" },
          }
        : {
            heading: `Allow ${labelOf(clot)} to ${p.op} a permission rule?`,
            shortHeading: "Allow a rule change?",
            rows: [{ label: "Applies to", value: p.clot === undefined ? "All Clots" : labelOf(p.clot) }, ...(p.note ? [{ label: "Note", value: p.note }] : [])],
            previous: diffLine(p.from, p.rule),
            body: diffLine(p.to, p.rule),
            labels: { allow: "Allow", block: "Decline" },
            ...(p.outsider ? { warning: "From an outsider's report." } : {}),
          },
    texts: {
      filed: PERMISSION_FILED,
      already: "This change is already with the user, waiting for their answer.",
      full: (open) => `${open} permission changes are already with the user, waiting for their answers. Do not ask for more until they answer.`,
      notAsked: (reason) => `The user could not be asked just now${reason ? ` (${reason})` : ""}.`,
    },

    async onAnswer(ask, answer, io) {
      const p = ask.payload;
      if (answer.action === "block") {
        await io.close("declined", `The user declined the change to ${what(p)}; nothing was changed. Do not ask again unless the user asks.`, "Declined: no permission rule was changed.");
        return;
      }
      if (answer.action !== "allow" || !io.setBusy()) return;
      if (p.op === "defaults") {
        let added = 0;
        // A rule the file has by now is left as it is.
        for (const rule of p.rules) if ((await d.edits.swap(undefined, rule.rule, undefined, { action: "ask", note: rule.note })).ok) added++;
        await io.close("approved", "The user added the new default permission rules.", `Added ${added} permission rule${added === 1 ? "" : "s"}.`);
        return;
      }
      const done = await d.edits.swap(p.clot, p.rule, p.from, p.to && { action: p.to, note: p.note });
      if (!done.ok) {
        await io.close("withdrawn", `The user allowed the change to ${what(p)}, but nothing was changed: ${done.error}`, done.error);
        return;
      }
      await io.close("approved", `The user approved the change to ${what(p)}, and it is in force.`, p.to === undefined ? `Removed the rule \`${p.rule}\`.` : `The rule \`${p.rule}\` is now ${p.to}.`);
    },

    // What the user types is about a change the Clot asked for; new defaults are the daemon's own, and take no reply.
    feedbackFor: (p) => p.op !== "defaults",
    async onFeedback(ask, text, io) {
      const p = ask.payload;
      await io.close("feedback", null, "Your reply about the permission rule was passed on; nothing was changed.", {
        inbox: { id: `permission-feedback:${ask.id}`, text: `[The user's reply to your proposed change to ${what(p)}. It was not made, and the ask is closed:]\n${text}`, kind: "message", outsider: p.outsider },
      }, "You answered in chat.");
    },

    async onDeadline(ask, io) {
      await io.close("timed_out", `The user did not answer your change to ${what(ask.payload)} within ${minutes(waitedMinutes(ask))}, so nothing was changed. Do not ask again unless the user asks.`, blockedLine(ask));
    },

    async interrupted(ask, io) {
      await io.close("failed", `The daemon stopped while the change to ${what(ask.payload)} was being saved. permission_list shows whether it was.`, "Whether the permission rule was changed is not known; check Settings, Permissions.");
    },
  };
}
