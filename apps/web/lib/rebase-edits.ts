/**
 * Puts a person's unsaved edits on top of a newer copy of the same data: a field the person changed (`form` differs from `before`)
 * keeps their value, any other field takes the newer one. Objects (and arrays of the same length, item by item) are compared
 * field by field, so an edit inside a nested object keeps only that field; any other value is compared whole.
 */
export function rebaseEdits<T>(form: T, before: T, next: T): T {
  if (JSON.stringify(form) === JSON.stringify(before)) return next;
  if (Array.isArray(form) && Array.isArray(before) && Array.isArray(next) && form.length === before.length && before.length === next.length)
    return form.map((item, i) => rebaseEdits(item, before[i], next[i])) as T;
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObject(form) || !isObject(before) || !isObject(next)) return form;
  const out: Record<string, unknown> = { ...next };
  for (const key of Object.keys(form)) {
    if (key in before && key in next) out[key] = rebaseEdits(form[key], before[key], next[key]);
    else if (!(key in before)) out[key] = form[key];
  }
  return out as T;
}
