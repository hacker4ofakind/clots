import { answerRequestSchema, MAX_IMAGE_BYTES, sendMessageSchema, widgetErrorSchema, type AskCard, type ClotInfo, type ClotSummary, type Closing, type MessagePage, type RewindPlan, type RewindResponse, type TeachCard } from "@clots/ui-api-schemas";
import type { Asks } from "../../asks.js";
import { RewindError, type Clot } from "../../clot.js";
import type { Config } from "../../config.js";
import { toView, type ConversationService } from "../../conversation/conversation.js";
import type { ImageRow } from "../../conversation/store.js";
import type { OnboardingChat } from "../../onboarding/chat.js";
import { COMPOSER_LOCKED, STALE } from "../../onboarding/script.js";
import type { Store, WorkerRow } from "../../store.js";
import { COMMAND_LIST } from "../../commands.js";
import { ApiError, ApiResult, parseBody, RawResult, type UiApi } from "../server.js";
import { workerView } from "./workers.js";

export interface ClotRouteDeps {
  /** The machine's name on the tailnet, or undefined without Tailscale. */
  tailnetHost?: () => Promise<string | undefined>;
  store: Store;
  conv: ConversationService;
  asks: Asks;
  config: () => Config;
  /** The Clots that run, by name. */
  clots: () => Map<string, Clot>;
  /** The Clots' names in the order the rail shows them. */
  names: () => string[];
  now: () => number;
  /** How the engine under a Clot is, for one that runs on it. */
  engine?: (clot: string) => ClotSummary["engine"];
  /** What a worker really runs on, where its row does not say it. */
  workerLabel?: (w: WorkerRow) => string | undefined;
  /** A Teach recording's card, for the chat's `teach` messages. */
  teachCard?: (id: string) => TeachCard | undefined;
  /** The scripted setup chat: while it runs, its Clot takes nothing but answers to it. */
  onboarding?: Pick<OnboardingChat, "running" | "answerWidget">;
}

const PAGE = 50;

/** A repository URL as owner/name. */
const repositoryOf = (repoUrl: string | undefined): string | null => repoUrl === undefined ? null : (/github\.com[/:]([^/]+\/[^/.]+)/.exec(repoUrl)?.[1] ?? repoUrl);

/** The image types a message may carry, and what their first bytes look like. */
const IMAGE_SIGNATURES: { type: string; matches: (b: Buffer) => boolean }[] = [
  { type: "image/png", matches: (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { type: "image/jpeg", matches: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: "image/webp", matches: (b) => b.length > 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" },
  { type: "image/gif", matches: (b) => b.length > 6 && ["GIF87a", "GIF89a"].includes(b.subarray(0, 6).toString("latin1")) },
];

/** The `label: value` lines of a widget's submit message, by label. */
export function submittedValues(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n").slice(1)) {
    const at = line.indexOf(": ");
    if (at > 0) out[line.slice(0, at)] = line.slice(at + 2);
  }
  return out;
}

/** An image from a data URL, with its type taken from its own bytes, not from what the URL claims. */
export function decodeImage(dataUrl: string): ImageRow {
  const match = /^data:[^;,]*;base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
  if (!match) throw new ApiError(400, "That picture could not be read. Try another one.");
  const data = Buffer.from(match[1]!, "base64");
  if (data.length > MAX_IMAGE_BYTES) throw new ApiError(413, "That picture is larger than 5 MB.");
  const found = IMAGE_SIGNATURES.find((s) => s.matches(data));
  if (!found) throw new ApiError(400, "Pictures must be PNG, JPEG, WebP or GIF.");
  return { mediaType: found.type, data };
}

/** How far the closing of a Clot's session has got, or null when none is under way. */
export function closingOf(store: Pick<Store, "audit">, clot: string): Closing | null {
  const h = store.audit.current(clot);
  return !h || h.parked || h.phase === "complete" ? null : { phase: h.phase, deadline: h.phase === "waiting" ? h.deadline : null };
}

export function registerClotRoutes(api: UiApi, d: ClotRouteDeps): void {
  const { store, conv, asks } = d;
  const known = (name: string): void => {
    if (!d.names().includes(name)) throw new ApiError(404, "That Clot could not be found.");
  };
  const waitingFor = (name: string) => store.openAsks(name).length;

  // The web app is served under the machine's tailnet name, whatever the public address is. Without Tailscale to ask, the address's host stands in.
  api.route("GET", "/identity", async () => {
    const tailnet = await d.tailnetHost?.();
    const config = d.config();
    let serveHost: string | undefined;
    try {
      serveHost = tailnet ?? (config.publicUrl === "" ? undefined : new URL(config.publicUrl).hostname.toLowerCase());
    } catch {
      serveHost = undefined;
    }
    return { owner: config.ui.owner, serveHost };
  });

  api.route("GET", "/clots", (): ClotSummary[] =>
    d.names().map((name) => {
      const { state, reason } = conv.stateOf(name);
      const definition = d.config().clots.find((c) => c.name === name);
      const icon = definition?.icon;
      const last = store.conversation.latest(name, "clot");
      const preview = last === undefined ? null : last.text.replace(/\s+/g, " ").trim().slice(0, 120) || null;
      const closing = closingOf(store, name);
      const engine = d.engine?.(name);
      return { name, ...(engine === undefined ? {} : { engine }), ...(closing === null ? {} : { closing }), ...(icon === undefined ? {} : { icon }), state, ...(reason === undefined ? {} : { reason }), unread: store.conversation.unread(name), waiting: waitingFor(name), repository: definition === undefined ? null : repositoryOf(definition.repoUrl), preview, resumesAt: state === "paused" ? (store.getClot(name)?.pausedUntil ?? null) : null };
    }),
  );

  api.route("GET", "/clots/:clot", (req): ClotInfo => {
    known(req.params.clot!);
    const name = req.params.clot!;
    const config = d.config();
    const definition = config.clots.find((c) => c.name === name);
    const repository = definition === undefined ? null : repositoryOf(definition.repoUrl);
    return {
      name,
      repository,
      connections: [
        ...config.sources.email.filter((a) => a.clot === name || a.shared).map((a) => ({ kind: "email" as const, account: a.account, label: a.address, shared: a.shared })),
        ...config.sources.composio.filter((a) => a.clot === name || a.shared).map((a) => ({ kind: "composio" as const, account: a.account, label: `${a.toolkit}: ${a.account}`, toolkit: a.toolkit, shared: a.shared })),
      ],
    };
  });

  api.route("GET", "/clots/:clot/messages", (req): MessagePage => {
    known(req.params.clot!);
    const before = req.query.get("before") ?? undefined;
    const rows = store.conversation.list(req.params.clot!, before, PAGE + 1);
    const hasMore = rows.length > PAGE;
    const blocks = store.conversation.blocksFor(rows.slice(0, PAGE).filter((r) => r.kind === "clot").map((r) => r.id));
    const messages = rows.slice(0, PAGE).map(({ seq: _seq, ...row }) => {
      const view = blocks.has(row.id) ? { ...row, blocks: blocks.get(row.id) } : row;
      if (view.ref === null) return view;
      if (view.kind === "ask") return { ...view, ask: askCard(Number(view.ref)) };
      if (view.kind === "workers") return { ...view, workers: store.workersOfTurn(view.ref).map((w) => workerView(w, d.workerLabel?.(w))) };
      if (view.kind === "teach") {
        const card = d.teachCard?.(view.ref);
        return card ? { ...view, teach: card } : view;
      }
      return view;
    });
    return { messages, hasMore };
  });

  /** An ask message's card: the open ask as it stands, or how it ended. */
  function askCard(id: number): AskCard | undefined {
    const ask = store.askById(id);
    if (ask) {
      const snapshot = asks.snapshot(ask);
      return snapshot && { id, state: ask.state, snapshot: { ...snapshot, messageId: store.conversation.askMessage(id)?.id ?? null } };
    }
    const past = store.conversation.askOutcome(id);
    return past && { id, state: "closed", view: past.view as AskCard["view"], summary: past.summary, outcome: past.outcome, ...(past.result === null ? {} : { result: past.result }) };
  }

  api.route(
    "POST",
    "/clots/:clot/messages",
    async (req) => {
      known(req.params.clot!);
      const name = req.params.clot!;
      const body = parseBody(sendMessageSchema, req.body);
      const text = body.text;
      const images = body.images.map(decodeImage);
      if (text.trim() === "" && images.length === 0) throw new ApiError(400, "Write a message or add a picture first.");
      // While setup runs, and for a scripted widget at any time, the script takes the message and no session ever does. This comes
      // before the "not running" answer below: the container may still be starting.
      const scripted = body.widget !== undefined && store.conversation.get(body.widget.messageId)?.data?.setup === true;
      if (d.onboarding && (d.onboarding.running(name) || scripted)) {
        const stored = store.conversation.get(body.id);
        if (stored) return { message: toView(stored), duplicate: true };
        if (!body.widget) throw new ApiError(409, COMPOSER_LOCKED);
        if (!d.onboarding.running(name)) throw new ApiError(409, STALE);
        // The script reads the inputs' values alone, never the text lines made from them.
        const result = await d.onboarding.answerWidget({ clot: name, id: body.id, messageId: body.widget.messageId, block: body.widget.block, values: body.widget.values ?? {}, at: d.now() });
        if (!result.ok) throw new ApiError(result.status, "error" in result ? result.error : STALE);
        return result.duplicate ? { message: result.message, duplicate: true } : new ApiResult(201, { message: result.message });
      }
      // A message about a card names one of this Clot's proposals; the card may have moved on since, which is the Clot's to see.
      const about = body.discuss === undefined ? undefined : store.improvements.latest(body.discuss.proposal);
      if (body.discuss !== undefined) {
        if (!about || about.clot !== name) throw new ApiError(404, "That card could not be found.");
        if (images.length > 0 || body.widget !== undefined || body.clapboard !== undefined) throw new ApiError(400, "A message about a card is text only.");
      }
      // A widget is submitted once: another submit with a new message ID is refused. The same ID again is the same send retried.
      if (body.widget && !store.conversation.get(body.id)) {
        const target = store.conversation.get(body.widget.messageId);
        const block = target && target.clot === name && target.kind === "clot" ? store.conversation.blocksOf(target.id).find((b) => b.index === body.widget!.block) : undefined;
        if (!block) throw new ApiError(404, "That widget could not be found.");
        if (block.status !== "ok") throw new ApiError(409, "That widget is not ready to be submitted.");
        if (store.conversation.hasSubmission(target!.id, block.index)) throw new ApiError(409, "That widget was already submitted.");
      }
      // Nothing is stored or frozen for a Clot that cannot take it: a stored ID counts as handled, so the retry would never reach it.
      const clot = d.clots().get(name);
      if (!clot) {
        const stored = store.conversation.get(body.id);
        if (stored) return { message: toView(stored), duplicate: true };
        throw new ApiError(503, "This Clot is not running. Try again in a moment.");
      }
      const at = d.now();
      // A submit's text is put together from what a Clot wrote (the labels), not typed by the user (see `TurnRequest.typed`).
      const composed = body.widget !== undefined || body.clapboard !== undefined;
      const discuss = body.discuss === undefined ? undefined : { ...body.discuss, title: about!.text.title, status: "sent" as const };
      const { message, created } = conv.addUser(name, { id: body.id, text, images, at, ...(composed ? { data: { composed } } : discuss ? { data: { discuss } } : {}) });
      // A repeated ID is the same send retried: it is stored once and handled once.
      if (!created) return { message, duplicate: true };
      if (body.widget && store.conversation.addSubmission(body.widget.messageId, body.widget.block, body.widget.values ?? submittedValues(text), at)) conv.widgetSubmitted(name, body.widget.messageId, body.widget.block);
      // Commands, empty text, images alone and a widget's or Clapboard's submit are never feedback to an open ask.
      const feedback = text.trim() !== "" && !text.trim().startsWith("/") && images.length === 0 && body.widget === undefined && body.clapboard === undefined && body.discuss === undefined;
      if (feedback && (await asks.onUserMessage(name, text))) return { message };
      void clot.onMessage({ id: body.id, text, at: new Date(at), images: images.length }).catch((error) => console.error(`[${name}] handling a message failed:`, error));
      return new ApiResult(201, { message });
    },
    { maxBytes: 24 * 1024 * 1024 },
  );

  api.route("GET", "/clots/:clot/messages/:id/images/:n", (req) => {
    known(req.params.clot!);
    const message = store.conversation.get(req.params.id!);
    const image = message && message.clot === req.params.clot ? store.conversation.image(message.id, Number(req.params.n)) : undefined;
    if (!image) throw new ApiError(404, "That picture could not be found.");
    return new RawResult(image.mediaType, image.data);
  });

  /** A widget's part failed while the browser drew it: the Clot is told in a note before its next turn, once per widget and message. */
  const reported = new Set<string>();
  api.route("POST", "/clots/:clot/messages/:id/widget-errors", (req) => {
    known(req.params.clot!);
    const message = store.conversation.get(req.params.id!);
    if (!message || message.clot !== req.params.clot || message.kind !== "clot") throw new ApiError(404, "That message could not be found.");
    const { block, message: what } = parseBody(widgetErrorSchema, req.body);
    const key = `${message.id}:${block}:${what}`;
    if (!reported.has(key) && reported.size < 5000) {
      reported.add(key);
      store.addNote(message.clot, `A part of the widget you showed (block ${block + 1} of your reply that starts "${message.text.replace(/\s+/g, " ").slice(0, 50)}") could not be drawn: ${what} Fix it if the user asks about it.`);
    }
    return { ok: true };
  });

  /** Ends the Clot's running turn. With no turn live (or the Clot not running) nothing happens. */
  api.route("POST", "/clots/:clot/stop", async (req) => {
    known(req.params.clot!);
    await d.clots().get(req.params.clot!)?.stopTurn();
    return { ok: true };
  });

  /** The Clot a rewind is for. A rewind's own refusals keep their status; anything else means nothing was removed. */
  const rewinding = async <T>(req: { params: Record<string, string | undefined> }, run: (clot: Clot, messageId: string) => Promise<T>): Promise<T> => {
    known(req.params.clot!);
    if (d.onboarding?.running(req.params.clot!)) throw new ApiError(409, COMPOSER_LOCKED);
    const clot = d.clots().get(req.params.clot!);
    if (!clot) throw new ApiError(503, "This Clot is not running. Try again in a moment.");
    try {
      return await run(clot, req.params.id!);
    } catch (error) {
      if (error instanceof RewindError) throw new ApiError(error.status, error.message);
      console.error(`[${req.params.clot}] rewinding failed:`, error);
      throw new ApiError(500, "Could not rewind. Nothing was removed.");
    }
  };

  /** What a rewind to this message would leave done, for the dialog that asks first. */
  api.route("GET", "/clots/:clot/messages/:id/rewind", (req): Promise<RewindPlan> => rewinding(req, (clot, id) => clot.rewindPlan(id)));

  /** Removes the message and everything after it, and answers with its text and pictures. */
  api.route("POST", "/clots/:clot/messages/:id/rewind", (req): Promise<RewindResponse> => rewinding(req, (clot, id) => clot.rewind(id)));

  api.route("POST", "/clots/:clot/read", (req) => {
    known(req.params.clot!);
    store.conversation.markRead(req.params.clot!);
    return { ok: true };
  });

  api.route("GET", "/commands", () => COMMAND_LIST);

  api.route("GET", "/asks", () => asks.list().map((snapshot) => ({ ...snapshot, messageId: store.conversation.askMessage(snapshot.id)?.id ?? null })));

  api.route("POST", "/asks/:id/answer", async (req) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new ApiError(400, "That ask could not be found.");
    const { answer, key } = parseBody(answerRequestSchema, req.body);
    const result = await asks.answer(id, answer, key);
    switch (result.status) {
      case "answered":
        return { outcome: result.outcome, result: result.result };
      case "closed":
        return new ApiResult(409, { outcome: result.outcome, result: result.result });
      case "busy":
        return new ApiResult(202, { outcome: result.outcome });
      case "invalid":
        throw new ApiError(400, result.reason);
      default:
        throw new ApiError(404, "That ask could not be found.");
    }
  });
}
