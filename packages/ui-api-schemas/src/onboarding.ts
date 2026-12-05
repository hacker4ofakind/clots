import { z } from "zod";

/**
 * The scripted onboarding chat (onboarding stage 3): the steps, the status the web app reads, what a setup card is drawn from, and
 * what answers a card or gives one of onboarding's keys.
 */

export const ONBOARDING_STEPS = ["sign-in", "time-zone", "time-zone-pick", "what-for", "github-key", "address", "project", "composio", "import", "inbox", "done"] as const;
export type Step = (typeof ONBOARDING_STEPS)[number];

export const USES = ["personal", "projects"] as const;
export type Use = (typeof USES)[number];

// ---------------------------------------------------------------- time zones

/** A time zone as the platform names it ("asia/calcutta" becomes "Asia/Calcutta"), or undefined for anything but a known IANA zone. */
export function canonicalTimeZone(zone: string): string | undefined {
  // `Intl` also takes an offset such as "+02:00", which is no zone.
  if (!/^[A-Za-z]/.test(zone)) return undefined;
  try {
    return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

export const isTimeZone = (zone: string): boolean => canonicalTimeZone(zone) !== undefined;

// ---------------------------------------------------------------- the public address

/** The example configuration's address, which names no machine: it counts as not set. */
export const isPlaceholderAddress = (url: string): boolean => /YOUR-MACHINE|YOUR-TAILNET/i.test(url);

/** Why an address cannot be the server's public one, or undefined when it can. */
export function addressProblem(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "Write the whole address, such as https://clots.your-tailnet.ts.net.";
  }
  if (url.protocol !== "https:") return "The address must start with https://.";
  // Before anything repeats the address: it is written into chat and the log.
  if (url.username !== "" || url.password !== "") return "Leave out the user name and password.";
  if (isPlaceholderAddress(value)) return "That is the example's address. Write this server's own.";
  // A name, not an IP address or this machine's own: nothing outside reaches those.
  if (/^[\d.]+$/.test(url.hostname) || url.hostname.startsWith("[") || !url.hostname.includes(".") || url.hostname.endsWith(".localhost")) return "Use the address's name, such as clots.your-tailnet.ts.net, not an IP address.";
  // A bare "?" or "#" reads as no query or fragment, and would swallow the paths added to the address.
  if (url.pathname !== "/" || /[?#]/.test(value)) return "Leave out anything after the address itself.";
  return undefined;
}

/** What keeps Tailscale from giving an address. */
export const FUNNEL_PROBLEMS = ["no-tailscale", "signed-out", "funnel-off"] as const;
export type FunnelProblem = (typeof FUNNEL_PROBLEMS)[number];

/** `GET /public-address`: the address in force (one not set is looked for first), or what keeps there from being one. */
export const addressStateSchema = z.object({ url: z.string().optional(), problem: z.enum(FUNNEL_PROBLEMS).optional(), port: z.number() });
export type AddressState = z.infer<typeof addressStateSchema>;

/** `anyway`: save it although it did not reach this server when it was tried. */
export const setAddressSchema = z.object({ url: z.string().max(300), anyway: z.boolean().optional() });

/** A typed address is tried first. One that did not reach this server is refused with this and `unreached`, and can be saved anyway. */
export const ADDRESS_UNREACHED = "That address didn't reach this server.";

/** How the words on getting an address end, wherever there is a field to give one. */
export const ADDRESS_THEN = "Then press Check again. If you already have an address that reaches this server, paste it instead.";

/** What a person does on the server to get an address, by what is missing. */
export function funnelSteps(problem: FunnelProblem | undefined, port: number): string {
  const funnel = `\`sudo tailscale funnel --bg ${port}\``;
  if (problem === "no-tailscale") return `Install Tailscale on the server and sign it in, then run ${funnel} there.`;
  if (problem === "signed-out") return `Sign Tailscale in on the server with \`sudo tailscale up\`, then run ${funnel} there.`;
  return `On the server, run ${funnel}. If it prints a link, open it to allow Funnel, then run it again.`;
}

/** A service is refused with this, and `needsAddress`, while there is no address. */
export const NEEDS_ADDRESS = "This needs the server's public address first. Set it under Settings, General.";

// ---------------------------------------------------------------- status

/** What holds the restart that wires a new Composio key: a Clot being built, turns running, or nothing any more (it gave up). */
export const RESTART_STATES = ["waiting-build", "pending", "gave-up"] as const;

export const onboardingStatusSchema = z.object({
  running: z.boolean(),
  /** The Clot that is locked while it runs. */
  clot: z.string().optional(),
  step: z.enum(ONBOARDING_STEPS).optional(),
  /** The ID of the message that holds the live card. */
  card: z.string().optional(),
  /** Composio is wired in the daemon as it runs now (not just that `.env` has the key). */
  composio: z.boolean(),
  restart: z.enum(RESTART_STATES).optional(),
  /** The project Clot, once one was asked for: what a waiting restart names. */
  project: z.string().optional(),
});
export type OnboardingStatus = z.infer<typeof onboardingStatusSchema>;

// ---------------------------------------------------------------- cards

export const CARD_STATES = ["live", "answered", "withdrawn"] as const;
export type CardState = (typeof CARD_STATES)[number];

const cardState = {
  state: z.enum(CARD_STATES),
  /** What a frozen, answered card says ("Skipped", "Signed in as …"). */
  outcome: z.string().optional(),
  /** Withdrawn because setup was skipped, not because it was posted again: it says "Skipped". */
  skipped: z.literal(true).optional(),
};

/** The `data` of a `setup` message: which card it draws, and where that card stands. Its words are the message's text. */
export const setupCardSchema = z.discriminatedUnion("card", [
  /** `secondary`: the project Clot's own sign-in, which is not a step. */
  z.object({ card: z.literal("sign-in"), clot: z.string(), secondary: z.literal(true).optional(), ...cardState }),
  /** `unreachable`: GitHub could not be asked about the token there is, so the card only checks again. */
  z.object({ card: z.literal("github-key"), unreachable: z.literal(true).optional(), ...cardState }),
  /** `account`: the GitHub login the Clots act as. */
  z.object({ card: z.literal("project"), account: z.string(), ...cardState }),
  /** Asked only when something needs the public address and Tailscale gives none. */
  z.object({ card: z.literal("address"), ...cardState }),
  z.object({ card: z.literal("project-build"), clot: z.string(), ...cardState }),
  /** The Composio key, or the restart that puts a saved one in force: ahead of the import, and only while Composio is not wired. */
  z.object({ card: z.literal("composio"), ...cardState }),
  z.object({ card: z.literal("import"), ...cardState }),
  z.object({ card: z.literal("inbox"), ...cardState }),
]);
export type SetupCard = z.infer<typeof setupCardSchema>;
export type SetupCardName = SetupCard["card"];

/** The `data` of a scripted Claritee message: a `clot` message the script posted. */
export const setupWidgetSchema = z.object({ setup: z.literal(true), state: z.enum(CARD_STATES), skipped: z.literal(true).optional() });
export type SetupWidgetData = z.infer<typeof setupWidgetSchema>;

// ---------------------------------------------------------------- answers and keys

/** A Clot's icon as the daemon takes it: a Phosphor icon in a colour, or an uploaded image. */
export const newClotIconSchema = z.union([z.object({ phosphor: z.string().regex(/^[A-Z][A-Za-z0-9]{0,40}$/), color: z.string().min(1).max(30) }), z.object({ upload: z.string().regex(/^[a-f0-9]{16}$/) })]);

export const onboardingAnswerSchema = z.discriminatedUnion("step", [
  /** `zone`: the browser's time zone, which every way past the welcome card sends. */
  z.object({ step: z.literal("sign-in"), signedIn: z.boolean(), zone: z.string().max(100).optional() }),
  /** "Check again" on the GitHub card that could not reach GitHub. */
  z.object({ step: z.literal("github-key"), check: z.literal(true) }),
  /** The address card: an address typed in, "Check again", or "Skip". */
  z.object({ step: z.literal("address"), url: z.string().max(300).optional(), anyway: z.literal(true).optional(), check: z.literal(true).optional(), skip: z.literal(true).optional() }),
  z.object({ step: z.literal("project"), name: z.string().max(80), repo: z.string().trim().min(1).max(200), icon: newClotIconSchema.optional() }),
  /** "Skip" on the key field, or "Skip restart": setup goes on without Composio, and a restart that was coming is called off. */
  z.object({ step: z.literal("composio"), skip: z.literal(true) }),
  z.object({ step: z.literal("import"), importId: z.string().max(64).optional(), services: z.array(z.string().max(200)).max(100), skipped: z.boolean().optional() }),
  z.object({ step: z.literal("inbox"), connected: z.boolean() }),
]);
export type OnboardingAnswer = z.infer<typeof onboardingAnswerSchema>;

/** `POST /onboarding/answer`: the answer, and the message whose card it answers. */
export const onboardingAnswerRequestSchema = z.object({ messageId: z.string().min(1).max(64) }).and(onboardingAnswerSchema);
export type OnboardingAnswerRequest = z.infer<typeof onboardingAnswerRequestSchema>;

/**
 * The account keys: `.env` keys written only after their own check, by the setup chat's key cards and by Settings, Integrations, Keys.
 * The general writing and removing of keys refuses them.
 */
export const ONBOARDING_KEYS = ["CLOT_GITHUB_TOKEN", "COMPOSIO_API_KEY"] as const;
export type OnboardingKeyName = (typeof ONBOARDING_KEYS)[number];

export const ONBOARDING_KEY_MAX = 512;

/** GitHub's page for a new classic token, with the scopes the Clots need already ticked. */
export const GITHUB_NEW_TOKEN_URL = "https://github.com/settings/tokens/new?scopes=repo,workflow&description=Clots";
export const onboardingKeySchema = z.object({ name: z.enum(ONBOARDING_KEYS), value: z.string().max(10_000) });
export type OnboardingKey = z.infer<typeof onboardingKeySchema>;

/** A row of `GET /keys`: a key's name and last characters, never its value. */
export interface KeyRow {
  name: string;
  /** "" for an account key that is not set. */
  last4: string;
  protected: boolean;
  /** One of `ONBOARDING_KEYS`: listed whether or not it is set, added or replaced from Settings, never removed. */
  account?: true;
  /** On the Composio key: it is saved but not in force, and what the restart that puts it in force waits for. */
  restart?: OnboardingStatus["restart"];
  /** The Clot being built, which that restart waits for. */
  waitingFor?: string;
}

/** What `PUT /onboarding/keys/:name` answers. `restart`: Composio is wired at the next start, which comes by itself or by hand. */
export type OnboardingKeyResult = { ok: true; restart?: "auto" | "manual"; login?: string } | { ok: false; error: string };
