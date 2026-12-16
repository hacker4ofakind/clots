import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AskResult } from "@clots/ui-api-schemas";
import { AskOutcome } from "@/components/clots/ask-card";
import { ProposalForm } from "@/components/clots/proposal-form";
import { endedOutcomes, type Item } from "@/components/clots/chat-items";

const html = (result?: AskResult) => renderToStaticMarkup(<AskOutcome text="Done." result={result} />);

/** Each result's icon is a different drawing, so the markup of each differs from every other. */
describe("an ended ask's icon", () => {
  const results: AskResult[] = ["approved", "declined", "timed_out", "failed", "feedback", "withdrawn"];

  it("is a different icon for every result, and says the result", () => {
    const drawn = results.map((r) => html(r).match(/<svg.*<\/svg>/)![0]);
    expect(new Set(drawn).size).toBe(results.length);
    for (const r of results) expect(html(r)).toContain(`data-ask-result="${r}"`);
  });

  it("keeps the check mark for a row closed before results were kept", () => {
    expect(html(undefined)).toContain('data-ask-result="approved"');
    expect(html(undefined).match(/<svg.*<\/svg>/)![0]).toBe(html("approved").match(/<svg.*<\/svg>/)![0]);
  });
});

describe("endedOutcomes", () => {
  const item = (id: number, ask?: Item["ask"]): Item => ({ message: { id: `m${id}`, kind: "ask", ref: String(id) } as Item["message"], ask });

  it("takes the result from the stream, then from the card the page carried, and leaves it absent for an old row", () => {
    const items = [item(1), item(2, { id: 2, state: "closed", outcome: "Declined.", result: "declined" }), item(3, { id: 3, state: "closed", outcome: "Old." })];
    const ended = endedOutcomes(items, { 1: { text: "Timed out.", result: "timed_out" } });
    expect(ended.get(1)).toEqual({ text: "Timed out.", result: "timed_out" });
    expect(ended.get(2)).toEqual({ text: "Declined.", result: "declined" });
    expect(ended.get(3)).toEqual({ text: "Old.", result: undefined });
  });
});

describe("a memory proposal's choices", () => {
  const proposal = {
    revision: 3,
    reason: "You corrected me twice.",
    recommended: "all" as const,
    recommendedWhy: "It is about you, not this project.",
    choices: [
      { scope: "clot" as const, label: "Only this Clot", consequence: "Saved to Home's own memory.", file: "github-cli.md", listed: "Own", body: "Use `gh` for GitHub." },
      { scope: "all" as const, label: "All Clots", consequence: "Saved for every Clot.", file: "global-clot-github-cli.md", listed: "Shared", body: "Use `gh` for GitHub." },
    ],
  };
  const html = () => renderToStaticMarkup(<ProposalForm proposal={proposal} details={() => null} off={false} working={false} send={() => undefined} />);

  it("offers Deny and each scope, choosing none for the user and offering no Confirm before a choice", () => {
    const out = html();
    const buttons = [...out.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1]!.replace(/<[^>]*>/g, ""));
    expect(buttons).toEqual(["Deny", "Only this Clot", "All Clots"]);
    expect(out).not.toContain('aria-pressed="true"');
    expect(out).toContain("Recommended: All Clots");
    // What a choice does is shown once it is picked, not before.
    expect(out).not.toContain("Saved for every Clot.");
  });

  it("recommends nothing when the recommended scope is not offered, not moving its reason onto another", () => {
    const out = renderToStaticMarkup(<ProposalForm proposal={{ ...proposal, choices: [proposal.choices[0]!] }} details={() => null} off={false} working={false} send={() => undefined} />);
    expect(out).not.toContain("Recommended:");
    expect(out).not.toContain(proposal.recommendedWhy);
    expect(out).toContain(">github-cli.md</code>");
  });

  it("names the file of the scope whose wording it shows", () => {
    expect(html()).toContain(">global-clot-github-cli.md</code>");
  });

  it("lists the memory as the scope whose wording it shows does", () => {
    const out = renderToStaticMarkup(<ProposalForm proposal={proposal} details={(listed) => <p>Listed as {listed}</p>} off={false} working={false} send={() => undefined} />);
    expect(out).toContain("Listed as Shared");
  });

  it("sets the wording in the page's own face, with only the technical span as code", () => {
    const out = html();
    expect(out).toContain("font-sans");
    expect(out).toContain(">gh</code>");
    // The wording's one technical span, and the file's name.
    expect(out.match(/<code/g)).toHaveLength(2);
  });

  it("sets a memory file's bold parts in bold, leaving the stars of a glob in code", () => {
    const body = "**Why:** you asked.\n**Use `gh`** under `src/**/*.ts` and `docs/**`.";
    const out = renderToStaticMarkup(<ProposalForm proposal={{ ...proposal, choices: [{ ...proposal.choices[1]!, body }] }} details={() => null} off={false} working={false} send={() => undefined} />);
    expect(out).toContain('<strong class="font-semibold">Why:</strong>');
    expect(out).toMatch(/<strong class="font-semibold">Use <code[^>]*>gh<\/code><\/strong>/);
    expect(out).toContain(">src/**/*.ts</code>");
    expect(out).toContain(">docs/**</code>");
  });

  it("renders no markup from the text", () => {
    const out = renderToStaticMarkup(<ProposalForm proposal={{ ...proposal, reason: '<img src=x onerror="alert(1)">' }} details={() => null} off={false} working={false} send={() => undefined} />);
    expect(out).not.toContain("<img");
  });
});
