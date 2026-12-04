"use client";

import { useCallback, useEffect, useEffectEvent, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { createRuntime, parse, type Element, type Runtime } from "@clots/claritee";
import { newForm, type Ctx, type FileRef } from "./ctx";
import { WidgetFailed } from "./error-placeholder";
import { renderChildren } from "./render";

export interface ClariteeWidgetProps {
  source: string;
  scope: "inline" | "clapboard";
  /** Called with the `label: value` lines of the inputs (and the values by name) when `Button submit` is pressed. Rejecting unlocks the widget again. */
  onSubmit?: (lines: string, values: Record<string, string>) => Promise<void> | void;
  /** What was submitted, when it already was (on this or another device): the inputs show it and stay locked. */
  submitted?: Record<string, string>;
  /** The widget was replaced by another: it is locked, with nothing in its inputs. */
  withdrawn?: boolean;
  /** The stored copy of each `File` path the widget names. */
  files?: Record<string, FileRef>;
  /** The Clot a `ClapboardLink` without `clot=` belongs to. */
  clot?: string;
  /** The values the daemon kept for `stored` variables, and where a change goes. */
  stored?: Record<string, unknown>;
  onStored?: (name: string, value: unknown) => void;
  onOpenClapboard?: (clot: string, slug: string) => void;
  /** Errors in the script or in drawing a part, for the Clot to be told. */
  onError?: (error: unknown) => void;
}

/** Every input blank, whatever its name. */
const BLANK: Record<string, string> = new Proxy({}, { get: () => "" });

/** What a runtime keeps of a version, for the next one: the `reactful` and `stored` values by name. */
function carryOf(runtime: Runtime | undefined): Record<string, unknown> | undefined {
  if (!runtime) return undefined;
  return Object.fromEntries([...runtime.vars].filter(([, cell]) => cell.kind === "reactful" || cell.kind === "stored").map(([name, cell]) => [name, cell.value]));
}

/**
 * Draws Claritee source: parses it, runs its script in a runtime of its own, and draws the markup into the catalog's components.
 * A new `source` (a Clapboard saved again) makes a new runtime that keeps the `reactful` values whose names still exist.
 */
export function ClariteeWidget(props: ClariteeWidgetProps) {
  const { source, scope, stored, onStored, onError } = props;
  const parsed = useMemo(() => parse(source), [source]);
  const failed = parsed.errors.some((e) => e.severity === "error");
  const previous = useRef<Runtime | undefined>(undefined);
  const handlers = useRef({ onError, onStored });
  useEffect(() => {
    handlers.current = { onError, onStored };
  }, [onError, onStored]);
  // A script that cannot even start (it uses up its step budget at once, say) leaves the widget's place with the failure card and tells the Clot.
  const made = useMemo<{ runtime?: Runtime; error?: unknown }>(() => {
    if (failed) return {};
    // What the script reports while it is being made goes to this render's callbacks: the ref below still holds the previous version's
    // until the commit, and the daemon discards what the previous version's callback sends. After that the ref is the latest.
    let making = true;
    const current = () => (making ? { onError, onStored } : handlers.current);
    try {
      // eslint-disable-next-line react-hooks/refs -- the ref is read when the script calls a callback, never while rendering
      const runtime = createRuntime(parsed.ast, {
        stored,
        // eslint-disable-next-line react-hooks/refs -- the runtime on screen, noted after the commit; the memo reads it only to carry values over
        carry: carryOf(previous.current),
        onStored: (name, value) => current().onStored?.(name, value),
        toast: scope === "clapboard" ? (message) => void toast(message) : undefined,
        onError: (error) => current().onError?.(error),
      });
      making = false;
      return { runtime };
    } catch (error) {
      making = false;
      return { error };
    }
    // `stored` is only the first values: a later change to it must not make a new runtime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsed, scope, failed]);
  // What the next version carries over is the runtime on screen: React may call the memo twice and use only one result, so it is noted after the commit, not inside the memo.
  useEffect(() => {
    if (made.runtime) previous.current = made.runtime;
  }, [made.runtime]);
  useEffect(() => {
    if (made.error !== undefined) handlers.current.onError?.(made.error);
  }, [made.error]);
  if (failed || !made.runtime) return <WidgetFailed source={source} />;
  return <WidgetBody {...props} parsed={parsed} runtime={made.runtime} />;
}

function WidgetBody({ scope, onSubmit, submitted, withdrawn, files = {}, clot, onOpenClapboard, onError, parsed, runtime }: ClariteeWidgetProps & { parsed: ReturnType<typeof parse>; runtime: Runtime }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  const version = useSyncExternalStore(runtime.subscribe, () => runtime.version, () => runtime.version);
  void version;

  const form = useRef(newForm());
  const [local, setLocal] = useState<Record<string, string>>();
  const frozen = withdrawn ? BLANK : (submitted ?? local);
  const latest = useRef({ onSubmit, frozen, scope });
  useEffect(() => {
    latest.current = { onSubmit, frozen, scope };
  }, [onSubmit, frozen, scope]);
  const submit = useCallback(() => {
    const { onSubmit: send, frozen: already, scope: s } = latest.current;
    if (already !== undefined || !send) return;
    const values: Record<string, string> = {};
    for (const name of form.current.order) values[name] = form.current.values.get(name) ?? "";
    const lines = form.current.order.map((name) => `${name}: ${values[name] === "" ? "(none)" : values[name]}`).join("\n");
    // A message widget is submitted once and then shows what was sent; a Clapboard's form can be sent again.
    if (s === "inline") setLocal(values);
    void Promise.resolve(send(lines, values)).catch(() => setLocal(undefined));
  }, []);

  // The script's own errors, once each, to the callback of the version that made them: an Effect Event reads this render's, and runs
  // before the parent's effect has refreshed the shared ref.
  const reportError = useEffectEvent((error: unknown) => onError?.(error));
  useEffect(() => {
    for (const error of runtime.errors) reportError(error);
  }, [runtime]);

  runtime.resetSteps();
  // eslint-disable-next-line react-hooks/refs -- the form's field list starts empty and is filled while the markup renders
  form.current.order.length = 0;
  const css: string[] = [];
  let n = 0;
  const ctx: Ctx = {
    runtime,
    scope: runtime.globals,
    mode: scope,
    // eslint-disable-next-line react-hooks/refs -- the same form object, filled while rendering
    form: form.current,
    frozen,
    css,
    nextClass: () => `cl-${id}-${n++}`,
    onError: (error) => onError?.(error),
    submit,
    files,
    clot,
    openClapboard: onOpenClapboard,
    path: "",
  };
  const elements = parsed.ast.body.filter((b): b is Element => b.kind === "Element");
  // eslint-disable-next-line react-hooks/refs -- the form's field list is filled while the markup renders: that is how the order of the inputs is known
  const body = renderChildren(elements, ctx, "r");
  return (
    <div className="cl-wrap" data-claritee={scope}>
      <div className="cl-inner flex flex-col gap-3 text-body text-foreground">{body}</div>
      {css.length > 0 ? <style>{css.join("\n")}</style> : null}
    </div>
  );
}
