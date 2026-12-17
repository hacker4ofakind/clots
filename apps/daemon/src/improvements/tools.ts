import type { TurnContext } from "../tools.js";
import type { Improvements, Submission } from "./service.js";
import type { Scope } from "./types.js";

/** What a tool call says about a proposal; the daemon takes who is asking from the turn, never from the call. */
export interface ProposalArgs {
  topic?: string;
  action: "save" | "remove";
  title?: string;
  description?: string;
  text?: string;
  type?: string;
  file?: string;
  reason: string;
  evidence?: string[];
  evidence_summary: string;
  recommend: "this_clot" | "all_clots";
  why_scope: string;
}

/** The main session's memory tools. */
export interface MemoryTools {
  memoryPropose(a: ProposalArgs & { topic: string; evidence: string[] }): Promise<string>;
  memoryRevise(a: ProposalArgs & { proposal: number }): Promise<string>;
  memoryHistory(): Promise<string>;
  memoryFeedback(a: { proposal: number; message: string; feedback: "explain" | "stop" | "resume" }): Promise<string>;
  memoryUndo(a: { proposal: number; evidence: string }): Promise<string>;
}

const OUTSIDER = "Refused: this turn came from an outsider's text, so nothing about memory can be proposed from it. Raise it with the user in a turn of theirs.";

const scopeOf = (recommend: ProposalArgs["recommend"]): Scope => (recommend === "all_clots" ? "all" : "clot");

export const submissionOf = (a: ProposalArgs): Omit<Submission, "topic" | "evidence"> => ({
  action: a.action,
  title: a.title,
  description: a.description,
  text: a.text,
  type: a.type,
  file: a.file,
  reason: a.reason,
  evidenceSummary: a.evidence_summary,
  recommend: scopeOf(a.recommend),
  whyScope: a.why_scope,
});

const said = (result: { message: string } | { refused: string }) => ("refused" in result ? result.refused : result.message);

export function memoryTools(improvements: Improvements, ctx: TurnContext): MemoryTools {
  const unless = async (refused: boolean, why: string, run: () => Promise<string>) => (refused ? why : run());
  return {
    memoryPropose: (a) => unless(ctx.outsider, OUTSIDER, async () => said(await improvements.submit(ctx.clot, { ...submissionOf(a), topic: a.topic, evidence: a.evidence }))),
    memoryRevise: (a) => unless(ctx.outsider, OUTSIDER, async () => said(await improvements.revise(ctx.clot, a.proposal, { ...submissionOf(a), evidence: a.evidence }))),
    memoryHistory: async () => improvements.history(ctx.clot),
    // Only the user's own turn carries what they said about a proposal: a report or an event cannot stop or restart suggestions.
    memoryFeedback: (a) => unless(ctx.outsider || ctx.kind !== "chat", "Refused: only in a turn the user's own message started.", async () => improvements.feedback(ctx.clot, a)),
    memoryUndo: (a) => unless(ctx.outsider, OUTSIDER, async () => said(await improvements.undo(ctx.clot, a))),
  };
}
