import type { AskKind, Asks } from "../asks.js";
import type { PublicationAsk } from "../improvements/project/publisher.js";
import type { ProjectStore } from "../improvements/project/store.js";

const named = (p: PublicationAsk) => p.subject ?? `“${p.title}”`;

/**
 * A permission rule that asks before an approved project change is published. The yes is the coordinator's: it is kept with
 * exactly what it was given for and used once, and no session has a turn for it.
 */
export function publicationKind(d: { projects: () => ProjectStore; now: () => number; answered: (p: PublicationAsk) => void }): AskKind<PublicationAsk> {
  const how: Record<PublicationAsk["operation"], (p: PublicationAsk) => string> = {
    related: (p) => `Commit to \`${p.branch}\`, the branch of the pull request`,
    housekeeping: (p) => `Commit to \`${p.branch}\`, for a pull request into \`${p.target}\``,
    direct: (p) => `Commit directly to \`${p.target}\``,
  };
  const settle = (p: PublicationAsk, state: "granted" | "declined" | "expired") => {
    if (d.projects().answer(p.key, state, d.now())) d.answered(p);
  };
  return {
    kind: "publication",
    answers: ["allow", "block"],
    // Nobody's session waits for it: what comes of it is told with the change's own status.
    forWorker: true,
    view: (_clot, p) => ({
      heading: `Publish ${named(p)}?`,
      shortHeading: `Publish ${named(p)}?`,
      rows: [
        { label: "What", value: how[p.operation](p) },
        { label: "Repository", value: p.repository },
        { label: "Files", value: p.paths.map((path) => `\`${path}\``).join(", ") },
        { label: "Asked by", value: `Your permission rule${p.rules.length === 1 ? "" : "s"} ${p.rules.map((r) => `\`${r}\``).join(", ")}` },
        { label: "Approved", value: `You approved the change itself at ${new Date(p.approvedAt).toISOString().slice(0, 16).replace("T", " ")} UTC (proposal ${p.proposal}, version ${p.revision})` },
      ],
      labels: { allow: "Publish", block: "Decline" },
    }),
    texts: { filed: "Put to the user.", already: "Already with the user.", full: () => "Not asked: too many wait for the user.", notAsked: () => "The user could not be asked just now." },

    async onAnswer(ask, answer, io) {
      if (answer.action !== "allow" && answer.action !== "block") return;
      const p = ask.payload;
      settle(p, answer.action === "allow" ? "granted" : "declined");
      await io.close(answer.action === "allow" ? "approved" : "declined", null, null, undefined, answer.action === "allow" ? `You allowed publishing ${named(p)}.` : `You declined publishing ${named(p)}.`);
    },

    async onDeadline(ask, io) {
      settle(ask.payload, "expired");
      await io.close("timed_out", null, null, undefined, `No answer in time: ${named(ask.payload)} was not published.`);
    },

    // The answer is kept with the change before the card closes, so it is known whatever a stop cut off.
    async interrupted(ask, io) {
      await io.close("approved", null, null, undefined, `Your answer about publishing ${named(ask.payload)} was kept.`);
    },

    stale(ask) {
      return d.projects().grant(ask.payload.key) === "asked" ? undefined : "it is not needed any more";
    },
  };
}

/** Puts a publication's question to the owner, once for each thing it would allow. */
export async function askPublication(asks: Asks, kind: AskKind<PublicationAsk>, clot: string, payload: PublicationAsk): Promise<boolean> {
  const said = await asks.open(kind, clot, payload, { summary: `Publish ${named(payload)}`, dedupe: payload.key, max: Number.MAX_SAFE_INTEGER });
  return said === kind.texts.filed || said === kind.texts.already;
}
