import { z } from "zod";
import { AUDIT_TOOL_SERVER } from "../agent/command-check.js";
import type { InspectArgs, SetupArgs } from "../improvements/setup-tools.js";
import type { ProposalArgs } from "../improvements/tools.js";
import { estimateTokens } from "./budget.js";
import type { ConfinedTools } from "./tools.js";

/**
 * What a confined turn is offered: each tool's name, what it takes and what it runs. Apart from the server that serves
 * them, so that their size can be counted and their names allowed without it.
 */

/** A proposal's fields as a confined turn is given them: shorter, as its room is counted. */
const confinedProposal = {
  action: z.enum(["save", "remove"]),
  title: z.string().max(80).optional().describe("Short name, as in MEMORY.md."),
  description: z.string().max(200).optional().describe("When it matters."),
  text: z.string().max(4000).optional().describe("For save: the preference in the user's terms. Never a secret."),
  type: z.string().max(20).optional(),
  file: z.string().max(130).optional().describe("Existing memory file, if not named after the topic."),
  reason: z.string().max(600).describe("Why, in the user's terms."),
  evidence_summary: z.string().max(600),
  recommend: z.enum(["this_clot", "all_clots"]),
  why_scope: z.string().max(300),
};

/** One envelope for create and revise: the daemon checks each format, and describes it on demand. */
const confinedSetup = {
  topic: z.string(),
  title: z.string().max(80),
  reason: z.string().max(600),
  evidence: z.array(z.string()).max(10).optional(),
  evidence_summary: z.string().max(600),
  recommend: z.enum(["this_clot", "all_clots", "this_project"]),
  why_scope: z.string().max(300),
  intent: z.record(z.string(), z.unknown()).optional().describe("{op, to?, from?, content?}"),
  project: z.record(z.string(), z.unknown()).optional().describe("With this_project, instead of intent."),
};

/** The tools of a confined turn: each with its name, what it takes and what it runs. */
export function confinedToolSpecs(tools: ConfinedTools): { name: string; description: string; shape: z.ZodRawShape; run: (a: never) => Promise<string> }[] {
  const specs: ({ name: string; description: string; shape: z.ZodRawShape; run: (a: never) => Promise<string> } | undefined)[] = [
    { name: "memory_inspect", description: "Reads memory and guidance: ls, cat FILE, grep -F TEXT [FILE], wc -l. Nothing else runs.", shape: { command: z.string().max(400) }, run: (a) => tools.inspect(a) },
    { name: "memory_history", description: "Your earlier proposals, what was declined or suppressed, and the ids of the user's recent messages.", shape: {}, run: () => tools.memoryHistory() },
    tools.memoryPropose && {
      name: "memory_propose",
      description: "Puts one independent memory change to the user as a card. Do not wait for the answer.",
      shape: { topic: z.string().describe("lowercase-with-hyphens"), evidence: z.array(z.string()).min(1).max(10).describe("IDs of the user's own messages."), ...confinedProposal },
      run: (a: ProposalArgs & { topic: string; evidence: string[] }) => tools.memoryPropose!(a),
    },
    { name: "memory_revise", description: "Replaces a proposal that still waits. The new card needs its own answer.", shape: { proposal: z.number().int(), evidence: z.array(z.string()).max(10).optional(), ...confinedProposal }, run: (a: ProposalArgs & { proposal: number }) => tools.memoryRevise(a) },
    tools.memoryReviewed && { name: "memory_reviewed", description: "Records that you reviewed one weekly entry, whatever you concluded.", shape: { item: z.string(), revision: z.string() }, run: (a: { item: string; revision: string }) => tools.memoryReviewed!(a) },
    tools.memoryFeedback && {
      name: "memory_feedback",
      description: "Keeps what the user just said about the proposal with it.",
      shape: { proposal: z.number().int(), message: z.string(), feedback: z.enum(["explain", "stop", "resume"]) },
      run: (a: { proposal: number; message: string; feedback: "explain" | "stop" | "resume" }) => tools.memoryFeedback!(a),
    },
    tools.setupInspect && {
      name: "setup_inspect",
      description: "Rules, permissions, skills, extensions, subscriptions, the project's guidance: what=guide|list|read|schema.",
      shape: { what: z.enum(["list", "read", "schema", "guide"]), family: z.enum(["memory", "guidance", "permission", "skill", "extension", "subscription", "project"]).optional(), id: z.string().max(300).optional(), offset: z.number().int().min(0).optional(), pull: z.number().int().positive().optional() },
      run: (a: InspectArgs) => tools.setupInspect!(a),
    },
    tools.setupPropose && { name: "setup_propose", description: "Puts one setup change or move to the user. Get its format from setup_inspect first.", shape: confinedSetup, run: (a: SetupArgs) => tools.setupPropose!(a) },
    tools.setupRevise && { name: "setup_revise", description: "Replaces a setup proposal that still waits.", shape: { proposal: z.number().int(), ...confinedSetup }, run: (a: SetupArgs & { proposal: number }) => tools.setupRevise!(a) },
  ];
  return specs.filter((spec) => spec !== undefined);
}

/** An estimate of what the confined tools' definitions add to each request. */
export function confinedToolTokens(tools: ConfinedTools): number {
  return estimateTokens(JSON.stringify(confinedToolSpecs(tools).map((spec) => ({ name: `mcp__${AUDIT_TOOL_SERVER}__${spec.name}`, description: spec.description, input_schema: z.toJSONSchema(z.object(spec.shape)) }))));
}
