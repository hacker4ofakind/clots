import type { BrowserReviewer } from "./reviewer.js";
import type { CheckInput, Decision } from "./tools.js";

/** Words that make an action an ask at once: whole words, any case. "Postpone", "Posted" and "Sender" are not among them. */
export const KEYWORD = /\b(send|post|buy|delete|remove|share|purchase)\b/i;

/** Roles of the things whose press goes to the reviewer; links are for the keyword list only. */
const BUTTON_ROLES = new Set(["button", "menuitem", "menuitemcheckbox", "menuitemradio"]);
/** Roles whose own name is what a person sees on the thing they press (Enter on one is its press). */
const PRESS_ROLES = new Set([...BUTTON_ROLES, "link"]);

/** How many "low" verdicts are kept for one worker. */
const CACHE_PER_WORKER = 500;

/** The keyword the name contains, or undefined. */
export function matchesKeyword(name: string): string | undefined {
  return KEYWORD.exec(name)?.[1]?.toLowerCase();
}

/** `localhost`, `127.0.0.1`, `[::1]` and `*.localhost`: pages the Clot is testing, never checked. */
export function isLocalUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");
}

/** Whether the reviewer rates this action: a button, a menu item, or Enter (not a link's). */
export function reachesReviewer(i: CheckInput): boolean {
  if (i.action === "enter") return !i.element.isLink;
  return !i.element.isLink && BUTTON_ROLES.has(i.element.role);
}

/** The names the keyword list reads: the element's own, or for Enter the form's submit button (and a focused button's own). */
function names(i: CheckInput): string[] {
  if (i.action !== "enter") return [i.element.name];
  return [i.form?.submitName, PRESS_ROLES.has(i.element.role) ? i.element.name : undefined].filter((n): n is string => typeof n === "string" && n !== "");
}

const originAndPath = (url: string): string => {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return url;
  }
};

/**
 * What the checks say about an action (spec 6): a local page goes free, then the keyword list, then the pre-filter, then the reviewer
 * for what reaches it. In a dry run, anything on a non-local page that would be checked returns `dryRun` instead of being decided.
 */
export class BrowserChecks {
  /** "Low" verdicts per worker, kept for the worker's life: (origin+path, role, name). */
  private low = new Map<string, Set<string>>();

  constructor(private d: { reviewer: BrowserReviewer }) {}

  async decide(clot: string, input: CheckInput): Promise<Decision> {
    if (isLocalUrl(input.url)) return { go: true };
    const hit = names(input).map(matchesKeyword).find((k) => k !== undefined);
    if (hit !== undefined) return input.dryRun ? { dryRun: true } : { ask: "keyword", reason: `Its name has the word "${hit}".` };
    if (input.dryRun) return { dryRun: true };
    if (!reachesReviewer(input)) return { go: true };

    const who = input.worker ?? "main";
    const key = `${originAndPath(input.url)}\n${input.element.role}\n${input.element.name}`;
    if (this.low.get(who)?.has(key)) return { go: true };
    try {
      const verdict = await this.d.reviewer.review(clot, scrub(input));
      if (verdict?.rating === "low") {
        this.remember(who, key);
        return { go: true };
      }
      if (verdict?.rating === "high" && typeof verdict.reason === "string" && verdict.reason !== "") return { ask: "reviewer", reason: verdict.reason };
    } catch (error) {
      console.error(`[${clot}] the browser reviewer failed:`, error instanceof Error ? error.message : error);
    }
    return { ask: "reviewer", reason: "The action could not be rated, so it is asked." };
  }

  /** A worker is done: its cached ratings go. */
  forget(worker: string): void {
    this.low.delete(worker);
  }

  private remember(who: string, key: string): void {
    let set = this.low.get(who);
    if (!set) this.low.set(who, (set = new Set()));
    if (set.size >= CACHE_PER_WORKER) set.delete(set.values().next().value!);
    set.add(key);
  }
}

/** What the reviewer is handed: a password's value is dropped here, whatever the caller sent. */
function scrub(i: CheckInput): CheckInput {
  if (!i.form) return i;
  return { ...i, form: { ...i.form, fields: i.form.fields.map((f) => (f.type.toLowerCase() === "password" ? { ...f, value: "" } : f)) } };
}
