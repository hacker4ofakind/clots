import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ProjectCard, ProjectFile, PublicationView } from "@clots/ui-api-schemas";
import { AskOutcome } from "@/components/clots/ask-card";
import { Note } from "@/components/clots/chat-parts";
import { ProjectChange } from "@/components/clots/project-change";
import { ProposalForm } from "@/components/clots/proposal-form";
import { describeFile, describeFiles } from "@/lib/project-file";

vi.mock("@/components/clots/app-state", () => ({ useAppState: () => ({ connection: "up" }) }));

const file = (over: Partial<ProjectFile>): ProjectFile => ({ op: "edit", path: "docs/a.md", beforeMode: "100644", afterMode: "100644", before: "a\n", after: "b\n", ...over });
const facts = (over: Partial<ProjectFile>) => describeFile(file(over)).facts.join(" ");

describe("one file of a project change", () => {
  it("tells a file that is not there from one that is empty", () => {
    expect(describeFile(file({ op: "add", before: null, beforeMode: null, after: "" }))).toMatchObject({ label: "New file", facts: ["There is no such file now. The new one is empty."] });
    expect(describeFile(file({ op: "remove", before: "", after: null, afterMode: null }))).toMatchObject({ label: "Removed", facts: ["The file is empty, and it goes."] });
    expect(facts({ before: "a\n", after: "" })).toContain("The file stays, and is empty.");
    expect(facts({ before: "", after: "a\n" })).toContain("The file is there now, and is empty.");
  });

  it("says what a line diff cannot show: endings, the last newline and spaces", () => {
    expect(facts({ before: "a\r\nb\r\n", after: "a\nb\n" })).toBe("The line endings change from Windows (CRLF) to Unix (LF), on every line.");
    expect(facts({ before: "a\r\nb\n", after: "a\nb\n" })).toContain("from mixed to Unix (LF)");
    expect(facts({ before: "a\n", after: "a" })).toBe("The newline at the end of the file goes.");
    expect(facts({ before: "a", after: "a\n" })).toBe("A newline is added at the end of the file.");
    expect(facts({ op: "add", before: null, beforeMode: null, after: "a" })).toContain("It does not end with a newline.");
    const spaces = describeFile(file({ before: "keep\nend  \n", after: "keep\nend\n" }));
    expect(spaces.facts).toEqual(["Only the spaces at the end change on line 2. They are drawn as dots, tabs as arrows."]);
    expect([spaces.before, spaces.after]).toEqual(["keep\nend··", "keep\nend"]);
    expect(facts({ before: "a b\n", after: "a  b\n" })).toBe("Only the spacing changes on line 1.");
    expect(facts({})).toBe("");
  });

  it("never shows two different texts as one: moved line endings, and a file's own dots and arrows", () => {
    const swapped = describeFile(file({ before: "a\r\nb\n", after: "a\nb\r\n" }));
    expect(swapped.facts).toEqual(["Windows (CRLF) line endings were on line 1, and are on line 2 now."]);
    expect(facts({ before: "a\n", after: "a\r\nb\nc\r\nd\r\n" })).toContain("were on no line, and are on lines 1, 3-4 now");
    expect(facts({ op: "add", before: null, beforeMode: null, after: "a\r\nb\n" })).toContain("Windows (CRLF) on line 1, Unix (LF) on the other lines that have one.");
    expect(facts({ op: "remove", before: "a\nb\r\nc", after: null, afterMode: null })).toContain("Windows (CRLF) on line 2,");
    const dot = describeFile(file({ before: "end \nto →\n", after: "end·\nto\t\n" }));
    expect([dot.before, dot.after]).toEqual(["end·\nto ⟦U+2192⟧".replace("to ", "to·"), "end⟦U+00B7⟧\nto→"]);
    expect(dot.facts.join(" ")).toContain("is drawn by its number");
    const typed = describeFile(file({ before: "end·\nx\u200b\n", after: "end⟦U+00B7⟧\nx⟦U+200B⟧\n" }));
    expect([typed.before, typed.after]).toEqual(["end⟦U+00B7⟧\nx⟦U+200B⟧", "end⟦U+27E6⟧U+00B7⟧\nx⟦U+27E6⟧U+200B⟧"]);
  });

  it("draws characters nobody can see, and names their lines", () => {
    const hidden = describeFile(file({ before: "a\n", after: "a\nsafe\u202etxt\u{e0041}\n" }));
    expect(hidden.after).toBe("a\nsafe⟦U+202E⟧txt⟦U+E0041⟧");
    expect(hidden.facts.join(" ")).toContain("characters that cannot be seen on line 2");
    expect(describeFile(file({ op: "remove", before: "x\u200b\n", after: null, afterMode: null })).before).toBe("x⟦U+200B⟧");
    // By what Unicode says of them, not by a list; a sign that does draw, such as an Arabic end of verse, stays as it is.
    expect(describeFile(file({ op: "remove", before: "a\u{1d173}b\u{1bca0}c\ufff0d\u06dd\n", after: null, afterMode: null })).before).toBe("a⟦U+1D173⟧b⟦U+1BCA0⟧c⟦U+FFF0⟧d\u06dd");
  });

  it("names both ends of a move, and a link for what it is", () => {
    expect(describeFile(file({ op: "remove", after: null, afterMode: null, movedTo: "docs/b.md" }))).toMatchObject({ label: "Moved away", other: { label: "to", path: "docs/b.md" } });
    expect(describeFile(file({ op: "add", before: null, beforeMode: null, movedFrom: "docs/b.md" }))).toMatchObject({ label: "Moved here", other: { label: "from", path: "docs/b.md" } });
    expect(describeFile(file({ op: "link", before: null, beforeMode: null, after: "../../x", afterMode: "120000" }))).toMatchObject({ label: "New link", code: true });
    expect(facts({ afterMode: "120000" })).toContain("An ordinary file becomes a link.");
  });
});

const card = (over: Partial<ProjectCard> = {}): ProjectCard => ({ repository: "octo/widgets", target: "main", conditions: ["While clear: one pull request into `main`."], timing: "Right after you confirm.", files: [file({})], labels: [], audience: "Nothing in it is only for Clots.", notes: [], ...over });

describe("the card of a project change", () => {
  it("shows a real change of whitespace alone, never an empty preview", () => {
    const html = renderToStaticMarkup(<ProjectChange project={card({ files: [file({ before: "a\r\n", after: "a\n" }), file({ path: "docs/b.md", before: "a\n", after: "a" })] })} />);
    expect(html).toContain("The line endings change");
    expect(html).toContain("The newline at the end of the file goes.");
    expect(html).not.toContain("data-diff-block");
  });

  it("shows no file that holds a secret, and renders nothing of a file as markup", () => {
    expect(renderToStaticMarkup(<ProjectChange project={card({ files: [], withheld: true })} />)).toContain("The files are not shown");
    expect(renderToStaticMarkup(<ProjectChange project={card({ files: [file({ after: "<img src=x>\n" })] })} />)).toContain("&lt;img src=x&gt;");
  });

  it("shows a move as one file, with only what differs", () => {
    const moved = [file({ op: "remove", path: "docs/a.md", before: "x\ny\n", after: null, afterMode: null, movedTo: "docs/b.md" }), file({ op: "add", path: "docs/b.md", before: null, beforeMode: null, after: "x\ny\n", movedFrom: "docs/a.md" })];
    expect(describeFiles(moved)).toEqual([{ path: "docs/b.md", label: "Moved", other: { label: "from", path: "docs/a.md" }, facts: ["Its text is unchanged."], before: "x\ny", after: "x\ny", code: false }]);
    const html = renderToStaticMarkup(<ProjectChange project={card({ files: moved })} />);
    expect(html.match(/data-project-file="/g)).toHaveLength(1);
    expect(html).not.toContain("data-diff-block");
    expect(html).not.toContain("What is published</h3>");
  });

  it("keeps how it is published behind a button once the owner has approved one", () => {
    const first = renderToStaticMarkup(<ProjectChange project={card()} />);
    expect(first).toContain("data-project-conditions");
    expect(first).not.toContain("How it is published");
    const later = renderToStaticMarkup(<ProjectChange project={card({ familiar: true })} />);
    expect(later).not.toContain("data-project-conditions");
    expect(later).toContain('aria-label="How it is published"');
  });

  it("offers Deny and the project, and picks nothing", () => {
    const proposal = { id: 1, revision: 2, title: "T", reason: "R", recommended: "project" as const, recommendedWhy: "W", deny: "The published change stays as it is.", choices: [{ scope: "project" as const, label: "Apply to this project", consequence: "Publishes exactly the files shown.", file: "docs/a.md", listed: "T", body: "" }], project: card() };
    const html = renderToStaticMarkup(<ProposalForm proposal={proposal} off={false} working={false} send={() => undefined} />);
    expect(html.match(/data-option="[a-z]+"/g)).toEqual(['data-option="deny"', 'data-option="project"']);
    expect(html).toContain("The published change stays as it is.");
    expect(html).not.toMatch(/<input[^>]* checked/);
    expect(html).not.toContain("Listed as");
  });
});

describe("where a published change stands", () => {
  const publication: PublicationView = { proposal: 1, revision: 1, title: "T", phase: "pr_open", label: "In pull request #4", text: "It is in pull request #4.", tone: "waiting", pull: { number: 4, url: "https://github.com/octo/widgets/pull/4" } };

  it("is the card's one folded line, with one link that has a name of its own", () => {
    const html = renderToStaticMarkup(<AskOutcome text="Approved “T”." result="approved" publication={publication} />);
    expect(html).toContain('role="status"');
    expect(html.match(/<p /g)).toHaveLength(1);
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).not.toContain("Approved");
    expect(html).toMatch(/In <a href="https:\/\/github\.com\/octo\/widgets\/pull\/4" target="_blank" rel="noopener noreferrer" aria-label="Pull request #4"[^>]*>pull request #4<\/a>/);
    expect(renderToStaticMarkup(<AskOutcome text="Approved." result="approved" />)).not.toContain("data-publication");
  });

  it("is linked from the message about it", () => {
    const message = { id: "m", clot: "home", kind: "note", text: "“T”: It is in pull request #4.", createdAt: 1, data: { publication } } as never;
    expect(renderToStaticMarkup(<Note message={message} />)).toContain('data-pull="4"');
  });
});
