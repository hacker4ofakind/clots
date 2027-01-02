export type Effort = "low" | "medium" | "high" | "xhigh";
/** The main session only ever runs at these. */
/** The models a Clot can run on, by the short names the tools and the configuration use: the first three on a Claude plan, the others on a ChatGPT one. */
export type ModelName = "opus" | "sonnet" | "haiku" | "astra" | "sol" | "terra";

/** Why a session was started: the previous one filled its context, the user asked for a fresh one, or the Clot moved onto a repository. */
/** "lost": there is no recap, and the seed is the chat's last messages. "engine": the Clot moved to OpenCode with a recap; only old rows have it. */
export type SeedReason = "context" | "user" | "move" | "usage" | "engine" | "lost";

export interface FileChange {
  path: string;
  added: number;
  removed: number;
}

/** What a turn changed and ran. Shown to the user; never sent back to the session. */
export interface TurnActivity {
  files: FileChange[];
  commands: string[];
}

/** resetsAt is a Unix timestamp in seconds. */
export interface LimitInfo {
  resetsAt: number;
}
