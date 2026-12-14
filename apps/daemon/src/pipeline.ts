import type { Conversation } from "./conversation/conversation.js";
import type { Enricher } from "./enrich.js";
import { combine } from "./events/batch.js";
import { linkTo } from "./events/format.js";
import type { ClotEvent, TriageResult } from "./events/types.js";
import { Hold } from "./hold.js";
import type { Route } from "./routing.js";
import type { Triage } from "./judge.js";
import type { EventRow, Store } from "./store.js";

/** Where an event or task came from, when another Clot handed it over. */
export interface Handoff {
  /** The hand-over's own ID. */
  id: string;
  from: string;
  byRequest: boolean;
}

/** The part of a Clot that the pipeline and hand-overs need. */
export interface ClotPort {
  isBusy(): boolean;
  /** With `handoff`, the event was handed over by another Clot: `notice` is the task, shown in a hand-over note, and the Clot reads who gave it. */
  queueEvent(event: ClotEvent, notice: string, kick?: boolean, handoff?: Handoff): Promise<void>;
}

export interface PipelineDeps {
  store: Store;
  conv: Conversation;
  /** One file's pre-filters ("global", or a Clot's name), and the triage guidance for a Clot. */
  rulebook: { dropsIn(name: string, event: ClotEvent): boolean; guidance(clot: string): string };
  triage: Triage;
  clots: Map<string, ClotPort>;
  /** Picks the Clot for an event. */
  route: (event: ClotEvent) => Route;
  /** Every Clot with a line on what it looks after: the ones an unplaced event may be moved to. */
  candidates: () => { name: string; about: string }[];
  /** Whether the Clots caused the event themselves. Sources that know it on arrival drop the event there instead. */
  selfCaused: (event: ClotEvent) => boolean;
  /** Adds what the source left out of the delivery: a review's inline comments, a payment's customer. */
  enrich: Enricher;
  /** How long automated events are held to be gathered: after the last one, and at most after the first. */
  hold: { quietMs: number; capMs: number };
  now: () => number;
  /** Runs fn after ms; the returned function cancels it. */
  schedule: (ms: number, fn: () => void) => () => void;
}

/** Takes a stored event from arrival to its outcome: dropped, held, or queued for the Clot. */
export class Pipeline {
  private held: Hold;
  /** Events being handled at this moment, so that one is never handled twice at once. */
  private inFlight = new Set<string>();

  constructor(private d: PipelineDeps) {
    this.held = new Hold({ ...d.hold, now: d.now, schedule: d.schedule, onRelease: (clot, events) => void this.release(clot, events) });
  }

  /** How long automated events are held, changed in the configuration. */
  setHold(hold: { quietMs: number; capMs: number }): void {
    this.held.configure(hold);
  }

  /** Never throws: an event that cannot be processed is logged and left as received, to be picked up at the next start. */
  async handle(event: ClotEvent): Promise<void> {
    await this.once(event.id, () => this.run(event));
  }

  private async once(id: string, work: () => Promise<void>): Promise<void> {
    if (this.inFlight.has(id)) return;
    this.inFlight.add(id);
    try {
      await work();
    } catch (error) {
      console.error(`[pipeline] event ${id} failed:`, error);
    } finally {
      this.inFlight.delete(id);
    }
  }

  /**
   * Finishes what a restart interrupted, oldest first. Events that were being
   * held have waited long enough and are released at once; events that were
   * stored but not finished go on from where they are (see `takeUp`). Called once at startup.
   */
  async resume(): Promise<void> {
    // Read before anything is released: a release stores a batch as received, and takes it onward itself.
    const unfinished = this.d.store.eventsWithStatus("received");
    const groups = new Map<string, { clot: string; events: ClotEvent[] }>();
    for (const event of this.d.store.eventsWithStatus("held")) {
      if (event.clot === null) continue;
      const key = `${event.clot}\n${event.place}\n${event.subject}`;
      const group = groups.get(key) ?? { clot: event.clot, events: [] };
      group.events.push(event);
      groups.set(key, group);
    }
    for (const group of groups.values()) await this.release(group.clot, group.events);
    for (const event of unfinished) await this.takeUp(event.id);
  }

  /** Judges the events that waited out a Clot's usage-limit pause, oldest first. */
  async judgeWaiting(clot: string): Promise<void> {
    // All at once: the judge takes a Clot's events one at a time in the order it is asked, so none that arrives now gets in ahead.
    await Promise.all(this.d.store.eventsWithStatus("received").filter((event) => event.clot === clot).map((event) => this.takeUp(event.id)));
  }

  /**
   * Goes on with a stored event that is still "received". One that already has a Clot has passed routing, the pre-filters and
   * the hold: it goes straight on to be judged there.
   */
  private async takeUp(id: string): Promise<void> {
    // It may have been handled in the meantime: events keep arriving while this runs.
    const event: EventRow | undefined = this.d.store.getEvent(id);
    if (event?.status !== "received") return;
    const port = event.clot === null ? undefined : this.d.clots.get(event.clot);
    if (port !== undefined) return this.once(id, () => this.proceed(event.clot!, port, event));
    // A batch is never routed or filtered by its own fields, which match none of its members' rules.
    if (event.kind === "batch" && event.clot !== null) return this.d.store.setEventStatus(id, "dropped", "its Clot is gone");
    return this.handle(event);
  }

  private async run(received: ClotEvent): Promise<void> {
    const { store } = this.d;
    const drop = (why: string) => store.setEventStatus(received.id, "dropped", why);

    if (this.d.selfCaused(received)) return drop("caused by the Clot itself");
    // Before the rules and routing, which match on the title: a Notion delivery has none until its page is read.
    const event = await this.withEnrichment(received);
    // Before routing, so an event the global file drops is put to no Clot.
    if (this.d.rulebook.dropsIn("global", event)) return drop("matched a pre-filter");

    const route = this.d.route(event);
    const clotName = route.clot;
    const port = clotName === undefined ? undefined : this.d.clots.get(clotName);
    if (clotName === undefined || port === undefined) {
      console.warn(`[pipeline] event ${event.id} from ${event.source} (${event.place}) goes to no Clot: ${route.how}`);
      return drop(route.how);
    }
    // With no other Clot to go to there is nothing to ask.
    const unplaced = route.unplaced === true && this.others(clotName).length > 0;
    store.setEventClot(event.id, clotName, unplaced);

    // An unplaced event gets the pre-filters of the Clot it ends up with, once that is known.
    if (!unplaced && this.d.rulebook.dropsIn(clotName, event)) return drop("matched a pre-filter");

    // One push often sets off several automated reports. They wait a little, to be judged and looked into as one.
    // A batch is the result of that wait, so it is not held again.
    if (event.automated && event.kind !== "batch") {
      store.setEventStatus(event.id, "held");
      this.held.add(clotName, event);
      return;
    }

    await this.proceed(clotName, port, event);
  }

  /**
   * Adds what the source left out of the delivery, once, and keeps it: a review's inline
   * comments, a payment's customer, a Notion page's title, content and author. A batch is made
   * of events that were each enriched before they were combined.
   */
  private async withEnrichment(event: ClotEvent): Promise<ClotEvent> {
    if (event.kind === "batch" || this.d.store.isEnriched(event.id)) return event;
    const read = await this.d.enrich(event).catch(() => event);
    this.d.store.setEventBody(event.id, read.body);
    if (read.title !== event.title) this.d.store.setEventTitle(event.id, read.title);
    if (read.actor !== event.actor) this.d.store.setEventActor(event.id, read.actor);
    return read;
  }

  /** Takes the events held for one subject onward as a single event. Never throws. */
  private async release(clotName: string, events: ClotEvent[]): Promise<void> {
    const { store } = this.d;
    try {
      const port = this.d.clots.get(clotName);
      if (port === undefined) return;
      // Each report is enriched before the events are combined, or a batch would leave out what was read for it.
      const read: ClotEvent[] = [];
      for (const held of events) read.push(await this.withEnrichment(held));
      const unplaced = read.every((member) => store.getEvent(member.id)?.unplaced === true);
      // In a batch a rule placed, a report no rule matched gets this Clot's pre-filters here: run() left them to the choice.
      const kept = read.filter((member) => {
        if (unplaced || store.getEvent(member.id)?.unplaced !== true || !this.d.rulebook.dropsIn(clotName, member)) return true;
        store.setEventStatus(member.id, "dropped", "matched a pre-filter");
        return false;
      });
      const { event, absorbed } = combine(kept);
      // No longer held: if what follows fails, the event that goes on runs again at the next start.
      store.recordRelease({ event, clot: clotName, isNew: event.kind === "batch", absorbed: absorbed.map((other) => other.id), unplaced });
      await this.once(event.id, () => this.proceed(clotName, port, event));
    } catch (error) {
      console.error(`[pipeline] releasing ${events.map((e) => e.id).join(", ")} failed:`, error);
    }
  }

  /** The Clots an event with `clot` could be moved to. */
  private others(clot: string): { name: string; about: string }[] {
    return this.d.candidates().filter((other) => other.name !== clot && this.d.clots.has(other.name));
  }

  /** Whether a Clot's pre-filters drop an event: for one that stands for others, only when they drop every one of those. */
  private filtered(clot: string, event: ClotEvent): boolean {
    const merged = this.d.store.eventsMergedInto(event.id);
    const members = event.kind === "batch" ? merged : [event, ...merged];
    return members.length > 0 && members.every((member) => this.d.rulebook.dropsIn(clot, member));
  }

  /** Judges an event in its Clot and carries out the verdict. An unplaced one may first be moved to the Clot it names. */
  private async proceed(clotName: string, port: ClotPort, event: ClotEvent): Promise<void> {
    const { store } = this.d;
    const unplaced = store.getEvent(event.id)?.unplaced === true;
    const others = unplaced ? this.others(clotName) : [];
    const verdict = await this.judge(clotName, event, others);
    if (verdict === undefined) return;

    const target = verdict.belongsTo === undefined ? undefined : this.d.clots.get(verdict.belongsTo);
    if (target !== undefined) {
      const moved = verdict.belongsTo!;
      store.setEventClot(event.id, moved);
      if (this.filtered(moved, event)) return store.setEventStatus(event.id, "dropped", "matched a pre-filter");
      // Judged again by the Clot it went to, which cannot pass it on.
      const there = await this.judge(moved, event, []);
      if (there !== undefined) await this.act(target, event, there);
      return;
    }

    if (unplaced && this.filtered(clotName, event)) return store.setEventStatus(event.id, "dropped", "matched a pre-filter");
    await this.act(port, event, verdict);
  }

  private async act(port: ClotPort, event: ClotEvent, verdict: TriageResult): Promise<void> {
    if (!verdict.needsAction) return this.d.store.setEventStatus(event.id, "dropped", "triage: no action needed");
    await port.queueEvent(event, verdict.message);
  }

  /**
   * Asks the Clot about an event, keeps the verdict and reports a suspicious one. Undefined when there is nothing more to do:
   * the event is suspicious, or the Clot is paused and it waits as it is.
   */
  private async judge(clotName: string, event: ClotEvent, candidates: { name: string; about: string }[]): Promise<TriageResult | undefined> {
    const { store, conv } = this.d;
    const verdict = await this.d.triage.judge({ clot: clotName, event, guidance: this.d.rulebook.guidance(clotName), ...(candidates.length === 0 ? {} : { candidates }) });
    if (verdict === "paused") return undefined;
    store.recordTriage(event.id, verdict.message, verdict.urgent, verdict.judged);

    // Checked before "no action": triage usually says both of an injection attempt, and the user must still hear of it.
    if (verdict.suspicious) {
      await conv.post(clotName, `Suspicious event, not acted on: ${verdict.message}${linkTo(event.url)}`, { kind: "note", holdDuringSetup: true }).catch(() => undefined);
      store.setEventStatus(event.id, "dropped", "triage: suspicious");
      return undefined;
    }
    return verdict;
  }
}
