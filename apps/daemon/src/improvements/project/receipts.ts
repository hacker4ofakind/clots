import type { PublicationView } from "@clots/ui-api-schemas";
import type { Conversation } from "../../conversation/conversation.js";
import type { Store } from "../../store.js";
import type { ProposalRef } from "../types.js";
import type { Projects } from "./proposals.js";
import type { Publication } from "./store.js";

/**
 * What the chat shows of an approved change after its card has folded: the card's own line, which follows the change, and a
 * message for each step. Both carry the same view, so that the page draws a link only to a pull request the daemon verified.
 */
export class Receipts {
  constructor(private d: { store: Store; projects: Projects; conv: Pick<Conversation, "post" | "setData"> }) {
    d.store.projects.onChange((p) => this.update(p));
  }

  view(ref: ProposalRef): PublicationView | undefined {
    const p = this.d.store.improvements.get(ref);
    const status = p?.project ? this.d.projects.status(p, this.d.store.projects.get(ref)) : undefined;
    if (!p?.project || !status) return undefined;
    return { proposal: ref.id, revision: ref.revision, title: this.d.projects.withheld(p.project) ? "A project change" : p.text.title, ...status };
  }

  private key(ref: ProposalRef): string {
    return `project-card:${ref.id}:${ref.revision}`;
  }

  /** Ties a change to the card it was confirmed on. */
  follow(ref: ProposalRef, askId: number): void {
    this.d.store.setState(this.key(ref), String(askId));
    const at = this.d.store.projects.get(ref);
    if (at) this.update(at);
  }

  private update(p: Publication): void {
    this.redraw(p);
    // Once a reversal is there, the lines of what it takes back, and of what that took back, say something else.
    if (p.phase !== "available") return;
    for (let of = this.original(p); of; of = this.original(of)) {
      const at = this.d.store.projects.get(of);
      if (at) this.redraw(at);
    }
  }

  private original(ref: ProposalRef): ProposalRef | undefined {
    return this.d.store.improvements.get(ref)?.project?.inverse?.of;
  }

  private redraw(p: Publication): void {
    const ask = this.d.store.getState(this.key(p));
    const message = ask === undefined ? undefined : this.d.store.conversation.askMessage(Number(ask));
    const publication = this.view(p);
    if (!message || !publication || JSON.stringify(message.data?.publication) === JSON.stringify(publication)) return;
    this.d.conv.setData(message.clot, message.id, { ...message.data, publication })();
  }

  /** One message of a change's way, kept once under its id. */
  async post(clot: string, id: string, text: string, ref: ProposalRef): Promise<void> {
    const publication = this.view(ref);
    await this.d.conv.post(clot, text, { kind: "note", id, ...(publication ? { data: { publication } } : {}) });
  }
}
