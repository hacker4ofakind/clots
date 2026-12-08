/** What a secret field records in place of its value. The recorder's script writes it in the page; `parseEvent` writes it again on arrival. */
export const SECRET = "<secret>";

/** A navigation within this long of a click or Enter belongs to it. */
export const NAV_WINDOW_MS = 5_000;

const CUT = { name: 200, text: 200, role: 40, title: 200, url: 2000, value: 1000, key: 20, field: 40, file: 200 } as const;

/** What the recorder's script reports, plus the daemon's own `navigate`. `at` is the daemon's clock when it arrived. */
export type RawEvent =
  | { t: "click"; role: string; name: string; text: string; url: string; title: string; pageX: number; pageY: number; editable: boolean; field?: string; at: number }
  | { t: "input"; field: string; role: string; name: string; value: string; url: string; secret: boolean; at: number }
  | { t: "select"; field: string; name: string; value: string; url: string; at: number }
  | { t: "check"; field: string; name: string; checked: boolean; url: string; at: number }
  | { t: "upload"; field: string; name: string; files: string[]; url: string; at: number }
  | { t: "press"; key: "Enter"; name?: string; url: string; at: number }
  | { t: "navigate"; url: string; title: string; at: number };

export interface Navigated {
  url: string;
  title: string;
}

/** What the Teach worker reads: one step of the task, in the order the user did it. */
export type Step =
  | { kind: "click"; role: string; name: string; text: string; url: string; title: string; crop?: string; navigatedTo?: Navigated }
  | { kind: "type"; role: string; name: string; value: string; url: string }
  | { kind: "select"; name: string; value: string; url: string }
  | { kind: "check"; name: string; checked: boolean; url: string }
  | { kind: "upload"; name: string; files: string[]; url: string }
  | { kind: "press"; key: "Enter"; name?: string; url: string; navigatedTo?: Navigated }
  | { kind: "navigate"; url: string; title: string };

const str = (v: unknown, max: number): string | undefined => (typeof v === "string" ? v.slice(0, max) : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/**
 * One message from a page's recorder script, read defensively: the script is ours, but the page it runs next to is not, and a
 * malformed or oversized message is dropped rather than trusted. A secret field's value is replaced here too, whatever the script sent.
 */
export function parseEvent(raw: string, at: number): RawEvent | undefined {
  let o: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    o = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const url = str(o.url, CUT.url);
  if (url === undefined) return undefined;
  switch (o.t) {
    case "click": {
      const role = str(o.role, CUT.role);
      const name = str(o.name, CUT.name);
      const text = str(o.text, CUT.text);
      const title = str(o.title, CUT.title) ?? "";
      const pageX = num(o.pageX);
      const pageY = num(o.pageY);
      if (role === undefined || name === undefined || text === undefined || pageX === undefined || pageY === undefined) return undefined;
      const field = str(o.field, CUT.field);
      return { t: "click", role, name, text, url, title, pageX, pageY, editable: o.editable === true, ...(field === undefined ? {} : { field }), at };
    }
    case "input": {
      const field = str(o.field, CUT.field);
      const role = str(o.role, CUT.role);
      const name = str(o.name, CUT.name);
      const value = str(o.value, CUT.value);
      if (field === undefined || role === undefined || name === undefined || value === undefined) return undefined;
      const secret = o.secret === true;
      return { t: "input", field, role, name, value: secret ? SECRET : value, url, secret, at };
    }
    case "select": {
      const field = str(o.field, CUT.field);
      const name = str(o.name, CUT.name);
      const value = str(o.value, CUT.value);
      if (field === undefined || name === undefined || value === undefined) return undefined;
      return { t: "select", field, name, value, url, at };
    }
    case "check": {
      const field = str(o.field, CUT.field);
      const name = str(o.name, CUT.name);
      if (field === undefined || name === undefined || typeof o.checked !== "boolean") return undefined;
      return { t: "check", field, name, checked: o.checked, url, at };
    }
    case "upload": {
      const field = str(o.field, CUT.field);
      const name = str(o.name, CUT.name);
      if (field === undefined || name === undefined || !Array.isArray(o.files)) return undefined;
      const files = o.files.slice(0, 20).flatMap((f) => str(f, CUT.file) ?? []);
      return { t: "upload", field, name, files, url, at };
    }
    case "press": {
      if (o.key !== "Enter") return undefined;
      const name = str(o.name, CUT.name);
      return { t: "press", key: "Enter", ...(name === undefined ? {} : { name }), url, at };
    }
    default:
      return undefined;
  }
}

/** The events with each click that only focused a field before typing in it removed. */
function withoutFocusClicks(events: RawEvent[]): RawEvent[] {
  return events.filter((e, i) => {
    if (e.t !== "click" || !e.editable || e.field === undefined) return true;
    const next = events[i + 1];
    return !(next?.t === "input" && next.field === e.field && next.url === e.url);
  });
}

/**
 * The recording's events as steps: consecutive input into one field is one `type` step with the final value, a click that only
 * focused a field before typing is dropped, and a navigation a click (or Enter) caused is attached to it. A password's value is
 * `<secret>`: once a field was secret every value of it is.
 */
export function mergeEvents(raw: RawEvent[]): Step[] {
  const events = withoutFocusClicks(raw);
  const steps: Step[] = [];
  /** The field and page the last step typed into, while nothing else has happened since. */
  let typing: { field: string; url: string; step: Extract<Step, { kind: "type" }>; secret: boolean } | undefined;
  /** The last click or Enter, and when it happened: a navigation soon after belongs to it. */
  let cause: { step: Extract<Step, { kind: "click" | "press" }>; at: number } | undefined;
  let lastNav: string | undefined;

  for (const e of events) {
    if (e.t === "input") {
      cause = undefined;
      if (typing && typing.field === e.field && typing.url === e.url) {
        typing.secret ||= e.secret;
        typing.step.value = typing.secret ? SECRET : e.value;
        continue;
      }
      const step: Extract<Step, { kind: "type" }> = { kind: "type", role: e.role, name: e.name, value: e.secret ? SECRET : e.value, url: e.url };
      steps.push(step);
      typing = { field: e.field, url: e.url, step, secret: e.secret };
      continue;
    }
    if (e.t === "navigate") {
      if (e.url === lastNav) continue;
      lastNav = e.url;
      typing = undefined;
      if (cause && e.at - cause.at <= NAV_WINDOW_MS && cause.step.navigatedTo === undefined) {
        cause.step.navigatedTo = { url: e.url, title: e.title };
        cause = undefined;
        continue;
      }
      cause = undefined;
      steps.push({ kind: "navigate", url: e.url, title: e.title });
      continue;
    }
    typing = undefined;
    cause = undefined;
    switch (e.t) {
      case "click": {
        const step: Extract<Step, { kind: "click" }> = { kind: "click", role: e.role, name: e.name, text: e.text, url: e.url, title: e.title };
        steps.push(step);
        cause = { step, at: e.at };
        break;
      }
      case "press": {
        const step: Extract<Step, { kind: "press" }> = { kind: "press", key: "Enter", ...(e.name === undefined ? {} : { name: e.name }), url: e.url };
        steps.push(step);
        cause = { step, at: e.at };
        break;
      }
      case "select":
        steps.push({ kind: "select", name: e.name, value: e.value, url: e.url });
        break;
      case "check":
        steps.push({ kind: "check", name: e.name, checked: e.checked, url: e.url });
        break;
      case "upload":
        steps.push({ kind: "upload", name: e.name, files: e.files, url: e.url });
        break;
    }
  }
  return steps;
}

/**
 * The index of the click event each click step came from, in order: the recorder keeps a crop per click event, and the files
 * are named by the step they belong to. Parallel to `mergeEvents`' click steps.
 */
export function clickEventIndexes(raw: RawEvent[]): number[] {
  const kept = withoutFocusClicks(raw);
  const out: number[] = [];
  for (const e of kept) if (e.t === "click") out.push(raw.indexOf(e));
  return out;
}
