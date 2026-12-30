import type { AskIo, AskKind, Asks } from "../asks.js";
import { appliedOutcome, deniedOutcome, projectOutcome, staleOutcome, type DecideResult, type Improvements } from "../improvements/service.js";
import type { ProposalRef } from "../improvements/types.js";

export interface ImprovementPayload {
  proposal: number;
  revision: number;
}

const refOf = (p: ImprovementPayload): ProposalRef => ({ id: p.proposal, revision: p.revision });

/**
 * A memory proposal on its card: the owner says no, or whom it reaches. It waits however long that takes, and nothing but
 * the owner's choice changes anything. What becomes of it is kept with the proposal, so a restart reads it from there.
 */
export function improvementKind(service: () => Improvements): AskKind<ImprovementPayload> {
  /** Closes the card, or opens it again for another try, by what came of the choice. */
  async function settle(io: AskIo<ImprovementPayload>, result: DecideResult): Promise<void> {
    if (result.status === "failed") return io.reopen();
    // A change a service has yet to take is answered: what becomes of it is told later, and a failure puts the card up again.
    const how = result.status === "applied" || result.status === "waiting" ? "approved" : result.status === "denied" ? "declined" : "withdrawn";
    await io.close(how, null, null, undefined, result.outcome);
  }

  return {
    kind: "improvement",
    persistent: true,
    answers: ["apply", "deny"],
    view: (_clot, p) => service().view(refOf(p)),
    texts: { filed: "Put to the user.", already: "Already with the user.", full: () => "Not asked: too many wait for the user.", notAsked: () => "The user could not be asked just now." },

    check(ask, answer) {
      if (answer.action !== "apply" && answer.action !== "deny") return "That answer is not available for this question.";
      if (answer.revision !== ask.payload.revision) return "This card is out of date.";
      return service().refusal(refOf(ask.payload), answer);
    },

    async onAnswer(ask, answer, io) {
      if (answer.action !== "apply" && answer.action !== "deny") return;
      if (!io.setBusy()) return;
      const result = await service().decide(refOf(ask.payload), answer);
      await settle(io, result);
      if (result.status === "waiting") service().receipt(refOf(ask.payload), ask.id);
    },

    // No deadline: nothing to do.
    async onDeadline() {},

    async interrupted(ask, io) {
      const ref = refOf(ask.payload);
      const p = service().get(ref);
      // A project's yes is in the queue from the moment it is one: only the card is left to close.
      if (p?.project && p.decision === "approved" && p.effect !== "stale") {
        await io.close("approved", null, null, undefined, projectOutcome(p, service().named(p)));
        return service().receipt(ref, ask.id);
      }
      if (p?.decision === "approved" && p.effect === "applying") return settle(io, await service().carryOut(ref));
      // A stop between the choice and its change: still to be answered.
      if (p?.decision === "pending") return io.reopen();
      if (p?.decision === "approved" && p.effect === "applied") return void (await io.close("approved", null, null, undefined, appliedOutcome(p)));
      if (p?.decision === "denied") return void (await io.close("declined", null, null, undefined, deniedOutcome(p, p.project ? service().named(p) : undefined)));
      await io.close("withdrawn", null, null, undefined, p?.effect === "stale" ? staleOutcome(p, ". A newer card shows it.") : "This proposal is no longer open.");
    },

    stale(ask) {
      const p = service().get(refOf(ask.payload));
      if (!p) return "the proposal is gone";
      if (p.decision === "superseded") return "replaced by a newer proposal";
      return p.decision === "pending" ? undefined : "it was decided already";
    },

    withdrawn(ask) {
      // A card taken back by a rewind; one replaced or retired is recorded already, and stays so.
      service().retire(refOf(ask.payload));
    },
  };
}

/** The cards of proposals, kept in the asks component. */
export function improvementCards(asks: () => Asks, kind: AskKind<ImprovementPayload>, openAsks: () => { id: number; kind: string; payload: unknown }[]) {
  const mine = () => openAsks().filter((ask) => ask.kind === "improvement") as { id: number; kind: string; payload: ImprovementPayload }[];
  return {
    async open(clot: string, ref: ProposalRef, summary: string): Promise<void> {
      const said = await asks().open(kind, clot, { proposal: ref.id, revision: ref.revision }, { summary, dedupe: `${ref.id}:${ref.revision}`, max: Number.MAX_SAFE_INTEGER });
      if (said === kind.texts.notAsked()) throw new Error("the card could not be posted");
    },
    async withdraw(ref: ProposalRef, reason: string): Promise<void> {
      for (const ask of mine()) if (ask.payload.proposal === ref.id && ask.payload.revision === ref.revision) await asks().withdraw(ask.id, reason);
    },
    open_refs: (): ProposalRef[] => mine().map((ask) => refOf(ask.payload)),
    async repost(): Promise<void> {
      for (const ask of mine()) await asks().repost(ask.id);
    },
  };
}
