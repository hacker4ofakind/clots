/** The name the page's recorder calls to report an event: a CDP binding that exists only in the isolated world. */
export const BINDING = "clotsTeach";
/** The isolated world's name: `Page.addScriptToEvaluateOnNewDocument({ worldName })` and `Runtime.addBinding({ executionContextName })` both use it. */
export const WORLD = "clots-teach";

/**
 * The recorder, as it runs in the page's isolated world (its own JavaScript globals: page scripts cannot see it, read it, or call the
 * binding). It runs before `documentElement` exists, so it listens on `window` and touches the DOM only inside event handlers.
 * A field that was ever `type=password`, or whose `autocomplete` is a one-time code, a card field or a password, reports `<secret>`
 * here, before any value leaves the page. It must stay self-contained: it is turned into source text with `toString()`.
 */
function recorder(binding: string): void {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const w = window as any;
  if (w.__clotsTeachOn) return;
  w.__clotsTeachOn = true;
  const SECRET = "<secret>";
  const SECRET_AUTOCOMPLETE = /^(one-time-code|cc-|current-password|new-password)/;
  const ids = new WeakMap<object, string>();
  const secrets = new WeakSet<object>();
  let seq = 0;
  const idOf = (el: any): string => {
    let id = ids.get(el);
    if (id === undefined) ids.set(el, (id = `f${++seq}`));
    return id;
  };
  const send = (e: Record<string, unknown>): void => {
    try {
      e.url = String(w.location?.href ?? "");
      w[binding](JSON.stringify(e));
    } catch {
      /* the binding is gone: the recording was stopped */
    }
  };
  const isSecret = (el: any): boolean => {
    if (secrets.has(el)) return true;
    const type = String(el.type ?? "").toLowerCase();
    const ac = String(el.getAttribute?.("autocomplete") ?? "").toLowerCase().split(/\s+/);
    if (type === "password" || ac.some((t: string) => SECRET_AUTOCOMPLETE.test(t))) {
      secrets.add(el);
      return true;
    }
    return false;
  };
  const textOf = (el: any): string => String(el.innerText ?? el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  const roleOf = (el: any): string => {
    const explicit = el.getAttribute?.("role");
    if (explicit) return String(explicit).split(" ")[0]!;
    const tag = String(el.tagName ?? "").toLowerCase();
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      const t = String(el.type ?? "text").toLowerCase();
      if (["button", "submit", "reset", "image"].includes(t)) return "button";
      if (t === "checkbox" || t === "radio") return t;
      if (t === "range") return "slider";
      if (t === "search") return "searchbox";
      if (t === "file") return "file";
      return "textbox";
    }
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "img") return "img";
    if (el.isContentEditable) return "textbox";
    return "generic";
  };
  const nameOf = (el: any): string => {
    const direct = el.getAttribute?.("aria-label");
    if (direct) return String(direct).trim().slice(0, 200);
    const by = el.getAttribute?.("aria-labelledby");
    if (by) {
      const joined = String(by)
        .split(/\s+/)
        .map((id: string) => textOf(el.ownerDocument.getElementById(id) ?? { textContent: "" }))
        .join(" ")
        .trim();
      if (joined) return joined.slice(0, 200);
    }
    const label = el.labels?.[0];
    if (label) {
      // A label that wraps its control (a select, an input) is named by its own words, not by the control's options or value.
      const own = Array.from(label.childNodes as ArrayLike<any>)
        .filter((n: any) => n !== el && !(n.contains && n.contains(el)))
        .map((n: any) => String(n.textContent ?? ""))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 200);
      if (own) return own;
    }
    const tag = String(el.tagName ?? "").toLowerCase();
    if (tag === "input" && ["button", "submit", "reset"].includes(String(el.type).toLowerCase()) && el.value) return String(el.value).slice(0, 200);
    for (const attr of ["placeholder", "alt", "title"]) {
      const v = el.getAttribute?.(attr);
      if (v) return String(v).trim().slice(0, 200);
    }
    return textOf(el) || String(el.getAttribute?.("name") ?? el.id ?? "").slice(0, 200);
  };
  const ACTIONABLE = 'button,a[href],[role=button],[role=link],[role=menuitem],[role=tab],[role=checkbox],[role=option],input,select,textarea,summary,label,[onclick]';
  const element = (target: any): any => (target && target.nodeType === 1 ? target : target?.parentElement);
  const TEXT_LIKE = (el: any): boolean => {
    const tag = String(el.tagName ?? "").toLowerCase();
    if (tag === "textarea" || el.isContentEditable === true) return true;
    if (tag !== "input") return false;
    return !["button", "submit", "reset", "image", "checkbox", "radio", "file", "range", "color", "hidden"].includes(String(el.type ?? "text").toLowerCase());
  };
  const editableRoot = (el: any): any => (el.isContentEditable === true && !("value" in el) ? (el.closest?.("[contenteditable]") ?? el) : el);

  w.addEventListener(
    "focusin",
    (ev: any) => {
      const el = element(ev.target);
      if (el && TEXT_LIKE(el)) isSecret(el);
    },
    true,
  );
  w.addEventListener(
    "click",
    (ev: any) => {
      if (!ev.isTrusted) return;
      const hit = element(ev.target);
      if (!hit) return;
      const el = hit.closest?.(ACTIONABLE) ?? hit;
      const editable = TEXT_LIKE(el);
      if (editable) isSecret(el);
      send({ t: "click", role: roleOf(el), name: nameOf(el), text: textOf(el), title: String(w.document?.title ?? ""), pageX: ev.pageX, pageY: ev.pageY, editable, ...(editable ? { field: idOf(el) } : {}) });
    },
    true,
  );
  w.addEventListener(
    "input",
    (ev: any) => {
      if (!ev.isTrusted) return;
      const hit = element(ev.target);
      if (!hit) return;
      const el = editableRoot(hit);
      if (!TEXT_LIKE(el)) return;
      const secret = isSecret(el);
      send({ t: "input", field: idOf(el), role: roleOf(el), name: nameOf(el), value: secret ? SECRET : String("value" in el ? el.value : el.innerText).slice(0, 1000), secret });
    },
    true,
  );
  w.addEventListener(
    "change",
    (ev: any) => {
      if (!ev.isTrusted) return;
      const el = element(ev.target);
      if (!el) return;
      const tag = String(el.tagName ?? "").toLowerCase();
      const type = String(el.type ?? "").toLowerCase();
      if (tag === "select") send({ t: "select", field: idOf(el), name: nameOf(el), value: String(el.selectedOptions?.[0]?.textContent ?? el.value ?? "").trim().slice(0, 200) });
      else if (type === "checkbox" || type === "radio") send({ t: "check", field: idOf(el), name: nameOf(el), checked: el.checked === true });
      else if (type === "file") send({ t: "upload", field: idOf(el), name: nameOf(el), files: Array.from(el.files ?? []).map((f: any) => String(f.name)) });
    },
    true,
  );
  w.addEventListener(
    "keydown",
    (ev: any) => {
      if (!ev.isTrusted || ev.key !== "Enter" || ev.isComposing) return;
      const el = element(ev.target);
      if (!el || String(el.tagName).toLowerCase() === "textarea" || el.isContentEditable === true) return;
      const target = el.closest?.(ACTIONABLE) ?? el;
      send({ t: "press", key: "Enter", name: nameOf(target) });
    },
    true,
  );
}

/** The recorder as source text, for `addScriptToEvaluateOnNewDocument` and `Runtime.evaluate`. `__name` is what a transpiler's keep-names pass calls. */
export const RECORDER_SOURCE = `var __name=function(f){return f};(${recorder.toString()})(${JSON.stringify(BINDING)})`;
