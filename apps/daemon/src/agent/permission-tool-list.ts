import { tool } from "@anthropic-ai/claude-agent-sdk";
import { PERMISSION_ACTIONS, PERMISSION_NOTE_MAX } from "@clots/ui-api-schemas";
import { z } from "zod";
import type { SharedTools } from "../tools.js";

const always = { alwaysLoad: true };
const rule = z.string().min(1).max(500).describe("The rule: Bash(npm publish:*), Read(path), Edit(path), WebFetch(domain:host), Clots(<daemon tool>), Composio(<slug glob>), Mcp(<server>:<tool glob>), mcp__<connector>__<tool glob>, Browser(<host glob>) or Delete(<path glob>).");
const scope = z.enum(["all", "this"]).describe('"all" binds every Clot, "this" only yours.');
const action = z.enum(PERMISSION_ACTIONS);

/** The permission tools, on the main session's server and a worker's alike. The daemon decides what needs the user's yes. */
export function permissionToolList(tools: SharedTools, reply: (run: () => Promise<string>) => Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }>) {
  const { permissionList, permissionAdd, permissionChange, permissionRemove } = tools;
  if (!permissionList || !permissionAdd || !permissionChange || !permissionRemove) return [];
  return [
    tool("permission_list", "Lists the ask and deny rules that bind you: those of every Clot, then your own, each with its note.", {}, () => reply(() => permissionList()), always),
    tool(
      "permission_add",
      "Adds an ask or deny rule. It applies at once and is posted with its undo; adding a rule for every Clot from a turn an outsider's text started is put to the user.",
      { rule, action, scope, note: z.string().max(PERMISSION_NOTE_MAX).optional().describe("Why, in a few words. It is shown as your note.") },
      (a) => reply(() => permissionAdd(a)),
      always,
    ),
    tool("permission_change", "Changes a rule between ask and deny. Making an ask a deny applies at once; making a deny an ask is put to the user.", { rule, scope, action }, (a) => reply(() => permissionChange(a)), always),
    tool("permission_remove", "Removes a rule. Every removal is put to the user.", { rule, scope }, (a) => reply(() => permissionRemove(a)), always),
  ];
}
