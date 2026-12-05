import { findFences, lint, parse, textOf, type Element } from "@clots/claritee";
import { isTimeZone } from "@clots/ui-api-schemas";
import { describe, expect, it } from "vitest";
import { answer, bubbleOf, cardFor, doneText, start, summaryNote, type Answers, type Post, type ScriptAnswer, type ScriptState } from "../src/onboarding/script.js";
import { zoneItems, zoneNames } from "../src/onboarding/time-zones.js";

/** Every Claritee source a list of posts holds. */
const sources = (posts: Post[]): string[] => posts.flatMap((p) => findFences(p.text).map((f) => f.source));

/** Answers in turn from the start. Returns the last state, and everything posted. */
function run(...answers: ScriptAnswer[]): { state: ScriptState; posts: Post[] } {
  const begun = start("home");
  let state = begun.state;
  const posts = [...begun.posts];
  for (const a of answers) {
    const next = answer(state, a);
    if (!next.ok) throw new Error(`${a.step}: ${next.error}`);
    state = next.state;
    posts.push(...next.posts);
  }
  return { state, posts };
}

const signIn: ScriptAnswer = { step: "sign-in", signedIn: true, zone: "Europe/Zurich", email: "me@tady.ch" };
const right: ScriptAnswer = { step: "time-zone", choice: "right" };
const uses = (use: ("personal" | "projects")[], token: "works" | "missing" | "unreachable" = "works"): ScriptAnswer => ({ step: "what-for", use, token, ...(token === "works" ? { login: "clots-dot-dev" } : {}) });
const project: ScriptAnswer = { step: "project", name: "Test", repo: "o/chess" };
const skipImport: ScriptAnswer = { step: "import", services: [], skipped: true };
const noInbox: ScriptAnswer = { step: "inbox", connected: false };

const cards = (posts: Post[]): string[] => posts.map((p) => (p.kind === "setup" ? p.data.card : p.widgets ? "widget" : "reply"));

describe("the script", () => {
  it("starts with the welcome card", () => {
    const { state, posts } = start("home");
    expect(state).toEqual({ step: "sign-in", answers: {} });
    expect(posts).toEqual([{ kind: "setup", text: "Hi, I'm your first Clot. Let's get you set up. First, sign me in to your Claude account.", data: { card: "sign-in", clot: "home", state: "live" } }]);
  });

  it("walks Personal through to done", () => {
    const { state, posts } = run(signIn, right, uses(["personal"]), skipImport, noInbox);
    expect(state.step).toBe("done");
    expect(cards(posts)).toEqual(["sign-in", "widget", "widget", "reply", "import", "inbox"]);
    expect(posts[3]!.text).toBe("Great! I'm your home Clot. I'm here to make your life easier, and if I start handling too much, you can always create another Clot.");
    expect(posts[1]!.text).toContain("You're in Zurich, going by your browser. I'll use that for schedules and quiet hours.");
    expect(doneText(state.answers)).toBe("That's it. Ask me for anything, like replying to an email or filling in a form in my browser.");
    expect(state.answers).toMatchObject({ signedIn: true, zone: "Europe/Zurich", use: ["personal"], inbox: false });
  });

  it("walks Projects with a working token past the key card, with no inbox", () => {
    const { state, posts } = run(signIn, right, uses(["projects"]), project, skipImport);
    expect(state.step).toBe("done");
    expect(cards(posts)).toEqual(["sign-in", "widget", "widget", "reply", "project", "project-build", "import"]);
    expect(posts[3]!.text).toBe("Splendid. I'm only here to get a project Clot set up, and you can delete me after.");
    expect(posts[4]).toEqual({ kind: "setup", text: "What do we call your project Clot? Whichever repository you pick, add clots-dot-dev as a collaborator first.", data: { card: "project", account: "clots-dot-dev", state: "live" } });
    expect(posts[5]).toMatchObject({ data: { card: "project-build", clot: "Test" } });
    expect(state.answers.project).toEqual({ name: "Test", repo: "o/chess" });
    expect(doneText(state.answers, "done")).toBe("Here you go: Test is ready to become a software factory. You can delete me in Manage Clots.");
  });

  it("asks for a GitHub key first when no token works", () => {
    const { state, posts } = run(signIn, right, uses(["projects"], "missing"));
    expect(state.step).toBe("github-key");
    const card = posts.at(-1)!;
    expect(card).toMatchObject({ kind: "setup", data: { card: "github-key", state: "live" } });
    expect(card.text).toContain("Your Clots need a GitHub account of their own to push branches and open pull requests. Create one, then a classic token with the repo and workflow scopes.");
    expect(card.text).toContain("Sign up for a new GitHub account at github.com/signup, with an email address of its own.");
    expect(card.text).toContain("https://github.com/settings/tokens/new?scopes=repo,workflow&description=Clots");
    expect(card.text).toContain("Tick repo and workflow, generate the token and paste it here.");
    const next = answer(state, { step: "github-key", token: "works", login: "clots-dot-dev" });
    expect(next).toMatchObject({ ok: true, outcome: "Connected as clots-dot-dev", state: { step: "project" } });
    expect(next.ok && cards(next.posts)).toEqual(["project"]);
  });

  it("shows the network copy when GitHub cannot be reached, and moves on when a check finds out more", () => {
    const { state, posts } = run(signIn, right, uses(["projects"], "unreachable"));
    expect(posts.at(-1)).toEqual({ kind: "setup", text: "GitHub could not be reached. Check the internet connection.", data: { card: "github-key", unreachable: true, state: "live" } });
    // Still unreachable: nothing is posted again.
    expect(answer(state, { step: "github-key", token: "unreachable" })).toEqual({ ok: false, reason: "invalid", error: "GitHub could not be reached. Check the internet connection." });
    const missing = answer(state, { step: "github-key", token: "missing" });
    expect(missing).toMatchObject({ ok: true, state: { step: "github-key" } });
    expect(missing.ok && missing.posts[0]).toMatchObject({ data: { card: "github-key" } });
    expect(missing.ok && missing.posts[0]!.kind === "setup" && "unreachable" in missing.posts[0]!.data).toBe(false);
  });

  it("gives Both the project and the inbox, and names the project Clot at the end", () => {
    const { state, posts } = run(signIn, right, uses(["personal", "projects"]), project, skipImport, { step: "inbox", connected: true, address: "me@tady.ch" });
    expect(state.step).toBe("done");
    expect(cards(posts)).toEqual(["sign-in", "widget", "widget", "reply", "project", "project-build", "import", "inbox"]);
    expect(posts[3]!.text).toBe("Both it is. I'll look after your personal life and set up a project Clot for your code.");
    expect(doneText(state.answers, "done")).toBe("You're done. You have me for your personal life, and Test for your project. Ask either of us to do anything.");
  });

  it("says in the done copy when the project Clot is still building or could not be set up", () => {
    const projects: Answers = { use: ["projects"], project: { name: "Test", repo: "o/chess" } };
    expect(doneText(projects, "building")).toBe("Test is still being set up. It will be ready in a few minutes. You can delete me in Manage Clots.");
    expect(doneText(projects, "failed")).toBe("Test couldn't be set up. Try again from its card above. You can delete me in Manage Clots.");
    const both: Answers = { ...projects, use: ["personal", "projects"] };
    expect(doneText(both, "building")).toBe("You're done. You have me for your personal life, and Test for your project. Test is still being set up. It will be ready in a few minutes.");
    expect(doneText(both, "failed")).toBe("You're done. You have me for your personal life, and Test for your project. Test couldn't be set up. Try again from its card above.");
  });

  it("goes to the time zone list after Change, then on to what-for", () => {
    const changed = run(signIn, { step: "time-zone", choice: "change" });
    expect(changed.state.step).toBe("time-zone-pick");
    expect(changed.posts.at(-1)!.text).toContain("Which time zone are you in?");
    const picked = answer(changed.state, { step: "time-zone-pick", zone: "America/New_York" });
    expect(picked).toMatchObject({ ok: true, state: { step: "what-for", answers: { zone: "America/New_York" } } });
    expect(answer(changed.state, { step: "time-zone-pick", zone: "Mars/Base" })).toEqual({ ok: false, reason: "invalid", error: "Pick a time zone from the list." });
  });

  it("refuses an answer for another step, and an empty choice of uses", () => {
    const { state } = run(signIn, right);
    expect(answer(state, right)).toEqual({ ok: false, reason: "stale", error: "That step is done." });
    const before = structuredClone(state);
    expect(answer(state, uses([]))).toEqual({ ok: false, reason: "invalid", error: "Pick one or both." });
    expect(state).toEqual(before);
  });

  it("skips Not now and Skipped into the frozen cards' words", () => {
    const outcome = (state: ScriptState, a: ScriptAnswer) => {
      const next = answer(state, a);
      return next.ok ? next.outcome : next.error;
    };
    const begun = start("home").state;
    expect(outcome(begun, signIn)).toBe("Signed in as me@tady.ch");
    expect(outcome(begun, { step: "sign-in", signedIn: true, zone: "UTC" })).toBe("Signed in");
    expect(outcome(begun, { step: "sign-in", signedIn: false, zone: "UTC" })).toBe("Uses the server's token");
    const atImport = run(signIn, right, uses(["personal"])).state;
    expect(outcome(atImport, skipImport)).toBe("Skipped");
    expect(outcome(atImport, { step: "import", services: [] })).toBe("Imported");
    const atInbox = run(signIn, right, uses(["personal"]), skipImport).state;
    expect(outcome(atInbox, noInbox)).toBe("Not now");
    expect(outcome(atInbox, { step: "inbox", connected: true, address: "me@tady.ch" })).toBe("Connected me@tady.ch");
    const atProject = run(signIn, right, uses(["projects"])).state;
    expect(outcome(atProject, project)).toBe("Created Test");
  });

  it("gives each widget answer a bubble in the user's words", () => {
    expect(bubbleOf({ step: "time-zone", choice: "right" })).toBe("That's right");
    expect(bubbleOf({ step: "time-zone", choice: "change" })).toBe("Change");
    expect(bubbleOf({ step: "time-zone-pick", zone: "America/New_York" })).toBe("New York");
    expect(bubbleOf({ step: "what-for", use: ["personal", "projects"], token: "works" })).toBe("Organize my personal life and Automate tech projects");
    expect(bubbleOf({ step: "what-for", use: ["projects"], token: "works" })).toBe("Automate tech projects");
  });

  it("gives the card of every step again, for a restart", () => {
    const { state } = run(signIn, right, uses(["projects"]));
    expect(cardFor(state, "home")).toMatchObject({ kind: "setup", data: { card: "project", account: "clots-dot-dev" } });
    expect(cardFor({ step: "done", answers: {} }, "home")).toBeUndefined();
    for (const step of ["sign-in", "time-zone", "time-zone-pick", "what-for", "github-key", "project", "import", "inbox"] as const) {
      expect(cardFor({ step, answers: { zone: "UTC", account: "a" } }, "home")).toBeDefined();
    }
  });

  it("writes Claritee that the linter takes without an error", () => {
    const all = [...run(signIn, { step: "time-zone", choice: "change" }, { step: "time-zone-pick", zone: "UTC" }).posts, ...run(signIn, right).posts];
    const found = sources(all);
    expect(found.length).toBeGreaterThanOrEqual(3);
    for (const source of found) expect(lint(source, "inline").filter((d) => d.severity === "error")).toEqual([]);
  });

  it("labels each zone in the Select by its city", () => {
    const source = sources(run(signIn, { step: "time-zone", choice: "change" }).posts).at(-1)!;
    const select = parse(source).ast.body.find((b): b is Element => b.kind === "Element" && b.name === "Select")!;
    const items = select.children.filter((c): c is Element => c.kind === "Element");
    expect(textOf(items[0]!.children).trim()).toBe("Zurich");
    expect(items.map((i) => textOf(i.children).trim())).toContain("New York");
  });

  it("sums up for the Clot what was picked and set up", () => {
    const note = summaryNote({ signedIn: true, zone: "Europe/Zurich", use: ["personal", "projects"], project: { name: "Test", repo: "o/chess" }, imported: { importId: "i", summary: "Imported from your Claude Code setup:\n- Skills: tidy (Test)" }, services: ["supabase"], inbox: false });
    for (const part of ["organizing their personal life", "automating tech projects", "Europe/Zurich", "Test", "o/chess", "Skills: tidy (Test)", "supabase"]) expect(note).toContain(part);
    expect(summaryNote({}, { skipped: true })).toContain("skipped");
  });
});

describe("time zones", () => {
  it("knows a zone, an alias, and refuses what is none", () => {
    for (const zone of ["Europe/Zurich", "UTC", "Asia/Calcutta"]) expect(isTimeZone(zone)).toBe(true);
    for (const zone of ["Mars/Base", "+02:00", ""]) expect(isTimeZone(zone)).toBe(false);
  });

  it("tells two zones of one city apart by their region", () => {
    const names = zoneNames(["America/Kentucky/Louisville", "America/Louisville", "Asia/Kolkata", "UTC"]);
    expect(names.get("America/Kentucky/Louisville")).toBe("Louisville (America, Kentucky)");
    expect(names.get("America/Louisville")).toBe("Louisville (America)");
    expect(names.get("Asia/Kolkata")).toBe("Kolkata");
    expect(names.get("UTC")).toBe("UTC");
  });

  it("lists the browser's zone first, then the rest by name, each named by its city", () => {
    const items = zoneItems("America/New_York");
    expect(items[0]).toEqual({ value: "America/New_York", label: "New York" });
    expect(items.filter((i) => i.value === "America/New_York")).toHaveLength(1);
    const rest = items.slice(1).map((i) => i.label);
    expect(rest).toEqual([...rest].sort((a, b) => a.localeCompare(b, "en")));
    expect(rest).toContain("UTC");
    expect(zoneItems("Asia/Kolkata")[0]!.value).toBe("Asia/Kolkata");
  });
});
