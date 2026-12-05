import { ADDRESS_THEN, funnelSteps, GITHUB_NEW_TOKEN_URL, isTimeZone, USES, type AddressState, type ClotIcon, type FunnelProblem, type SetupCard, type Step, type Use } from "@clots/ui-api-schemas";
import { zoneItems, zoneName } from "./time-zones.js";

/**
 * The scripted onboarding chat as a state machine: what each step posts, and where each answer leads. Every message is written here in
 * advance and no model has a part in any of it. Nothing here reads or writes anything: `chat.ts` does that.
 */

/** What the user has answered so far. Kept in the snapshot, so a restart asks nothing twice. */
export interface Answers {
  signedIn?: boolean;
  /** The browser's zone until the user picks another. */
  zone?: string;
  use?: Use[];
  /** The GitHub login the Clots act as, which the project card names. */
  account?: string;
  /** Why the GitHub card is shown: no token that works, or GitHub could not be asked about the one there is. */
  github?: "missing" | "unreachable";
  /** The server's public address, once there is one. */
  address?: string;
  /** Why the address card is shown, and the port Funnel is to serve. */
  funnel?: { problem?: FunnelProblem; port: number };
  project?: { name: string; repo: string; icon?: ClotIcon };
  /** The message that holds the project Clot's own sign-in card, once posted: the import waits for its answer. */
  signInCard?: string;
  /** From the import's own record, once it has posted its summary. */
  imported?: { importId: string; summary: string };
  services?: string[];
  inbox?: boolean;
}

export interface ScriptState {
  step: Step;
  answers: Answers;
}

export type Post = { kind: "clot"; text: string; widgets?: true } | { kind: "setup"; text: string; data: SetupCard };

/** What a GitHub check found, as the service reports it. */
export type TokenFound = "works" | "missing" | "unreachable";

export type ScriptAnswer =
  /** `zone` is already a known one: the browser's, or the configured one when the browser's was not. */
  | { step: "sign-in"; signedIn: boolean; zone: string; email?: string }
  | { step: "time-zone"; choice: "right" | "change" }
  | { step: "time-zone-pick"; zone: string }
  /** `address`: what was found of the public address, which a project Clot needs to hear from GitHub. `composio`: it is not wired yet. */
  | { step: "what-for"; use: Use[]; token: TokenFound; login?: string; address?: AddressState; composio?: boolean }
  | { step: "github-key"; token: TokenFound; login?: string; address?: AddressState }
  /** `address` is what there is now: typed in and saved, or looked for again. */
  | { step: "address"; skip?: true; address?: AddressState }
  | { step: "project"; name: string; repo: string; icon?: ClotIcon; composio?: boolean }
  /** `skipped`: setup goes on without Composio. Otherwise it is wired. */
  | { step: "composio"; skipped?: boolean }
  | { step: "import"; importId?: string; services: string[]; skipped?: boolean }
  | { step: "inbox"; connected: boolean; address?: string };

export type ScriptResult =
  /** `outcome`: what the answered card says once it is frozen. Widgets show what was submitted instead. */
  { ok: true; state: ScriptState; posts: Post[]; outcome?: string } | { ok: false; reason: "stale" | "invalid"; error: string };

// ---------------------------------------------------------------- copy

export const STALE = "That step is done.";
export const PICK_ONE = "Pick one or both.";
export const PICK_ZONE = "Pick a time zone from the list.";
export const PICK_CHOICE = "Pick one of the two.";
export const COMPOSER_LOCKED = "Answer above, or skip setup";
export const DELETE_LOCKED = "Finish setup first";
export const SKIP_LINE = "Setup skipped. Everything is in Settings when you want it.";
export const NOT_SIGNED_IN = "Sign-in didn't finish. Try again.";

export const GITHUB_UNREACHABLE = "GitHub could not be reached. Check the internet connection.";
export const NO_ADDRESS_YET = "Tailscale still gives no address.";

const WELCOME = "Hi, I'm your first Clot. Let's get you set up. First, sign me in to your Claude account.";
const zoneText = (zone: string) => `You're in ${zoneName(zone)}, going by your browser. I'll use that for schedules and quiet hours.`;
const ZONE_PICK = "Which time zone are you in?";
const WHAT_FOR = "What will you use Clots for? Pick one or both.";
const USE_LABELS: Record<Use, string> = { personal: "Organize my personal life", projects: "Automate tech projects" };
const GITHUB_KEY = [
  "Your Clots need a GitHub account of their own to push branches and open pull requests. Create one, then a classic token with the repo and workflow scopes.",
  "",
  "1. Sign up for a new GitHub account at github.com/signup, with an email address of its own.",
  `2. Signed in as that account, open Settings › Developer settings › Personal access tokens › Tokens (classic) › [Generate new token (classic)](${GITHUB_NEW_TOKEN_URL}).`,
  "3. Tick repo and workflow, generate the token and paste it here.",
].join("\n");
const addressText = ({ problem, port }: { problem?: FunnelProblem; port: number }) =>
  [
    "To hear from GitHub, I need this server's public address: the web address under which other services reach it. Tailscale Funnel gives it one.",
    "",
    funnelSteps(problem, port),
    "",
    ADDRESS_THEN,
  ].join("\n");
const projectText = (account: string) => `What do we call your project Clot? Whichever repository you pick, add ${account} as a collaborator first.`;
const buildText = (name: string) => `Setting up ${name}.`;
export const projectSignInText = (name: string) => `${name} has to be signed in to Claude as well. Each Clot signs in on its own.`;
const COMPOSIO = "A Composio API key lets me connect the services your plugins use.";
const IMPORT = "Now let's bring over your Claude Code setup: skills, plugins, rules and memories. I'm going to ask to look into your Claude configuration folder (~/.claude). This is so we can import the configuration.";
const INBOX = "Want me to watch an email inbox? I can sort mail and draft replies.";

function replyTo(use: Use[]): string {
  if (use.length === 2) return "Both it is. I'll look after your personal life and set up a project Clot for your code.";
  if (use[0] === "projects") return "Splendid. I'm only here to get a project Clot set up, and you can delete me after.";
  return "Great! I'm your home Clot. I'm here to make your life easier, and if I start handling too much, you can always create another Clot.";
}

// ---------------------------------------------------------------- posts

const widget = (text: string, lines: string[]): Post => ({ kind: "clot", text: `${text}\n\n\`\`\`claritee\n${lines.join("\n")}\n\`\`\``, widgets: true });
const setup = (text: string, data: SetupCard): Post => ({ kind: "setup", text, data });

/** The build card of the project Clot: not a step, and posted again after a restart that finds a build to speak of. */
export const buildCard = (name: string): Post => setup(buildText(name), { card: "project-build", clot: name, state: "live" });

/** The project Clot's own sign-in card: not a step either, and usable after onboarding has ended. */
export const projectSignInCard = (name: string): Post => setup(projectSignInText(name), { card: "sign-in", clot: name, secondary: true, state: "live" });

/** The card of the step the state is at, as it is posted and posted again; none once done. `clot` is the Clot onboarding runs in. */
export function cardFor(state: ScriptState, clot: string): Post | undefined {
  const { step, answers } = state;
  switch (step) {
    case "sign-in":
      return setup(WELCOME, { card: "sign-in", clot, state: "live" });
    case "time-zone":
      return widget(zoneText(answers.zone ?? "UTC"), ["Options switch name=choice value=right gap=2 {", "  Item value=right { That's right }", "  Item value=change { Change }", "}", "Button submit { Next }"]);
    case "time-zone-pick": {
      const items = zoneItems(answers.zone);
      return widget(ZONE_PICK, [`Select name=zone value="${items[0]!.value}" {`, ...items.map((z) => `  Item value="${z.value}" { ${z.label} }`), "}", "Button submit { Save }"]);
    }
    case "what-for":
      // `gap`: without it the two buttons touch, side by side and wrapped.
      return widget(WHAT_FOR, ["Options check name=use gap=2 {", ...USES.map((use) => `  Item value=${use} { ${USE_LABELS[use]} }`), "}", "Button submit { Next }"]);
    case "github-key":
      return answers.github === "unreachable" ? setup(GITHUB_UNREACHABLE, { card: "github-key", unreachable: true, state: "live" }) : setup(GITHUB_KEY, { card: "github-key", state: "live" });
    case "address":
      return setup(addressText(answers.funnel ?? { port: 8787 }), { card: "address", state: "live" });
    case "project":
      return setup(projectText(answers.account ?? "the Clots' account"), { card: "project", account: answers.account ?? "", state: "live" });
    case "composio":
      return setup(COMPOSIO, { card: "composio", state: "live" });
    case "import":
      return setup(IMPORT, { card: "import", state: "live" });
    case "inbox":
      return setup(INBOX, { card: "inbox", state: "live" });
    case "done":
      return undefined;
  }
}

export function start(clot: string): { state: ScriptState; posts: Post[] } {
  const state: ScriptState = { step: "sign-in", answers: {} };
  return { state, posts: [cardFor(state, clot)!] };
}

// ---------------------------------------------------------------- answers

const invalid = (error: string): ScriptResult => ({ ok: false, reason: "invalid", error });

/** Moves to a step and posts its card, with what comes before it. */
function to(step: Step, answers: Answers, o: { before?: Post[]; outcome?: string } = {}): ScriptResult {
  const state = { step, answers };
  // The only card that names the first Clot is the first, which `start` posts: no answer leads back to it.
  const card = cardFor(state, "");
  return { ok: true, state, posts: [...(o.before ?? []), ...(card === undefined ? [] : [card])], ...(o.outcome === undefined ? {} : { outcome: o.outcome }) };
}

const uses = (answers: Answers, use: Use) => answers.use?.includes(use) === true;

/** On to the import, by way of the Composio key while Composio is not wired. */
const toImport = (answers: Answers, composio: boolean | undefined, o: { before?: Post[]; outcome?: string } = {}): ScriptResult => to(composio ? "composio" : "import", answers, o);

/** On to the project card, by way of the address card when there is no public address. */
function toProject(answers: Answers, address: AddressState | undefined, o: { before?: Post[]; outcome?: string } = {}): ScriptResult {
  if (address !== undefined && address.url === undefined) return to("address", { ...answers, funnel: { problem: address.problem, port: address.port } }, o);
  return to("project", { ...answers, ...(address?.url === undefined ? {} : { address: address.url }) }, o);
}

export function answer(state: ScriptState, a: ScriptAnswer): ScriptResult {
  if (a.step !== state.step) return { ok: false, reason: "stale", error: STALE };
  const answers = state.answers;
  switch (a.step) {
    case "sign-in":
      return to("time-zone", { ...answers, signedIn: a.signedIn, zone: a.zone }, { outcome: signInOutcome(a.signedIn, a.email) });
    case "time-zone":
      if (a.choice !== "right" && a.choice !== "change") return invalid(PICK_CHOICE);
      return to(a.choice === "right" ? "what-for" : "time-zone-pick", answers);
    case "time-zone-pick":
      return isTimeZone(a.zone) ? to("what-for", { ...answers, zone: a.zone }) : invalid(PICK_ZONE);
    case "what-for": {
      const use = USES.filter((u) => a.use.includes(u));
      if (use.length === 0 || a.use.some((u) => !USES.includes(u))) return invalid(PICK_ONE);
      const reply: Post = { kind: "clot", text: replyTo(use) };
      if (!use.includes("projects")) return toImport({ ...answers, use }, a.composio, { before: [reply] });
      if (a.token === "works") return toProject({ ...answers, use, account: a.login }, a.address, { before: [reply] });
      return to("github-key", { ...answers, use, github: a.token }, { before: [reply] });
    }
    case "github-key": {
      if (a.token === "works") return toProject({ ...answers, account: a.login, github: undefined }, a.address, { outcome: `Connected as ${a.login}` });
      // Nothing new was found out: the card that is there stays.
      if (a.token === answers.github) return invalid(a.token === "unreachable" ? GITHUB_UNREACHABLE : "GitHub didn't accept this token.");
      return to("github-key", { ...answers, github: a.token });
    }
    case "address": {
      if (a.skip) return to("project", answers, { outcome: "Skipped" });
      const found = a.address;
      if (found?.url !== undefined) return to("project", { ...answers, address: found.url }, { outcome: `Using ${found.url}` });
      // Nothing new was found out: the card that is there stays.
      if (found === undefined || found.problem === answers.funnel?.problem) return invalid(NO_ADDRESS_YET);
      return to("address", { ...answers, funnel: { problem: found.problem, port: found.port } });
    }
    case "project": {
      const project = { name: a.name, repo: a.repo, ...(a.icon === undefined ? {} : { icon: a.icon }) };
      return toImport({ ...answers, project }, a.composio, { before: [buildCard(a.name)], outcome: `Created ${a.name}` });
    }
    case "composio":
      return to("import", answers, { outcome: a.skipped ? "Skipped" : "Composio added" });
    case "import": {
      const next = { ...answers, services: a.services };
      return to(uses(answers, "personal") ? "inbox" : "done", next, { outcome: a.skipped ? "Skipped" : "Imported" });
    }
    case "inbox":
      return to("done", { ...answers, inbox: a.connected }, { outcome: a.connected ? (a.address ? `Connected ${a.address}` : "Connected") : "Not now" });
  }
}

/** What a sign-in card says once answered. `email` is empty or absent when the CLI does not say whose the login is. */
export const signInOutcome = (signedIn: boolean, email?: string): string => (!signedIn ? "Uses the server's token" : email ? `Signed in as ${email}` : "Signed in");

/** What the user's bubble says for an answer given in a widget. */
export function bubbleOf(a: Extract<ScriptAnswer, { step: "time-zone" | "time-zone-pick" | "what-for" }>): string {
  if (a.step === "time-zone") return a.choice === "right" ? "That's right" : "Change";
  if (a.step === "time-zone-pick") return zoneName(a.zone);
  return USES.filter((use) => a.use.includes(use)).map((use) => USE_LABELS[use]).join(" and ");
}

// ---------------------------------------------------------------- the end

/** Where the project Clot's build stands when onboarding ends. */
export type ProjectBuild = "done" | "building" | "failed";

export function doneText(answers: Answers, build: ProjectBuild = "done"): string {
  const name = answers.project?.name;
  const unready = name === undefined || build === "done" ? undefined : build === "building" ? `${name} is still being set up. It will be ready in a few minutes.` : `${name} couldn't be set up. Try again from its card above.`;
  if (!uses(answers, "projects") || name === undefined) return "That's it. Ask me for anything, like replying to an email or filling in a form in my browser.";
  if (!uses(answers, "personal")) return `${unready ?? `Here you go: ${name} is ready to become a software factory.`} You can delete me in Manage Clots.`;
  return `You're done. You have me for your personal life, and ${name} for your project. ${unready ?? "Ask either of us to do anything."}`;
}

/** What the Clot is told before its first turn: its session never saw the scripted messages. */
export function summaryNote(answers: Answers, o: { skipped?: boolean } = {}): string {
  const lines = [o.skipped ? "The user skipped the rest of the scripted setup chat. You did not see its messages. What they had answered:" : "The user has just finished the scripted setup chat. You did not see its messages. What they picked and set up:"];
  if (answers.use !== undefined) lines.push(`- Uses Clots for: ${answers.use.map((use) => (use === "personal" ? "organizing their personal life" : "automating tech projects")).join(" and ")}`);
  if (answers.signedIn !== undefined) lines.push(`- Claude sign-in: ${answers.signedIn ? "you are signed in to their account" : "you run on the server's token"}`);
  if (answers.zone !== undefined) lines.push(`- Time zone: ${answers.zone}`);
  if (answers.address !== undefined) lines.push(`- Public address: ${answers.address}`);
  else if (answers.funnel !== undefined) lines.push("- Public address: none yet, so GitHub's webhooks cannot reach this server (Settings, General)");
  if (answers.project !== undefined) lines.push(`- Project Clot: ${answers.project.name} (${answers.project.repo})`);
  if (answers.imported !== undefined) lines.push(`- Imported from Claude Code:\n${answers.imported.summary}`);
  if (answers.services !== undefined && answers.services.length > 0) lines.push(`- Services set up: ${answers.services.join(", ")}`);
  if (answers.inbox !== undefined) lines.push(`- Email inbox: ${answers.inbox ? "one is connected" : "none"}`);
  if (lines.length === 1) lines.push("- Nothing yet.");
  return lines.join("\n");
}
