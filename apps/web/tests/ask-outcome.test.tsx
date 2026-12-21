import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AskResult } from "@clots/ui-api-schemas";
import { AskOutcome } from "@/components/clots/ask-card";
import { DENY_CONSEQUENCE, DENY_PARTLY_CONSEQUENCE, ProposalForm } from "@/components/clots/proposal-form";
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
    id: 1,
    title: "Use gh for GitHub",
    choices: [
      { scope: "clot" as const, label: "Only this Clot", consequence: "Saved to Home's own memory.", file: "github-cli.md", listed: "Own", body: "Use `gh` for GitHub." },
      { scope: "all" as const, label: "All Clots", consequence: "Saved for every Clot.", file: "global-clot-github-cli.md", listed: "Shared", body: "Use `gh` for GitHub." },
    ],
  };
  const html = () => renderToStaticMarkup(<ProposalForm proposal={proposal} off={false} working={false} send={() => undefined} />);

  it("offers Deny and each scope as rows, picks none for the user, and keeps Confirm apart and off until a pick", () => {
    const out = html();
    expect([...out.matchAll(/<input[^>]*type="radio"[^>]*>/g)]).toHaveLength(3);
    expect(out).not.toMatch(/\schecked=/);
    expect(out).toMatch(/<button[^>]*disabled=""[^>]*>Confirm<\/button>/);
    expect([...out.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1]!.replace(/<[^>]*>/g, ""))).toEqual(["Confirm"]);
    // Confirm is at the far right, below the rows and with no rule between.
    expect(out).toMatch(/<div class="flex justify-end pt-2">\s*<button/);
    expect(out).not.toMatch(/\sborder-t[\s"]/);
  });

  it("stresses the recommended row, whether or not it is picked, and no other", () => {
    const out = html();
    expect(out).toContain("(Recommended)");
    expect(out.match(/\sbg-primary-soft\s/g)).toHaveLength(1);
    expect(out).toMatch(/class="[^"]*\sbg-primary-soft\s[^"]*" data-option="all"/);
  });

  it("says what each row does from the start, Deny's included", () => {
    const out = html();
    expect(out).toContain("Saved for every Clot.");
    expect(out).toContain("Saved to Home&#x27;s own memory.");
    expect(out).toContain(DENY_CONSEQUENCE);
  });

  it("says on a change made halfway that what is written stays, so Deny is not 'nothing is saved'", () => {
    const out = renderToStaticMarkup(<ProposalForm proposal={{ ...proposal, partly: true }} off={false} working={false} send={() => undefined} />);
    expect(out).toContain(DENY_PARTLY_CONSEQUENCE);
    expect(out).not.toContain(DENY_CONSEQUENCE);
  });

  it("says what a choice calls its files once, in its row, and names under a file only a title that differs", () => {
    const files = ["SKILL.md", "references/a.md", "references/b.md"];
    const setup = {
      ...proposal,
      choices: [
        { scope: "clot" as const, label: "Only this Clot", consequence: "Written.", file: "q", listed: "q", body: "", changes: files.map((where) => ({ title: "Home's own skill", where, after: "x" })).concat([{ title: "Home stops reading it", where: "added/q.md", after: "" }]) },
        { scope: "all" as const, label: "All Clots", consequence: "Written.", file: "q", listed: "q", body: "", changes: files.map((where) => ({ title: "Skill for every Clot", where, after: "x" })).concat([{ title: "Removed for every Clot", where: "added/q.md", after: "" }]) },
      ],
    };
    const out = renderToStaticMarkup(<ProposalForm proposal={setup} off={false} working={false} send={() => undefined} />);
    expect(out.match(/Skill for every Clot/g)).toHaveLength(1);
    expect(out.match(/Home&#x27;s own skill/g)).toHaveLength(1);
    expect(out).toContain('data-proposal-title="all"');
    // The odd file keeps its own lines.
    expect(out).toContain("Home stops reading it");
    expect(out).toContain("Removed for every Clot");
  });

  it("ends a file's line with the file, never a full stop that could wrap onto a line of its own", () => {
    const out = html();
    expect(out).toMatch(/data-proposal-file="all">global-clot-github-cli\.md<\/code><\/span>/);
    expect(out).not.toMatch(/<\/code>\./);
  });

  it("recommends nothing when the recommended scope is not offered, not moving its reason onto another", () => {
    const out = renderToStaticMarkup(<ProposalForm proposal={{ ...proposal, choices: [proposal.choices[0]!] }} off={false} working={false} send={() => undefined} />);
    expect(out).not.toContain(">Recommended<");
    expect(out).not.toContain(proposal.recommendedWhy);
    expect(out).toContain(">github-cli.md</code>");
  });

  it("names the file of each scope, with its own option and not in the card's fields", () => {
    const out = html();
    expect(out).toContain('data-proposal-file="all">global-clot-github-cli.md</code>');
    expect(out).toContain('data-proposal-file="clot">github-cli.md</code>');
    expect(out).not.toContain("<dt class=\"text-muted-foreground\">File</dt>");
  });

  it("lists the memory as the scope whose wording it shows does", () => {
    const out = renderToStaticMarkup(<ProposalForm proposal={proposal} off={false} working={false} send={() => undefined} />);
    expect(out).toContain(">Shared</dd>");
  });

  it("sets the wording in the page's own face, with only the technical span as code", () => {
    const out = html();
    expect(out).toContain("font-sans");
    expect(out).toContain(">gh</code>");
    // The wording's one technical span, and the two files' names.
    expect(out.match(/<code/g)).toHaveLength(3);
  });

  it("sets a memory file's bold parts in bold, leaving the stars of a glob in code", () => {
    const body = "**Why:** you asked.\n**Use `gh`** under `src/**/*.ts` and `docs/**`.";
    const out = renderToStaticMarkup(<ProposalForm proposal={{ ...proposal, choices: [{ ...proposal.choices[1]!, body }] }} off={false} working={false} send={() => undefined} />);
    expect(out).toContain('<strong class="font-semibold">Why:</strong>');
    expect(out).toMatch(/<strong class="font-semibold">Use <code[^>]*>gh<\/code><\/strong>/);
    expect(out).toContain(">src/**/*.ts</code>");
    expect(out).toContain(">docs/**</code>");
  });

  it("renders no markup from the text", () => {
    const out = renderToStaticMarkup(<ProposalForm proposal={{ ...proposal, reason: '<img src=x onerror="alert(1)">' }} off={false} working={false} send={() => undefined} />);
    expect(out).not.toContain("<img");
  });
});
