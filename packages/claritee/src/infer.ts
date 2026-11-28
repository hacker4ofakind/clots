/** The value written without a type (spec 3.4): booleans, `null`, plain integers and floats; anything else is a string. */
export function inferLiteral(raw: string): string | number | boolean | null {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  // No leading zero (`0123` is a string, `0` and `0.5` are numbers), digits only, at most one dot.
  if (/^(0|[1-9][0-9]*)$/.test(raw)) return Number(raw);
  if (/^(0|[1-9][0-9]*)\.[0-9]+$/.test(raw)) return Number(raw);
  return raw;
}
