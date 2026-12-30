import type { Publication } from "./store.js";
import type { Phase } from "./types.js";

/**
 * What the owner, the Clot and a recap are told of a published change. Approved, committed, in a pull request, merged and
 * there on the branch are different things, and each is said only once it was seen. No provider's words are repeated.
 */

export interface ProjectStatus {
  phase: Phase;
  /** A few words, for the folded card. */
  label: string;
  /** The whole sentence. */
  text: string;
  tone: "waiting" | "done" | "attention";
  pull?: { number: number; url: string };
  /** What the owner can do about it. */
  action?: string;
}

/** Why something stopped, in fixed words. */
const REASONS: Record<string, string> = {
  restored: "Clots was restored from a backup, and is checking what was published before that",
  detached: "the Clot is not attached to that repository any more",
  account: "the GitHub account changed or lost its access",
  moved: "the repository was renamed or moved",
  denied: "a permission rule forbids it now",
  unreadable: "a permission rule keeps part of it from being read",
  secret: "part of it looks like a password, token or key now",
  unknown: "GitHub could not be read, so it is not known what else is open",
  ambiguous: "GitHub did not answer clearly, and what it did could not be confirmed",
  refused: "GitHub did not accept it: the branch may be protected, or the account may lack access",
  busy_branch: "a worker is on that branch just now",
  merging: "that pull request is just being merged",
  checks: "its checks failed",
  checks_unknown: "not all of its checks could be read",
  conflict: "the branch holds commits that Clots did not make",
  policy: "the setting for direct changes was changed",
  changed: "what it changes, or rests on, is different now",
  route: "the pull request it was for closed, or goes somewhere else now",
  orphaned: "the branch was rewritten and its commit is gone",
  overlap: "an earlier change to the same file goes first",
  permission: "a permission rule asks before the pull request is opened. Change the rule, or open the pull request from its branch yourself",
  gone: "its branch was deleted before it was merged",
};

const utc = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const RETRY = "Ask the Clot to try again if you want it after all.";

/** What a change does to an earlier one, and what a later one did to it. */
export interface Reversal {
  /** How often it turns an earlier change round: 0 for a change of its own, 1 for an undo, 2 for the undo of an undo. */
  depth: number;
  /** Whether it takes its change back in the pull request that change is still in. */
  inPull: boolean;
  /** Whether it was itself taken back since, once it was on the branch. */
  undone: boolean;
}
const ITSELF: Reversal = { depth: 0, inPull: false, undone: false };

export function statusOf(p: Publication, at: { slug: string; target: string }, r: Reversal = ITSELF): ProjectStatus {
  const pull = p.pull === null ? undefined : { number: p.pull, url: `https://github.com/${at.slug}/pull/${p.pull}` };
  const why = p.reason === null ? undefined : (REASONS[p.reason] ?? "something it needs is missing");
  const because = why ? `: ${why}` : "";
  // An undo says so in every sentence: each can be read without the one before it.
  const undo = r.depth === 0 ? undefined : r.depth % 2 === 1 ? "undo" : "undo of the undo";
  const it = undo ? `The ${undo}` : "It";
  const approved = undo ? `${it} is approved` : "Approved";
  const nothing = undo ? `Nothing of the ${undo} is published yet.` : "Nothing is published yet.";
  const make = (tone: ProjectStatus["tone"], label: string, text: string, action?: string): ProjectStatus => ({ phase: p.phase, label, text, tone, ...(pull ? { pull } : {}), ...(action ? { action } : {}) });
  const step = (tone: ProjectStatus["tone"], label: string, text: string, action?: string) => make(tone, undo ? `U${undo.slice(1)}: ${label.charAt(0).toLowerCase()}${label.slice(1)}` : label, text, action);
  // Until GitHub can be read, no time it goes out by can be promised.
  const unread = p.reason === "unknown" ? "Waiting, GitHub could not be read" : undefined;
  switch (p.phase) {
    case "queued":
    case "claimed":
      return step("waiting", unread ?? "Approved, queued", `${approved} and queued for \`${at.target}\`. ${nothing}${why ? ` Waiting${because}.` : ""}`);
    case "deferred":
      if (why) return step("waiting", unread ?? "Approved, waiting", `${approved}, and not published yet${because}. Clots keeps looking.`);
      return step("waiting", `Waiting, until ${utc(p.dueAt!)} at most`, `${approved}, and waiting for other work into \`${at.target}\` to finish. It goes out on its own at ${utc(p.dueAt!)} at the latest.`);
    case "asking":
      return step("attention", "Waiting for your permission", `${approved}, and waiting for your answer on its permission card. ${nothing}`, "Answer the permission card in this chat.");
    case "declined":
      return step("attention", "Not published: permission declined", `You declined the permission to publish ${undo ? `the ${undo}` : "it"}, so it stays unpublished.`, RETRY);
    case "expired":
      return step("attention", "Not published: the permission card ran out", `${undo ? `The permission card of the ${undo}` : "Its permission card"} ran out without an answer, so it stays unpublished.`, RETRY);
    case "blocked":
      return pull
        ? step("attention", `Blocked in pull request #${p.pull}`, `${it} is in pull request #${p.pull}, which needs a look${because}. It is not in \`${at.target}\` yet.`)
        : step("attention", "Blocked", `${approved}, but not published${because}. Clots keeps looking.`, p.reason === "denied" || p.reason === "refused" ? RETRY : undefined);
    case "committed":
      return step("waiting", "Committed", `${undo ? `${it} is committed` : "Committed"} to \`${p.branch}\`. It is not confirmed in \`${at.target}\` yet.`);
    case "pr_open":
      return step("waiting", `In pull request #${p.pull}`, `${it} is in pull request #${p.pull}, waiting to be merged into \`${at.target}\`.${why ? ` Note${because}.` : ""}`);
    case "merged":
      return step("waiting", `Pull request #${p.pull} merged`, undo ? `Pull request #${p.pull} with the ${undo} was merged. What \`${at.target}\` holds now is being checked.` : `Pull request #${p.pull} was merged. Whether \`${at.target}\` holds the change is being checked.`);
    case "available":
      if (r.undone) return undo ? make("done", "Taken back", `${it} was carried out, and taken back since.`) : make("done", "Undone", `Published, and undone since: \`${at.target}\` does not hold it any more.`);
      if (undo === "undo") {
        if (!p.owned) return make("done", `Gone from ${at.target}`, `The change is gone from \`${at.target}\` already. Someone else took it back, so Clots published nothing.`);
        return make("done", `Undone in ${at.target}`, r.inPull ? `Undone: the change was taken back in its pull request, so \`${at.target}\` does not hold it.` : `Undone: \`${at.target}\` does not hold the change any more. A checkout that is already open still has it until its next update.`);
      }
      if (undo) return make("done", `Back in ${at.target}`, p.owned ? `The undo was taken back: \`${at.target}\` holds the change again. A checkout that is already open has it after its next update.` : `\`${at.target}\` holds the change again already. Someone else put it back, so Clots published nothing.`);
      return make("done", `In ${at.target}`, p.owned ? `Published: \`${at.target}\` holds it now. A checkout that is already open has it after its next update.` : `\`${at.target}\` holds this already. Someone else made the same change, so Clots published nothing.`);
    case "closed":
      return step("attention", "Closed without merging", `Pull request #${p.pull} was closed without being merged, so ${undo ? `the ${undo} is not in \`${at.target}\`` : `\`${at.target}\` does not have it`}. Clots does not publish it again by itself.`, RETRY);
    case "cancelled":
      if (p.reason === "undone") return make("done", undo ? "Taken back" : "Undone", undo ? `A later commit you confirmed took the ${undo} back.` : `A later commit you confirmed took it back, so \`${at.target}\` does not have it.`);
      return step("done", "Cancelled", undo ? `The ${undo} was cancelled before anything of it was published.` : "Cancelled before anything was published.");
    case "review":
      return step("attention", "Needs a new look", `${undo ? `${it} is not` : "Not"} in \`${at.target}\`${because}. Only a new card you confirm goes on with it.`);
  }
}
