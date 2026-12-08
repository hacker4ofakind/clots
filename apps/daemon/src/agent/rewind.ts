import { createHash } from "node:crypto";

/**
 * A UUID derived from a chat message's ID. Every user message the daemon feeds a session is sent with it as
 * `SDKUserMessage.uuid`, which Claude Code keeps in the transcript, so a rewind finds the message again without
 * the daemon storing anything.
 */
export function promptIdOf(messageId: string): string {
  const bytes = createHash("sha256").update(`clots-prompt:${messageId}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The transcript holds something the daemon did not put there, so cutting it could discard what nobody has seen. Nothing was changed. */
export class RewindRefusedError extends Error {
  constructor(reason: string) {
    super(`Rewind refused: ${reason}`);
    this.name = "RewindRefusedError";
  }
}

export type CutPlan =
  /** The prompt is not in the transcript (never read by the session, or the session never answered): nothing to cut. */
  | { cut: false }
  /** Keep the first `keepLines` lines of the transcript file. 0 means the prompt opened the session: nothing is kept. */
  | { cut: true; keepLines: number };

interface Entry {
  uuid?: string;
  parentUuid?: string | null;
  type?: string;
  attachment?: { type?: string; source_uuid?: string };
}

function parse(line: string): Entry | undefined {
  if (line.trim() === "") return undefined;
  try {
    const value = JSON.parse(line) as unknown;
    return typeof value === "object" && value !== null ? (value as Entry) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where to cut a session's transcript (one JSON entry per line) to remove the message sent under `promptId` and
 * everything after it. A message that began a turn is an entry with that UUID; one pushed into a running turn is
 * stored as a queued-command attachment naming it as its `source_uuid`. Either way the cut is at the entry's
 * parent, the last entry the session had before it.
 *
 * Throws RewindRefusedError when what would be discarded holds a queued message that did not come from the
 * daemon (it carries no `source_uuid`): the same guard Claude Code's own `--resume-drops-turn` applies.
 */
export function planCut(transcript: string, promptId: string): CutPlan {
  const lines = transcript.split("\n");
  const entries = lines.map(parse);
  const target = entries.findIndex((e) => e !== undefined && ((e.type === "user" && e.uuid === promptId) || (e.type === "attachment" && e.attachment?.type === "queued_command" && e.attachment.source_uuid === promptId)));
  if (target < 0) return { cut: false };
  const parent = entries[target]!.parentUuid;
  const keepLines = parent === null || parent === undefined ? 0 : entries.findIndex((e, i) => i < target && e?.uuid === parent) + 1;
  if (keepLines === 0 && parent !== null && parent !== undefined) throw new RewindRefusedError("the entry before that message is not in the transcript");
  for (let i = keepLines; i < entries.length; i += 1) {
    const e = entries[i];
    if (e?.type === "attachment" && e.attachment?.type === "queued_command" && !e.attachment.source_uuid) throw new RewindRefusedError("the part to discard holds a queued message that was not the daemon's");
  }
  return { cut: true, keepLines };
}
