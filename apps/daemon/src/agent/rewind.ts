import { createHash } from "node:crypto";

/** A UUID derived from a chat message's ID, which a session keeps it under: a rewind finds the message again without the daemon storing anything. */
export function promptIdOf(messageId: string): string {
  const bytes = createHash("sha256").update(`clots-prompt:${messageId}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The session holds something the daemon did not put there, so cutting it could discard what nobody has seen. Nothing was changed. */
export class RewindRefusedError extends Error {
  constructor(reason: string) {
    super(`Rewind refused: ${reason}`);
    this.name = "RewindRefusedError";
  }
}
