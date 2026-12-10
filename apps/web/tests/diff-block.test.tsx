import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DiffBlock } from "@/components/clots/diff-block";
import { AskCard } from "@/components/clots/ask-card";

vi.mock("@/components/clots/app-state", () => ({ useAppState: () => ({ connection: "up" }) }));

describe("the diff in a block", () => {
  const html = renderToStaticMarkup(<DiffBlock before={'{\n  "on": false\n}'} after={'{\n  "on": true\n}'} />);

  it("is one block, with the changed lines in the removed and added kinds", () => {
    expect(html.match(/<pre/g)).toHaveLength(1);
    expect(html.match(/data-diff-line="removed"/g)).toHaveLength(1);
    expect(html.match(/data-diff-line="added"/g)).toHaveLength(1);
    expect(html.match(/data-diff-line="same"/g)).toHaveLength(2);
  });

  it("draws removed lines as del in the brand's red and added lines as ins in green", () => {
    expect(html).toMatch(/<del[^>]*bg-primary\/20/);
    expect(html).toMatch(/<del[^>]*dark:bg-primary-soft/);
    expect(html).toMatch(/<ins[^>]*icon-green/);
  });

  it("carries the markers where they cannot be selected, so copying gives the text alone", () => {
    expect(html).toContain('data-diff-marker="true" aria-hidden="true" class="w-[1ch] shrink-0 select-none">-</span>');
    expect(html).toContain('select-none">+</span>');
  });

  it("shows only the one line of something added or removed whole", () => {
    expect(renderToStaticMarkup(<DiffBlock before="deny: WebSearch" after="" />)).not.toContain('data-diff-line="added"');
    expect(renderToStaticMarkup(<DiffBlock before="" after="deny: WebSearch" />)).not.toContain('data-diff-line="removed"');
  });

  it("escapes the text", () => {
    expect(renderToStaticMarkup(<DiffBlock before="<b>" after="<i>" />)).toContain("&lt;i&gt;");
  });
});

describe("the ask card for a change", () => {
  const view = { heading: "Allow Home to change a setting?", shortHeading: "Allow a setting change?", rows: [{ label: "Setting", value: "sources.composio" }], labels: { allow: "Save", block: "Decline" } };
  const card = (extra: { previous?: string; body: string; bodyProse?: boolean }) =>
    renderToStaticMarkup(<AskCard card={{ state: "open", snapshot: { id: 1, clot: "home", kind: "config", summary: "", view: { ...view, ...extra }, deadline: Date.now() + 60_000, state: "open" } } as never} />);

  it("shows what a setting is now and what it becomes as one block, with no Now label", () => {
    const html = card({ previous: "[]", body: '["a"]' });
    expect(html.match(/<pre/g)).toHaveLength(1);
    expect(html).toContain("data-diff-block");
    expect(html).not.toContain(">Now<");
  });

  it("shows a text with nothing before it as it is", () => {
    const html = card({ body: "Hello" });
    expect(html).not.toContain("data-diff-block");
    expect(html).toContain("Hello");
    expect(html).toMatch(/<pre class="[^"]*font-mono/);
  });

  it("sets words in the page's own face, a backticked name in them as code", () => {
    const html = card({ body: "Remove standing rule `reply`", bodyProse: true });
    expect(html).toMatch(/<pre class="[^"]*font-sans/);
    expect(html).not.toMatch(/<pre class="[^"]*font-mono/);
    expect(html).toMatch(/<code class="[^"]*font-mono[^"]*">reply<\/code>/);
  });

  it("keeps the face of the words in a diff of them", () => {
    const html = card({ previous: "Write plainly.", body: "Write briefly.", bodyProse: true });
    expect(html).toContain("data-diff-block");
    expect(html).toMatch(/<pre class="[^"]*font-sans/);
    expect(html).not.toContain("font-mono");
  });
});
