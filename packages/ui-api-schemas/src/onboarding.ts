import { z } from "zod";

/**
 * The scripted onboarding chat (onboarding stage 3): the steps, the status the web app reads, what a setup card is drawn from, and
 * what answers a card or gives one of onboarding's keys.
 */

export const ONBOARDING_STEPS = ["sign-in", "time-zone", "time-zone-pick", "what-for", "github-key", "project", "import", "inbox", "done"] as const;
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
};

/** The `data` of a `setup` message: which card it draws, and where that card stands. Its words are the message's text. */
export const setupCardSchema = z.discriminatedUnion("card", [
  /** `secondary`: the project Clot's own sign-in, which is not a step. */
  z.object({ card: z.literal("sign-in"), clot: z.string(), secondary: z.literal(true).optional(), ...cardState }),
  /** `unreachable`: GitHub could not be asked about the token there is, so the card only checks again. */
  z.object({ card: z.literal("github-key"), unreachable: z.literal(true).optional(), ...cardState }),
  /** `account`: the GitHub login the Clots act as. */
  z.object({ card: z.literal("project"), account: z.string(), ...cardState }),
  z.object({ card: z.literal("project-build"), clot: z.string(), ...cardState }),
  z.object({ card: z.literal("import"), ...cardState }),
  z.object({ card: z.literal("inbox"), ...cardState }),
]);
export type SetupCard = z.infer<typeof setupCardSchema>;
export type SetupCardName = SetupCard["card"];

/** The `data` of a scripted Claritee message: a `clot` message the script posted. */
export const setupWidgetSchema = z.object({ setup: z.literal(true), state: z.enum(CARD_STATES) });
export type SetupWidgetData = z.infer<typeof setupWidgetSchema>;

// ---------------------------------------------------------------- answers and keys

/** A Clot's icon as the daemon takes it: a Phosphor icon in a colour, or an uploaded image. */
export const newClotIconSchema = z.union([z.object({ phosphor: z.string().regex(/^[A-Z][A-Za-z0-9]{0,40}$/), color: z.string().min(1).max(30) }), z.object({ upload: z.string().regex(/^[a-f0-9]{16}$/) })]);

export const onboardingAnswerSchema = z.discriminatedUnion("step", [
  /** `zone`: the browser's time zone, which every way past the welcome card sends. */
  z.object({ step: z.literal("sign-in"), signedIn: z.boolean(), zone: z.string().max(100).optional() }),
  /** "Check again" on the GitHub card that could not reach GitHub. */
  z.object({ step: z.literal("github-key"), check: z.literal(true) }),
  z.object({ step: z.literal("project"), name: z.string().max(80), repo: z.string().trim().min(1).max(200), icon: newClotIconSchema.optional() }),
  z.object({ step: z.literal("import"), importId: z.string().max(64).optional(), services: z.array(z.string().max(200)).max(100), skipped: z.boolean().optional() }),
  z.object({ step: z.literal("inbox"), connected: z.boolean() }),
]);
export type OnboardingAnswer = z.infer<typeof onboardingAnswerSchema>;

/** `POST /onboarding/answer`: the answer, and the message whose card it answers. */
export const onboardingAnswerRequestSchema = z.object({ messageId: z.string().min(1).max(64) }).and(onboardingAnswerSchema);
export type OnboardingAnswerRequest = z.infer<typeof onboardingAnswerRequestSchema>;

/** The `.env` keys onboarding may write; Settings' general key route refuses them. */
export const ONBOARDING_KEYS = ["CLOT_GITHUB_TOKEN", "COMPOSIO_API_KEY"] as const;
export type OnboardingKeyName = (typeof ONBOARDING_KEYS)[number];

export const ONBOARDING_KEY_MAX = 512;
export const onboardingKeySchema = z.object({ name: z.enum(ONBOARDING_KEYS), value: z.string().max(10_000) });
export type OnboardingKey = z.infer<typeof onboardingKeySchema>;

/** What `PUT /onboarding/keys/:name` answers. `restart`: Composio is wired at the next start, which comes by itself or by hand. */
export type OnboardingKeyResult = { ok: true; restart?: "auto" | "manual"; login?: string } | { ok: false; error: string };
