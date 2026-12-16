import type { AccountBase } from "./config.js";
import type { ClotEvent } from "./events/types.js";
import { matchesPrefilter, type RoutingRule } from "./rulebook.js";

/** Where an account sends its events: to one Clot, or to be routed. */
export type Binding = { clot: string } | "shared";

/** Where an event went, and how that was decided. Without a Clot, `how` is why it went nowhere. */
export interface Route {
  clot?: string;
  how: string;
  /** No rule placed an event from a shared source: the first Clot is asked which Clot it belongs to. */
  unplaced?: boolean;
}

export interface RouterDeps {
  /** The binding of the event's account. Undefined for a GitHub repository no Clot is bound to. */
  bindingOf: (event: ClotEvent) => Binding | undefined;
  /** The routing rules in force. */
  rules: () => RoutingRule[];
  /** The first Clot's name: where an event no one else can be named for goes. A function, as Clots come and go. */
  first: () => string | undefined;
}

/**
 * Picks the Clot for an event: the account's own Clot, else the first routing rule that
 * matches, else the first Clot, unplaced. A GitHub repository no Clot is bound to goes to the
 * first Clot, and is not unplaced.
 */
export class EventRouter {
  constructor(private d: RouterDeps) {}

  route(event: ClotEvent): Route {
    const binding = this.d.bindingOf(event);
    if (binding === undefined) return this.toFirst("no Clot is bound to this repository", "no Clot is bound to this repository");
    if (binding !== "shared") return { clot: binding.clot, how: "bound" };

    const rule = this.d.rules().find((candidate) => matchesPrefilter(candidate, event));
    if (rule) return { clot: rule.clot, how: "routing rule" };

    const first = this.toFirst("first Clot: no routing rule matched", "no routing rule matched, and there is no Clot");
    return first.clot === undefined ? first : { ...first, unplaced: true };
  }

  private toFirst(how: string, nowhere: string): Route {
    const first = this.d.first();
    return first === undefined ? { how: nowhere } : { clot: first, how };
  }
}

/**
 * The binding of an event's account: a GitHub repository by the Clot whose repoUrl names it, a
 * recipe by the file it is written in, any other source by its configured account. An account
 * that is not configured is treated as shared.
 */
export function bindingResolver(o: {
  repos: Map<string, string>;
  /** A function, for accounts that come and go while the daemon runs. */
  accounts: (AccountBase & { source: string })[] | (() => (AccountBase & { source: string })[]);
  recipes?: (name: string) => Binding | undefined;
}): (event: ClotEvent) => Binding | undefined {
  return (event) => {
    if (event.source === "github") {
      const clot = o.repos.get(event.place);
      return clot === undefined ? undefined : { clot };
    }
    const account = (typeof o.accounts === "function" ? o.accounts() : o.accounts).find((candidate) => candidate.source === event.source && candidate.account === event.account);
    if (account) return account.clot === undefined ? "shared" : { clot: account.clot };
    return o.recipes?.(event.source) ?? "shared";
  };
}
