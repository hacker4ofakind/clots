/** What the script part may use. Nothing else exists: the linter refuses other names and the interpreter has nothing to find them in. */

/** Names that are always defined. `value` is what a `change` handler is given. */
export const GLOBAL_NAMES = ["Math", "len", "now", "date", "format", "reactful", "stored", "toast", "value"] as const;

/** Names that mean something in JavaScript and nothing here. A Clot that writes one is told so, rather than "undefined variable". */
export const FORBIDDEN_NAMES = new Set([
  "window", "document", "fetch", "eval", "this", "globalThis", "self", "top", "parent", "frames",
  "setTimeout", "setInterval", "requestAnimationFrame", "import", "require", "process", "Function", "XMLHttpRequest", "WebSocket",
  "localStorage", "sessionStorage", "indexedDB", "navigator", "location", "history", "Object", "Array", "JSON", "Date", "String", "Number", "Boolean",
  "Promise", "Symbol", "Reflect", "Proxy", "console", "alert", "undefined", "NaN", "Infinity",
]);

/** Fields that reach the machinery behind a value. Refused by name, wherever they appear. */
export const FORBIDDEN_MEMBERS = new Set(["constructor", "__proto__", "prototype", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__"]);

export const MATH_FUNCTIONS = ["abs", "min", "max", "round", "floor", "ceil"] as const;

/** Methods of strings, arrays, numbers and dates that do not change what they are called on. */
export const ALLOWED_METHODS = new Set([
  // strings
  "toUpperCase", "toLowerCase", "trim", "trimStart", "trimEnd", "includes", "startsWith", "endsWith", "slice", "substring", "indexOf", "lastIndexOf",
  "split", "replace", "replaceAll", "padStart", "padEnd", "repeat", "charAt", "at", "concat", "toString", "localeCompare",
  // arrays
  "map", "filter", "find", "findIndex", "some", "every", "join", "flat", "flatMap", "reduce", "toSorted", "toReversed",
  // numbers
  "toFixed",
  // dates
  "getFullYear", "getMonth", "getDate", "getDay", "getHours", "getMinutes", "getSeconds", "getTime",
]);

/** The most items an array may have, the longest a string may be, the deepest a call may recurse. */
export const MAX_ARRAY = 10_000;
export const MAX_STRING_LENGTH = 64 * 1024;
export const MAX_CALL_DEPTH = 256;
/** What one render may do before the component shows its error placeholder. */
export const MAX_STEPS = 10_000;
