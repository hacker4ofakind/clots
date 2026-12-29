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

export function statusOf(p: Publication, at: { slug: string; target: string }): ProjectStatus {
  const pull = p.pull === null ? undefined : { number: p.pull, url: `https://github.com/${at.slug}/pull/${p.pull}` };
  const why = p.reason === null ? undefined : (REASONS[p.reason] ?? "something it needs is missing");
  const because = why ? `: ${why}` : "";
  const make = (tone: ProjectStatus["tone"], label: string, text: string, action?: string): ProjectStatus => ({ phase: p.phase, label, text, tone, ...(pull ? { pull } : {}), ...(action ? { action } : {}) });
  // Until GitHub can be read, no time it goes out by can be promised.
  const unread = p.reason === "unknown" ? "Waiting, GitHub could not be read" : undefined;
  switch (p.phase) {
    case "queued":
    case "claimed":
      return make("waiting", unread ?? "Approved, queued", `Approved and queued for \`${at.target}\`. Nothing is published yet.${why ? ` Waiting${because}.` : ""}`);
    case "deferred":
      if (why) return make("waiting", unread ?? "Approved, waiting", `Approved, and not published yet${because}. Clots keeps looking.`);
      return make("waiting", `Waiting, until ${utc(p.dueAt!)} at most`, `Approved, and waiting for other work into \`${at.target}\` to finish. It goes out on its own at ${utc(p.dueAt!)} at the latest.`);
    case "asking":
      return make("attention", "Waiting for your permission", "Approved, and waiting for your answer on its permission card. Nothing is published yet.", "Answer the permission card in this chat.");
    case "declined":
      return make("attention", "Not published: permission declined", "You declined the permission to publish it, so it stays unpublished.", RETRY);
    case "expired":
      return make("attention", "Not published: the permission card ran out", "Its permission card ran out without an answer, so it stays unpublished.", RETRY);
    case "blocked":
      return pull
        ? make("attention", `Blocked in pull request #${p.pull}`, `It is in pull request #${p.pull}, which needs a look${because}. It is not in \`${at.target}\` yet.`)
        : make("attention", "Blocked", `Approved, but not published${because}. Clots keeps looking.`, p.reason === "denied" || p.reason === "refused" ? RETRY : undefined);
    case "committed":
      return make("waiting", "Committed", `Committed to \`${p.branch}\`. It is not confirmed in \`${at.target}\` yet.`);
    case "pr_open":
      return make("waiting", `In pull request #${p.pull}`, `It is in pull request #${p.pull}, waiting to be merged into \`${at.target}\`.${why ? ` Note${because}.` : ""}`);
    case "merged":
      return make("waiting", `Pull request #${p.pull} merged`, `Pull request #${p.pull} was merged. Whether \`${at.target}\` holds the change is being checked.`);
    case "available":
      return make("done", `In ${at.target}`, p.owned ? `Published: \`${at.target}\` holds it now. A checkout that is already open has it after its next update.` : `\`${at.target}\` holds this already. Someone else made the same change, so Clots published nothing.`);
    case "closed":
      return make("attention", "Closed without merging", `Pull request #${p.pull} was closed without being merged, so \`${at.target}\` does not have it. Clots does not publish it again by itself.`, RETRY);
    case "cancelled":
      return p.reason === "undone" ? make("done", "Undone", `A later commit you confirmed took it back, so \`${at.target}\` does not have it.`) : make("done", "Cancelled", "Cancelled before anything was published.");
    case "review":
      return make("attention", "Needs a new look", `Not in \`${at.target}\`${because}. Only a new card you confirm goes on with it.`);
  }
}
