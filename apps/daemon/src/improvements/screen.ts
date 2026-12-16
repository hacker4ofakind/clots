/**
 * What may never be written into memory, shown on a card, sent to another Clot or logged: credentials. It reads the shapes
 * keys and passwords have, and the values the daemon itself holds.
 */

const SHAPES: RegExp[] = [
  /(^|[^A-Za-z0-9])(sk-[A-Za-z0-9_-]{8,}|[rs]k_(live|test)_[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[a-z]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})/,
  /(^|[^A-Za-z0-9])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{4,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  // A named value that has a digit in it: "password: hunter22", "API key is 9f8a7b". Words alone are talk about passwords.
  /\b(pass(word|wd)?|secret|api[-_ ]?key|access[-_ ]?key|client[-_ ]?secret|token)\b["'`]?\s*(is\s+|[:=]\s*)["'`]?(?=[^\s"'`]*\d)[^\s"'`]{6,}/i,
  /\bbearer\s+(?=[A-Za-z0-9._~+/-]*\d)[A-Za-z0-9._~+/-]{12,}/i,
  // A URL with a password in it.
  /:\/\/[^\s/:@]+:[^\s/@]+@/,
];

/** The shortest value of the daemon's own that is looked for: shorter ones are words that turn up anyway. */
const SHORTEST_KNOWN = 8;

export function holdsSecret(text: string, known: readonly string[] = []): boolean {
  return SHAPES.some((shape) => shape.test(text)) || known.some((value) => value.length >= SHORTEST_KNOWN && text.includes(value));
}
