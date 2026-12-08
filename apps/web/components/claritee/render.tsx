"use client";

import { Fragment, type ReactNode } from "react";
import { attrSpec, catalog, inputName, isInput, MarkupValue, Scope, textOf, type Child, type Element, type Interp } from "@clots/claritee";
import { layoutStyle, spacing, stateStyle, styleOf, styleToCss } from "./attrs";
import type { Ctx, ItemInfo, Props, Resolved } from "./ctx";
import { IMPLS } from "./catalog";
import { FileCard, type FileRow } from "./catalog/data";
import { registerInput } from "./catalog/inputs";
import { ClIcon } from "./icon";
import { ErrorPlaceholder, InlineError } from "./error-placeholder";
import { safeHref } from "./safe-href";

/** Calls a handler's statements in a scope of their own, so `value` (the new value of a `change`) is there for them. */
function handler(statements: Extract<NonNullable<Element["attrs"][number]["value"]>, { kind: "event" }>["statements"], ctx: Ctx): (arg?: unknown) => void {
  return (arg) => {
    try {
      const scope = new Scope(ctx.scope);
      if (arg !== undefined) scope.declare("value", arg);
      ctx.runtime.run(statements, scope);
    } catch (error) {
      ctx.onError(error);
    }
  };
}


/** The attributes of an element, evaluated in the scope it is drawn in. */
export function resolveAttrs(el: Element, ctx: Ctx): Resolved {
  const flags = new Set<string>();
  const values: Record<string, unknown> = {};
  const events: Resolved["events"] = {};
  let style: Resolved["style"] = {};
  let padding: string | undefined;
  const isComp = ctx.runtime.components.has(el.name) && !(el.name in catalog);
  for (const a of el.attrs) {
    const spec = isComp ? undefined : attrSpec(el.name, a.name);
    const v = a.value;
    if (v.kind === "flag") {
      flags.add(a.name);
      values[a.name] = true;
    } else if (v.kind === "event") {
      events[a.name] = handler(v.statements, ctx);
    } else if (v.kind === "style") {
      const s = styleOf(a.name, v.parts);
      style = { ...style, ...s };
      if (a.name === "px" || (a.name === "p" && padding === undefined)) padding = (s.paddingInline ?? s.padding) as string | undefined;
    } else if (v.kind === "dynamic") {
      const value = ctx.runtime.evaluate(v.expr, ctx.scope);
      if (spec?.kind === "style") style = { ...style, ...styleOf(a.name, String(value).split("+")) };
      else values[a.name] = value;
      if (value === true) flags.add(a.name);
    } else {
      values[a.name] = v.value;
      if (v.value === true) flags.add(a.name);
    }
  }
  style = { ...layoutStyle(flags, values), ...style };
  let className: string | undefined;
  const hover = stateStyle(values.hoverStyle);
  const active = stateStyle(values.activeStyle);
  if (Object.keys(hover).length > 0 || Object.keys(active).length > 0) {
    className = ctx.nextClass();
    if (Object.keys(hover).length > 0) ctx.css.push(`.${className}:hover{${styleToCss(hover)}}`);
    if (Object.keys(active).length > 0) ctx.css.push(`.${className}:active{${styleToCss(active)}}`);
  }
  return { el, flags, values, style, events, className, padding };
}

/**
 * Controls keep the design system's own corner radius, whatever their padding or parent: a small button inside a card inside a widget
 * must not take the card's radius minus its padding. Only the container surfaces (Card, Table, Accordion, Alert, Image, File and any
 * other component given a `bg`) are concentric.
 */
export const FIXED_RADIUS: ReadonlySet<string> = new Set(["Button", "Input", "Textarea", "Select", "Checkbox", "Switch", "Badge", "Tabs"]);

/** The radius of a surface drawn here: the root's, or the surface above's minus its padding, never under 4px. */
function radiusFor(ctx: Ctx): string {
  return ctx.radius ? `max(4px, calc(${ctx.radius.expr} - ${ctx.radius.padding}))` : "var(--cl-root)";
}

export function itemsOf(children: Child[], ctx: Ctx, prefix: string): ItemInfo[] {
  const out: ItemInfo[] = [];
  const add = (el: Element, c: Ctx, key: string) => {
    const r = resolveAttrs(el, c);
    out.push({ el, r, ctx: c, key, content: renderChildren(el.children, c, `${key}.`), text: textOf(el.children), sub: () => itemsOf(el.children, c, `${key}.s`) });
  };
  children.forEach((child, i) => {
    const key = `${prefix}${i}`;
    if (child.kind === "Element" && child.name === "Item") add(child, ctx, key);
    else if (child.kind === "For") {
      try {
        const list = ctx.runtime.evaluate(child.iterable, ctx.scope);
        if (!Array.isArray(list)) throw new Error("`for` goes over a list.");
        list.forEach((value, n) => {
          const scope = new Scope(ctx.scope);
          scope.declare(child.item, value);
          if (child.index) scope.declare(child.index, n);
          out.push(...itemsOf(child.body, { ...ctx, scope }, `${key}.${n}.`));
        });
      } catch (error) {
        ctx.onError(error);
      }
    } else if (child.kind === "Interp") {
      try {
        const v = ctx.runtime.evaluate(child.expr, ctx.scope);
        for (const m of Array.isArray(v) ? v : [v]) if (m instanceof MarkupValue && m.element.name === "Item") add(m.element, { ...ctx, scope: m.scope }, `${key}.m`);
      } catch (error) {
        ctx.onError(error);
      }
    }
  });
  return out;
}

export function renderElement(el: Element, ctx: Ctx, key: string, siblings: Child[] = [], index = 0): ReactNode {
  try {
    const decl = ctx.runtime.components.get(el.name);
    if (decl && !(el.name in catalog)) {
      const args: Record<string, unknown> = {};
      for (const a of el.attrs) {
        const v = a.value;
        args[a.name] = v.kind === "flag" ? true : v.kind === "literal" ? v.value : v.kind === "dynamic" ? ctx.runtime.evaluate(v.expr, ctx.scope) : v.kind === "style" ? v.raw : null;
      }
      return <Fragment key={key}>{renderChildren(decl.body, { ...ctx, scope: ctx.runtime.componentScope(decl, args) }, `${key}.`)}</Fragment>;
    }
    const impl = IMPLS[el.name];
    if (!impl) return <ErrorPlaceholder key={key} />;
    const r = resolveAttrs(el, ctx);
    const surfaceOf = (defaultPadding = 0) => ({ radius: radiusFor(ctx), child: { ...ctx, radius: { expr: radiusFor(ctx), padding: r.padding ?? spacing(defaultPadding) } } });
    // Any component given its own background is a surface too.
    const withBg = r.style.backgroundColor !== undefined && !FIXED_RADIUS.has(el.name);
    if (withBg) r.style = { borderRadius: radiusFor(ctx), ...r.style };
    const props: Props = {
      el,
      r,
      ctx,
      kids: (c) => renderChildren(el.children, c ?? (withBg ? surfaceOf().child : ctx), `${key}.`),
      items: (c) => itemsOf(el.children, c ?? ctx, `${key}.`),
      text: textOf(el.children),
      name: isInput(el) ? inputName(el, siblings, index) : undefined,
      surface: surfaceOf,
    };
    registerInput(ctx, props.name, el.name, r);
    const node = impl(props);
    return <Fragment key={key}>{node}</Fragment>;
  } catch (error) {
    ctx.onError(error);
    return <ErrorPlaceholder key={key} />;
  }
}

/** Something an expression came to, as it is drawn: text and numbers as they are, markup drawn, lists one after another. */
export function renderValue(v: unknown, ctx: Ctx, key: string): ReactNode {
  if (v === null || v === undefined || typeof v === "boolean") return null;
  if (typeof v === "string" || typeof v === "number") return String(v);
  if (v instanceof MarkupValue) return renderElement(v.element, { ...ctx, scope: v.scope }, key);
  if (v instanceof Date) return v.toDateString();
  if (Array.isArray(v)) return v.map((x, i) => <Fragment key={`${key}.${i}`}>{renderValue(x, ctx, `${key}.${i}`)}</Fragment>);
  return JSON.stringify(v);
}

function interp(c: Interp, ctx: Ctx, key: string): ReactNode {
  try {
    return renderValue(ctx.runtime.evaluate(c.expr, ctx.scope), ctx, key);
  } catch (error) {
    ctx.onError(error);
    return <InlineError key={key} />;
  }
}

export function renderChild(c: Child, ctx: Ctx, key: string, siblings: Child[], index: number): ReactNode {
  switch (c.kind) {
    case "Text":
      return c.value;
    case "Strong":
      return <strong key={key}>{renderChildren(c.children, ctx, `${key}.`)}</strong>;
    case "Emph":
      return <em key={key}>{renderChildren(c.children, ctx, `${key}.`)}</em>;
    case "InlineCode":
      return (
        <code key={key} className="rounded-sm bg-muted px-1 py-0.5 font-mono text-code">
          {c.value}
        </code>
      );
    case "Link": {
      const href = safeHref(c.href);
      return href ? (
        <a key={key} href={href} target="_blank" rel="noopener noreferrer nofollow" className="text-primary-ink underline underline-offset-2 hover:no-underline">
          {c.label}
        </a>
      ) : (
        <Fragment key={key}>{c.label}</Fragment>
      );
    }
    case "Icon":
      return <ClIcon key={key} name={c.name} weight={c.weight} />;
    case "Interp":
      return <Fragment key={key}>{interp(c, ctx, key)}</Fragment>;
    case "For": {
      try {
        const list = ctx.runtime.evaluate(c.iterable, ctx.scope);
        if (!Array.isArray(list)) throw new Error("`for` goes over a list.");
        return (
          <Fragment key={key}>
            {list.map((value, n) => {
              const scope = new Scope(ctx.scope);
              scope.declare(c.item, value);
              if (c.index) scope.declare(c.index, n);
              return <Fragment key={n}>{renderChildren(c.body, { ...ctx, scope }, `${key}.${n}.`)}</Fragment>;
            })}
          </Fragment>
        );
      } catch (error) {
        ctx.onError(error);
        return <InlineError key={key} />;
      }
    }
    case "Element":
      return renderElement(c, ctx, key, siblings, index);
  }
}

const isFile = (c: Child | undefined): c is Element => c?.kind === "Element" && c.name === "File";
const isBlank = (c: Child | undefined): boolean => c?.kind === "Text" && c.value.trim() === "";

/** One card of file rows for a run of `File`s with nothing between them. */
function renderFiles(files: Element[], ctx: Ctx, key: string): ReactNode {
  try {
    const rows: FileRow[] = files.map((el, n) => {
      const r = resolveAttrs(el, ctx);
      const path = String(r.values.path ?? "");
      return { key: `${key}.${n}`, path, label: textOf(el.children), ref: ctx.files[path] };
    });
    return <FileCard key={key} rows={rows} radius={radiusFor(ctx)} />;
  } catch (error) {
    ctx.onError(error);
    return <ErrorPlaceholder key={key} />;
  }
}

export function renderChildren(children: Child[], ctx: Ctx, prefix: string): ReactNode {
  const out: ReactNode[] = [];
  for (let i = 0; i < children.length; i += 1) {
    const c = children[i];
    if (isFile(c)) {
      // `File`s next to each other (blank text between is nothing) share one card, a row each.
      const run: Element[] = [c];
      let j = i + 1;
      let last = i;
      while (j < children.length && (isFile(children[j]) || isBlank(children[j]))) {
        const next = children[j];
        if (isFile(next)) {
          run.push(next);
          last = j;
        }
        j += 1;
      }
      if (run.length > 1) {
        out.push(<Fragment key={`${prefix}${i}`}>{renderFiles(run, ctx, `${prefix}${i}`)}</Fragment>);
        i = last;
        continue;
      }
    }
    out.push(<Fragment key={`${prefix}${i}`}>{renderChild(c, ctx, `${prefix}${i}`, children, i)}</Fragment>);
  }
  return out;
}
