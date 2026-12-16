import { labelOf } from "../clot-name.js";
import type { AskKind } from "../asks.js";
import { blockedLine } from "./common.js";

export interface MemoryPayload {
  file: string;
  /** The text the user is asked about. */
  text: string;
  /** The text in force now, if the file is in force. */
  approved?: string;
}

/**
 * A global memory a Clot wrote in a turn an outsider's text started, asked about before memory changes became proposals.
 * No new ones are made: this kind answers those an earlier version left open. Allowing one applies it when the memory is
 * still the one it was asked against; anything else puts the current contents back.
 */
export function memoryKind(d: {
  resolve(clot: string, payload: MemoryPayload, answer: "yes" | "no"): Promise<{ note: string | null; line: string }>;
  /** Marks the writing Clot's copy to be put back to the text in force; the folder is written soon after. Store writes only, so it can join a transaction. */
  restore(clot: string, payload: MemoryPayload): void;
  /** Whether this very text is in force: a yes was carried out. */
  inForce(payload: MemoryPayload): boolean;
  /** Why the memory has moved on since the question was asked, when it has. */
  moot?(clot: string, payload: MemoryPayload): string | undefined;
  /** Whether a text holds what looks like a credential, which no card shows. */
  secret?(text: string): boolean;
}): AskKind<MemoryPayload> {
  return {
    kind: "memory",
    answers: ["allow", "block"],
    view: (clot, p) => ({
      heading: `Allow ${labelOf(clot)} to give every Clot a memory?`,
      shortHeading: "Allow a global memory?",
      rows: [{ label: "File", value: d.secret?.(p.file) ? "Not shown" : p.file }, { label: "Source", value: "Started by text from an outsider" }],
      ...([p.file, p.text, p.approved].some((text) => text !== undefined && d.secret?.(text))
        ? { body: "Not shown: it holds what looks like a password, token or key." }
        : { body: p.text, ...(p.approved === undefined ? {} : { previous: p.approved }) }),
      bodyProse: true,
      labels: { allow: "Allow", block: "Decline" },
      warning: "Every Clot would trust it from then on.",
    }),
    texts: {
      filed: "Put to the user.",
      already: "Already with the user.",
      full: (n) => `Not asked: ${n} global memories already wait for the user.`,
      notAsked: () => "The user could not be asked just now.",
    },
    async onAnswer(ask, answer, io) {
      if (answer.action !== "allow" && answer.action !== "block") return;
      if (!io.setBusy()) return;
      const { note, line } = await d.resolve(ask.clot, ask.payload, answer.action === "allow" ? "yes" : "no");
      await io.close(answer.action === "allow" ? "approved" : "declined", note, line);
    },

    // Silence never approves: an unanswered memory is answered no, so the Clot's copy is put back.
    async onDeadline(ask, io) {
      if (!io.setBusy()) return;
      const { note, line } = await d.resolve(ask.clot, ask.payload, "no");
      await io.close("timed_out", note, `${blockedLine(ask)} ${line}`);
    },

    // An outsider's text never goes in force without a yes: a question that ends any other way puts
    // the Clot's copy back, so a later check cannot take it for a change of the user's own.
    async interrupted(ask, io) {
      // A yes carried out before the stop stands, and is said so.
      if (d.inForce(ask.payload)) {
        await io.close("approved", `The user approved the global memory ${ask.payload.file}. It is now in every Clot's memory.`, `Approved. Global memory \`${ask.payload.file}\` is in force for every Clot.`);
        return;
      }
      d.restore(ask.clot, ask.payload);
      await io.close(
        "failed",
        `The daemon stopped while carrying out the user's answer about the global memory ${ask.payload.file}. It is not in force, and your copy was put back. Write it again only if the user asks.`,
        `Clots stopped while carrying out your answer, so global memory \`${ask.payload.file}\` is not in force and the Clot's copy was put back.`,
      );
    },

    stale: (ask) => d.moot?.(ask.clot, ask.payload),

    withdrawn(ask) {
      d.restore(ask.clot, ask.payload);
    },
  };
}
