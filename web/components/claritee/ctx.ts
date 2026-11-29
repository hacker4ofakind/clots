import type { CSSProperties, ReactNode } from "react";
import type { Child, Element, Runtime, Scope } from "@clots/claritee";

/** The inputs of a widget as the user has set them, for a submit. Rebuilt in order on every render pass. */
export interface FormStore {
  values: Map<string, string>;
  /** The default each input had when last drawn, so a changed one (a dynamic `value`) is noticed even for an input that is not showing. */
  defaults: Map<string, string>;
  /** The names of the inputs drawn in the last render, in the order they appear. */
  order: string[];
}

export function newForm(): FormStore {
  return { values: new Map(), defaults: new Map(), order: [] };
}

/** The radius of the nearest surface above, and its padding: what a surface inside takes its own radius from. */
export interface RadiusCtx {
  expr: string;
  padding: string;
}

/** The stored copy of a file a Clot gave the user: what its card shows and where it downloads from. */
export interface FileRef {
  id: string;
  name: string;
  size: number;
}

/** What drawing needs to know, passed down. Cheap to copy. */
export interface Ctx {
  runtime: Runtime;
  scope: Scope;
  mode: "inline" | "clapboard";
  radius?: RadiusCtx;
  form: FormStore;
  /** Set once a widget was submitted: input values by name, shown as they were sent. */
  frozen?: Record<string, string>;
  /** Rules for hover and active styles, collected during the pass and drawn in one `<style>`. */
  css: string[];
  /** A fresh class name for this pass. */
  nextClass: () => string;
  /** Where a runtime error in drawing or in a handler goes. */
  onError: (error: unknown) => void;
  submit: () => void;
  /** The stored copy of each `File` path of this widget. */
  files: Record<string, FileRef>;
  /** The Clot a `ClapboardLink` without `clot=` points into. */
  clot?: string;
  /** What a `Clapboard`'s extras need: opening a Clapboard from a link. */
  openClapboard?: (clot: string, slug: string) => void;
  /** Key of the pass, so a nested widget's keys never collide. */
  path: string;
}

/** What an element's attributes came to, in this scope. */
export interface Resolved {
  el: Element;
  /** Flags and `=true` values: variants and booleans. */
  flags: Set<string>;
  /** The value attributes, evaluated. */
  values: Record<string, unknown>;
  /** The inline style of the style and layout attributes. */
  style: CSSProperties;
  /** `click`, `change` and the like, ready to call. `change` is given the new value. */
  events: Record<string, ((arg?: unknown) => void) | undefined>;
  /** The class that carries the hover and active rules. */
  className?: string;
  /** The padding the attributes name, as a length. */
  padding?: string;
}

/** A child `Item`, with its attributes resolved and its children drawn. */
export interface ItemInfo {
  el: Element;
  r: Resolved;
  ctx: Ctx;
  key: string;
  /** The item's own children, drawn. */
  content: ReactNode;
  /** The item's children as plain text, for a label that has no room for markup. */
  text: string;
  /** The `Item`s inside this one (the entries of a menu). */
  sub: () => ItemInfo[];
}

/** What an implementation of a component is given. */
export interface Props {
  el: Element;
  r: Resolved;
  ctx: Ctx;
  /** The element's children, drawn (in `child` for a surface that changes the radius). */
  kids: (ctx?: Ctx) => ReactNode;
  /** The element's children as `Item`s. */
  items: (ctx?: Ctx) => ItemInfo[];
  /** The element's children as plain text. */
  text: string;
  /** The name an input is sent under, when this element is one. */
  name: string | undefined;
  /** Surface helper: this element's radius and the context its children are drawn in. */
  surface: (defaultPadding?: number) => { radius: string; child: Ctx };
}

export type Impl = (props: Props) => ReactNode;

export type { Child };
