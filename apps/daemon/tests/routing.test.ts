import { describe, expect, it } from "vitest";
import type { ClotEvent } from "../src/events/types.js";
import { bindingResolver, EventRouter, type Binding } from "../src/routing.js";
import type { RoutingRule } from "../src/rulebook.js";

const mail: ClotEvent = { id: "email:gmail:<m1@x>", source: "email", account: "gmail", kind: "email", place: "me+shop@gmail.com", actor: "jane@example.com", title: "Refund?", body: "", url: "", ref: "<m1@x>", subject: "thread:<m1@x>", automated: false, outsider: false, receivedAt: 0 };

function router(o: { binding?: Binding; rules?: RoutingRule[]; first?: string }) {
  return new EventRouter({
    bindingOf: () => o.binding,
    rules: () => o.rules ?? [],
    first: () => o.first,
  });
}

describe("EventRouter", () => {
  it("sends a bound account's events to its Clot, whatever the rules say", () => {
    expect(router({ binding: { clot: "graphite" }, rules: [{ source: "email", clot: "shop" }] }).route(mail)).toEqual({ clot: "graphite", how: "bound" });
  });

  it("routes a shared account's event by the first rule that matches", () => {
    const r = router({ binding: "shared", rules: [{ place: "other@x.ch", clot: "graphite" }, { source: "email", place: "ME+shop@gmail.com", clot: "shop" }], first: "life" });
    expect(r.route(mail)).toEqual({ clot: "shop", how: "routing rule" });
  });

  it("sends an event no rule matches to the first Clot, unplaced", () => {
    expect(router({ binding: "shared", first: "life" }).route(mail)).toEqual({ clot: "life", how: "first Clot: no routing rule matched", unplaced: true });
  });

  it("goes nowhere without a first Clot, and says why", () => {
    expect(router({ binding: "shared" }).route(mail)).toEqual({ how: "no routing rule matched, and there is no Clot" });
  });

  it("sends an event from an unbound GitHub repository to the first Clot, which is not unplaced", () => {
    expect(router({ binding: undefined, first: "life" }).route({ ...mail, source: "github" })).toEqual({ clot: "life", how: "no Clot is bound to this repository" });
    expect(router({ binding: undefined }).route({ ...mail, source: "github" })).toEqual({ how: "no Clot is bound to this repository" });
  });
});

describe("bindingResolver", () => {
  const resolve = bindingResolver({
    repos: new Map([["octo/widgets", "graphite"]]),
    accounts: [
      { source: "stripe", account: "shop", clot: "shop", shared: false },
      { source: "email", account: "gmail", shared: true },
    ],
    recipes: (name) => (name === "linear-second" ? { clot: "graphite" } : undefined),
  });

  it("binds a GitHub repository, an account and a recipe, and knows a shared account", () => {
    expect(resolve({ ...mail, source: "github", account: "github", place: "octo/widgets" })).toEqual({ clot: "graphite" });
    expect(resolve({ ...mail, source: "github", account: "github", place: "octo/other" })).toBeUndefined();
    expect(resolve({ ...mail, source: "stripe", account: "shop" })).toEqual({ clot: "shop" });
    expect(resolve(mail)).toBe("shared");
    expect(resolve({ ...mail, source: "linear-second", account: "linear-second" })).toEqual({ clot: "graphite" });
    expect(resolve({ ...mail, source: "email", account: "unknown" })).toBe("shared");
  });
});
