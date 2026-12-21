import { createHash } from "node:crypto";
import type { Presence, Preview, ResourceKey, ResourceSnapshot, Scope, Step } from "./types.js";

/**
 * What every destination of a change owes the coordinator: read what is there, say what a choice would do, and write one
 * step. Only the coordinator (journal.ts) calls `apply`.
 */

/** A change that cannot be made, in words safe to show the Clot. */
export type Refusal = { refused: string };

export type Observed = "before" | "after" | "conflict" | "waiting" | { failed: string };

export interface ResourceAdapter {
  /** The writer this adapter is. */
  authority: string;
  inspect(key: ResourceKey): Promise<ResourceSnapshot>;
  /** Makes the step's write. The same operation ID again must not write twice. */
  apply(step: Step, operationId: string, clot: string): Promise<void>;
  /** What reality holds against the step; by default its revision is compared. */
  observe?(step: Step, operationId: string): Promise<Observed>;
  /** Why the rules in force refuse the step for this Clot, or undefined. */
  refusal?(clot: string, step: Step): string | undefined;
  /** What else the step writes or rests on: an index, a parent. */
  depends?(step: Step): ResourceKey[];
}

/** One destination's part of one choice. */
export interface Part {
  steps: Step[];
  reads?: { key: ResourceKey; revision: string }[];
  previews: Preview[];
  /** Sentences of the choice's consequence. */
  notes: string[];
  coverage?: { covered: string[]; uncovered: string[] };
  activation?: string;
  label?: string;
}

/**
 * A format changes can be made in. `undefined` from `save` or `remove` says the choice is not offered for this: a shared
 * account has no private subscription.
 */
export interface Destination {
  family: ResourceKey["family"];
  adapter: ResourceAdapter;
  save(clot: string, scope: Scope, id: string, content: unknown): Promise<Part | Refusal | undefined>;
  remove(clot: string, scope: Scope, id: string): Promise<Part | Refusal | undefined>;
  /** The text of the thing as the Clot has it now, for a move; undefined when there is none it may read. */
  read(clot: string, id: string): Promise<string | undefined>;
}

export const keyOf = (k: ResourceKey): string => `${k.family}:${k.authority}:${k.id}@${k.layer}`;

export const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex").slice(0, 24);

/** A snapshot of a value; null or undefined is absent. */
export function snapshot(key: ResourceKey, value: unknown, presence?: Presence): ResourceSnapshot {
  const is = presence ?? (value === null || value === undefined ? "absent" : "present");
  const kept = is === "present" ? value : null;
  return { key, presence: is, value: kept, revision: digest([is, kept]) };
}

/** Refuses a write whose target moved since the step was prepared: looked at where the write is made. */
export function unmoved(step: Step, value: unknown, presence?: Presence): void {
  const now = snapshot(step.key, value, presence).revision;
  if (now !== step.before.revision && now !== step.after.revision) throw new Error(`${keyOf(step.key)} changed just before it was written`);
}

/** Not a name a Clot can have, so that no Clot's own layer is the shared one. */
export const SHARED_LAYER = "*";
/** The layer a choice writes to. */
export const layerOf = (scope: Scope, clot: string): string => (scope === "all" ? SHARED_LAYER : clot);

/** A step from what is there to what should be; undefined when nothing would change. */
export function step(before: ResourceSnapshot, value: unknown, presence?: Presence): Step | undefined {
  const after = snapshot(before.key, value, presence);
  if (after.revision === before.revision) return undefined;
  return { op: after.presence === "present" ? "put" : after.presence === "hidden" ? "hide" : "remove", key: before.key, before, after };
}

/**
 * The order a change is made in: what creates or changes comes before what takes away, so a stop between leaves both and
 * loses neither.
 */
export const ordered = (steps: Step[]): Step[] => [...steps.filter((s) => s.after.presence === "present"), ...steps.filter((s) => s.after.presence !== "present")];
