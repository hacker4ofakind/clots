import { randomUUID } from "node:crypto";
import type { AskKind, Asks } from "../asks.js";
import { labelOf } from "../clot-name.js";
import { minutes, waitedMinutes } from "./common.js";

/** One option: a sentence that stands alone, and an optional few sentences that carry it on. */
export interface ChoiceOption {
  punchline: string;
  description?: string;
}

/** One question. A radio question has one answer, the first option being the Clot's pick; a checkbox one has any number. */
export interface ChoiceQuestion {
  question: string;
  multiSelect: boolean;
  options: ChoiceOption[];
  /** The options the Clot would take, by index: always [0] for a radio question. */
  picks: number[];
}

export interface ChoicePayload {
  questions: ChoiceQuestion[];
  /** The tool call waits for the answer, and gets it as its result, while `key` has a waiter in this process. */
  wait: boolean;
  key: string;
  /** Put in a turn an outsider's text started: every turn it leads to is tainted too. */
  outsider: boolean;
}

/** What the Clot sends: a checkbox option it would take carries `pick`. */
export interface ChoiceRequest {
  questions: { question: string; multiSelect?: boolean; options: (ChoiceOption & { pick?: boolean })[] }[];
  wait?: boolean;
}

/** How many choices a Clot may have open at once. */
export const MAX_CHOICES = 3;
export const MAX_QUESTIONS = 4;
export const MAX_RADIO_OPTIONS = 3;
export const MAX_CHECKBOX_OPTIONS = 4;

/** Why a request cannot be asked, in words the Clot can fix it from; undefined when it can. */
export function choiceProblem(req: ChoiceRequest): string | undefined {
  if (req.questions.length < 1 || req.questions.length > MAX_QUESTIONS) return `Not asked: give 1 to ${MAX_QUESTIONS} questions.`;
  for (const [i, q] of req.questions.entries()) {
    const max = q.multiSelect ? MAX_CHECKBOX_OPTIONS : MAX_RADIO_OPTIONS;
    if (q.options.length < 2 || q.options.length > max) return `Not asked: question ${i + 1} has ${q.options.length} options; a ${q.multiSelect ? "checkbox" : "radio"} question takes 2 to ${max}.`;
    if (!q.multiSelect && q.options.some((o) => o.pick !== undefined)) return `Not asked: question ${i + 1} is a radio question, so its pick is its first option. Leave pick out and put your pick first.`;
  }
  return undefined;
}

/** A payload an earlier version stored (two options, a pick of 1 or 2), read as one radio question with its pick first. */
function current(p: ChoicePayload | { question: string; options: [string, string]; pick: 1 | 2; outsider: boolean }): ChoicePayload {
  if ("questions" in p) return p;
  const options = p.options.map((punchline) => ({ punchline }));
  if (p.pick === 2) options.reverse();
  return { questions: [{ question: p.question, multiSelect: false, options, picks: [0] }], wait: false, key: "", outsider: p.outsider };
}

/** "Nadia's", "Home's", "Atlas'": the Clot's name as the user sees it. */
const possessive = (name: string) => {
  const label = labelOf(name);
  return `${label}${label.endsWith("s") ? "'" : "'s"}`;
};

/** Sentences one after another, each ending in a full stop unless it has its own. */
const sentences = (parts: string[]) => parts.map((part) => (/[.!?…]$/.test(part.trim()) ? part.trim() : `${part.trim()}.`)).join(" ");

/** The options taken, for the user: "Retry the refresh.", several as sentences, or "None.". */
const chosen = (q: ChoiceQuestion, picks: number[]) => (picks.length === 0 ? "None." : sentences(picks.map((n) => q.options[n]!.punchline)));

/** The options taken, for the Clot, numbered as it gave them. */
const chosenForClot = (q: ChoiceQuestion, picks: number[]) => (picks.length === 0 ? "none of the options" : picks.map((n) => `${n + 1}. ${q.options[n]!.punchline}`).join("; "));

/** Each question with what was taken, one line each, for the Clot. */
const answerLines = (p: ChoicePayload, picks: number[][]) => p.questions.map((q, i) => `"${q.question}": ${chosenForClot(q, picks[i]!)}`).join("\n");

/** The questions and their options as the Clot gave them, for an answer in the user's own words. */
const asked = (p: ChoicePayload) =>
  p.questions.map((q) => `"${q.question}" (${q.options.map((o, n) => `${n + 1}. ${o.punchline}`).join(" ")}; your pick: ${q.picks.map((n) => n + 1).join(", ") || "none"})`).join("\n");

/** What the chat line says was taken: one question alone, or each question with its answer. */
const summaryOf = (p: ChoicePayload, picks: number[][]) => (p.questions.length === 1 ? chosen(p.questions[0]!, picks[0]!) : sentences(p.questions.map((q, i) => `${q.question} ${chosen(q, picks[i]!)}`)));

/** The user's picks are one list per question, of valid, distinct indexes; a radio question takes exactly one. */
function validPicks(p: ChoicePayload, picks: number[][]): boolean {
  if (picks.length !== p.questions.length) return false;
  return p.questions.every((q, i) => {
    const a = picks[i]!;
    if (new Set(a).size !== a.length || a.some((n) => !Number.isInteger(n) || n < 0 || n >= q.options.length)) return false;
    return q.multiSelect || a.length === 1;
  });
}

/**
 * Up to four questions put to the user, each with the Clot's picks. The card's answer decides them all; any other text goes to the
 * main session as the user's own words; with no answer by the deadline, the Clot goes with its picks. A choice asked with `wait`
 * holds the tool call open and is answered as its result instead, while the call that asked it is still waiting in this process.
 */
export function choiceKind(): AskKind<ChoicePayload> & { wait(key: string, signal?: AbortSignal): Promise<string> } {
  const waiters = new Map<string, (text: string) => void>();
  const waited = (p: ChoicePayload) => p.wait && waiters.has(p.key);

  return {
    kind: "choice",
    answers: ["pick"],
    view: (clot, payload) => {
      const p = current(payload);
      const first = p.questions[0]!.question;
      return {
        heading: first,
        shortHeading: first,
        rows: [],
        questions: p.questions.map((q) => ({ question: q.question, multiSelect: q.multiSelect, options: q.options, picks: q.picks })),
        pickLabel: `${possessive(clot)} pick`,
        ...(p.outsider ? { warning: "From an outsider's report." } : {}),
      };
    },
    texts: {
      filed: "Put to the user in your chat. Do not wait for the answer: end your turn, or carry on with other work. Their answer comes to you as a message from them; with none by the deadline, a turn of your own tells you to go with your picks.",
      already: "This choice is already with the user.",
      full: (n) => `Not asked: ${n} choices already wait for the user. Decide this one yourself, or put it in your reply.`,
      notAsked: (reason) => `The user could not be asked just now${reason ? ` (${reason})` : ""}. Decide yourself, or put the options in your reply.`,
    },
    forWorker: (payload) => waited(current(payload)),

    check: (ask, answer) => (answer.action === "pick" && !validPicks(current(ask.payload), answer.picks) ? "Those answers do not fit the questions." : undefined),

    async onAnswer(ask, answer, io) {
      if (answer.action !== "pick") return;
      const p = current(ask.payload);
      const line = `You picked: ${summaryOf(p, answer.picks)}`;
      if (waited(p)) {
        await io.close("approved", `The user answered:\n${answerLines(p, answer.picks)}`, line);
        return;
      }
      await io.close("approved", null, line, { inbox: { id: `choice-answer:${ask.id}`, text: `[The user answered your choice:\n${answerLines(p, answer.picks)}]`, kind: "message", outsider: p.outsider } });
    },

    async onFeedback(ask, text, io) {
      const p = current(ask.payload);
      if (waited(p)) {
        await io.close("feedback", `The user answered in their own words instead of picking:\n${text}`, null, undefined, "You answered in chat.");
        return;
      }
      await io.close("feedback", null, null, { inbox: { id: `choice-answer:${ask.id}`, text: `[The user answered your choice in their own words:\n${asked(p)}]\n${text}`, kind: "message", outsider: p.outsider } }, "You answered in chat.");
    },

    async onDeadline(ask, io) {
      const p = current(ask.payload);
      const wait = minutes(waitedMinutes(ask));
      const picks = p.questions.map((q) => q.picks);
      const line = `No answer within ${wait}: going with ${possessive(ask.clot)} ${p.questions.length === 1 && !p.questions[0]!.multiSelect ? "pick" : "picks"}: ${summaryOf(p, picks)}`;
      const goOn = "Tell the user in one line what you took, and that a reply in this chat switches it.";
      if (waited(p)) {
        await io.close("timed_out", `The user did not answer within ${wait} and appears to be busy. Go with your picks:\n${answerLines(p, picks)}\n${goOn}`, line);
        return;
      }
      await io.close("timed_out", null, line, {
        inbox: {
          id: `choice:${ask.id}`,
          text: `[The user did not answer your choice within ${wait} and appears to be busy. Go with your picks:\n${answerLines(p, picks)}\n${goOn} Carry on with the picks; do not start a second worker for the same work.]`,
          kind: "choice",
          outsider: p.outsider,
        },
      });
    },

    closed(ask, how) {
      const p = current(ask.payload);
      const resolve = waiters.get(p.key);
      if (resolve === undefined) return;
      waiters.delete(p.key);
      resolve(how.told ?? how.outcome);
    },

    /**
     * Waits for the choice under `key` to close, and gives what the Clot is told. A stopped tool call (`signal`) stops waiting, and the
     * answer then goes to the Clot as a message, as it does for a choice asked without `wait`.
     */
    wait(key, signal) {
      return new Promise<string>((resolve) => {
        if (signal?.aborted) return resolve("Stopped while waiting for the user. Their answer comes to you as a message.");
        waiters.set(key, resolve);
        signal?.addEventListener("abort", () => {
          if (waiters.get(key) !== resolve) return;
          waiters.delete(key);
          resolve("Stopped while waiting for the user. Their answer comes to you as a message.");
        });
      });
    },
  };
}

export type ChoiceKind = ReturnType<typeof choiceKind>;

/** Turns the tool's request into what is stored: each question's picks, and a key a waiting call is found by. */
export function choicePayload(req: ChoiceRequest, outsider: boolean): ChoicePayload {
  return {
    questions: req.questions.map((q) => {
      const multiSelect = q.multiSelect === true;
      return {
        question: q.question,
        multiSelect,
        options: q.options.map((o) => ({ punchline: o.punchline, ...(o.description ? { description: o.description } : {}) })),
        picks: multiSelect ? q.options.flatMap((o, n) => (o.pick ? [n] : [])) : [0],
      };
    }),
    wait: req.wait === true,
    key: randomUUID(),
    outsider,
  };
}

/**
 * Opens a choice, decided by the Clot's picks at the deadline. Returns what the tool tells the Clot; with `wait`, that is the answer,
 * once there is one. A choice already open (asked again after a restart) is not waited on: its answer comes as a message.
 */
export async function askChoice(asks: Asks, kind: ChoiceKind, clot: string, req: ChoiceRequest, outsider: boolean, signal?: AbortSignal): Promise<string> {
  const problem = choiceProblem(req);
  if (problem !== undefined) return problem;
  const payload = choicePayload(req, outsider);
  const more = payload.questions.length > 1 ? ` (and ${payload.questions.length - 1} more)` : "";
  const result = await asks.open(kind, clot, payload, { summary: `Choice: ${payload.questions[0]!.question}${more}`, dedupe: payload.questions.map((q) => q.question).join("\n"), max: MAX_CHOICES, outsider });
  // No answer can be carried out between the ask opening and this line: answers come in later, from the UI API.
  return payload.wait && result === kind.texts.filed ? kind.wait(payload.key, signal) : result;
}
