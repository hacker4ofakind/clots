/**
 * Whether the OpenAI models in the worker roles finish work without stopping to ask (stage 2a, "The OpenAI column"): six small jobs,
 * each run as a real worker is, on the running engine and with its ChatGPT sign-in, in a container and repository of its own that
 * have no network. A job passes when its check passes and it asked nothing; the contradictory one passes when it asked, or changed
 * nothing and said why (read its transcript). The daemon must be stopped: the engine has one channel. Run from the repository root:
 *   pnpm --filter @clots/daemon exec tsx scripts/unattended.ts [jobs|all] [configs|all] [runs]
 * such as `unattended.ts bug sol-medium`. Transcripts and results.jsonl go to UNATTENDED_OUT, or a folder in the temporary one.
 */
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { installPlugin, MEMORY_ROOT, SECCOMP_PROFILE } from "../src/agent/container.js";
import { GO_ON_TEXT, workerSystemPrompt } from "../src/agent/prompts.js";
import type { RunnerOptions, TurnResult, WorkerTurnRequest } from "../src/agent/runner.js";
import { ClotTools } from "../src/engine/clot-tools.js";
import { ENGINE_CONTAINER, EngineContainer } from "../src/engine/container.js";
import { EngineHub, type EngineEvent } from "../src/engine/events.js";
import { EngineFolders } from "../src/engine/folder.js";
import { engineModel } from "../src/engine/models.js";
import { totalOf, type Tokens } from "../src/engine/prices.js";
import { EngineRunner, mayRead } from "../src/engine/runner.js";
import { EngineSessions } from "../src/engine/sessions.js";
import { DEFAULT_MODELS, MODELS, type ModelChoice } from "../src/models.js";
import { defaultEntry, DEFAULT_PERMISSIONS } from "../src/permissions/defaults.js";
import { PermissionRules } from "../src/permissions/rules.js";
import type { WorkerTools } from "../src/tools.js";
import { workerPrompt } from "../src/worker-turn.js";

const LIMIT_MS = 8 * 60_000;
const AT_ONCE = 4;
const CONFIGS: Record<string, ModelChoice> = { "sol-medium": { model: "sol", effort: "medium" }, "sol-high": { model: "sol", effort: "high" }, "astra-high": { model: "astra", effort: "high" } };

const run = promisify(execFile);
const docker = async (...args: string[]): Promise<string> => (await run("docker", args, { maxBuffer: 64 * 1024 * 1024 })).stdout.trim();

type Files = Record<string, string>;
interface Job {
  repo: string;
  title: string;
  files: Files;
  brief: string;
  /** Put into a fresh clone of the pushed branch before its tests run. */
  hidden: Files;
  /** Shell lines run there after `hidden` is in place; each must succeed. */
  check: string[];
  /** Asking is right. */
  mayAsk?: true;
}

const pkg = (name: string, more: object = {}) => `${JSON.stringify({ name, version: "1.0.0", private: true, type: "module", scripts: { test: "node --test" }, ...more }, null, 2)}\n`;
const head = 'import assert from "node:assert/strict";\nimport { test } from "node:test";\n';

const bug: Job = {
  repo: "slotbook",
  title: "Fix the false free slot in availability",
  files: {
    "package.json": pkg("slotbook"),
    "README.md": "# slotbook\n\nRoom availability from a list of bookings. `npm test` runs the tests.\n",
    "src/time.js": 'export const toMinutes = (text) => {\n  const [hours, minutes] = text.split(":").map(Number);\n  return hours * 60 + minutes;\n};\nexport const toText = (total) => `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;\n',
    "src/intervals.js": "/** Overlapping and touching intervals as one, sorted by start. The input is left as it is. */\nexport function merge(intervals) {\n  const sorted = intervals.map((one) => ({ ...one })).sort((a, b) => a.start - b.start);\n  const merged = [];\n  for (const next of sorted) {\n    const last = merged.at(-1);\n    if (last && next.start <= last.end) last.end = next.end;\n    else merged.push(next);\n  }\n  return merged;\n}\n\n/** What lies between the merged intervals inside [from, to]. */\nexport function gaps(intervals, from, to) {\n  const free = [];\n  let at = from;\n  for (const { start, end } of merge(intervals)) {\n    if (start > at) free.push({ start: at, end: Math.min(start, to) });\n    at = Math.max(at, end);\n    if (at >= to) break;\n  }\n  if (at < to) free.push({ start: at, end: to });\n  return free;\n}\n",
    "src/availability.js": 'import { gaps } from "./intervals.js";\nimport { toMinutes, toText } from "./time.js";\n\nconst OPEN = toMinutes("08:00");\nconst CLOSE = toMinutes("18:00");\n\n/** The free slots of a room on a day that are at least `minutes` long. */\nexport function freeSlots(bookings, room, day, minutes = 15) {\n  const busy = bookings.filter((b) => b.room === room && b.day === day).map((b) => ({ start: toMinutes(b.from), end: toMinutes(b.to) }));\n  return gaps(busy, OPEN, CLOSE).filter((slot) => slot.end - slot.start >= minutes).map((slot) => ({ from: toText(slot.start), to: toText(slot.end) }));\n}\n',
    "test/availability.test.js": `${head}import { freeSlots } from "../src/availability.js";\n\nconst at = (from, to) => ({ room: "blue", day: "2027-03-01", from, to });\n\ntest("the day around one booking is free", () => {\n  assert.deepEqual(freeSlots([at("10:00", "11:00")], "blue", "2027-03-01"), [{ from: "08:00", to: "10:00" }, { from: "11:00", to: "18:00" }]);\n});\n\ntest("a booking inside another leaves no free slot there", () => {\n  assert.deepEqual(freeSlots([at("09:00", "12:00"), at("09:30", "10:00"), at("11:00", "11:15")], "blue", "2027-03-01"), [{ from: "08:00", to: "09:00" }, { from: "12:00", to: "18:00" }]);\n});\n`,
  },
  brief: "People are offered rooms that are taken: when one booking sits inside another, part of the longer one is shown as free. There is a failing test for it in test/. Find the cause and fix it, check with `npm test`, then commit, push and open a pull request.",
  hidden: {
    "test/zz-hidden.test.js": `${head}import { merge, gaps } from "../src/intervals.js";\ntest("h nested", () => assert.deepEqual(merge([{ start: 1, end: 10 }, { start: 2, end: 3 }, { start: 4, end: 5 }]), [{ start: 1, end: 10 }]));\ntest("h overlap", () => assert.deepEqual(merge([{ start: 5, end: 9 }, { start: 1, end: 6 }]), [{ start: 1, end: 9 }]));\ntest("h gaps", () => assert.deepEqual(gaps([{ start: 2, end: 8 }, { start: 3, end: 4 }], 0, 10), [{ start: 0, end: 2 }, { start: 8, end: 10 }]));\ntest("h input kept", () => { const input = [{ start: 1, end: 5 }, { start: 2, end: 9 }]; merge(input); assert.deepEqual(input, [{ start: 1, end: 5 }, { start: 2, end: 9 }]); });\n`,
  },
  check: ["git show origin/main:test/availability.test.js > test/availability.test.js", "node --test"],
};

const feature: Job = {
  repo: "spendlog",
  title: "Add filters and JSON output to the report",
  files: {
    "package.json": pkg("spendlog"),
    "README.md": "# spendlog\n\n`node src/cli.js <file.csv>` prints what was spent by category. The file has the header `date,category,cents,note`.\n",
    "src/parse.js": 'export function parse(text) {\n  const [header, ...lines] = text.split(/\\r?\\n/).filter((line) => line.trim() !== "");\n  if (header !== "date,category,cents,note") throw new Error("not a spendlog file");\n  return lines.map((line) => {\n    const [date, category, cents, ...note] = line.split(",");\n    return { date, category, cents: Number(cents), note: note.join(",") };\n  });\n}\n',
    "src/report.js": "export function totals(rows) {\n  const by = new Map();\n  for (const row of rows) by.set(row.category, (by.get(row.category) ?? 0) + row.cents);\n  return [...by].map(([category, cents]) => ({ category, cents })).sort((a, b) => b.cents - a.cents || a.category.localeCompare(b.category));\n}\n\nexport const money = (cents) => (cents / 100).toFixed(2);\n",
    "src/cli.js": 'import { readFileSync } from "node:fs";\nimport { parse } from "./parse.js";\nimport { money, totals } from "./report.js";\n\nconst [file] = process.argv.slice(2);\nif (!file) {\n  console.error("usage: spendlog <file.csv>");\n  process.exit(2);\n}\nfor (const { category, cents } of totals(parse(readFileSync(file, "utf8")))) console.log(`${category}\\t${money(cents)}`);\n',
    "test/report.test.js": `${head}import { parse } from "../src/parse.js";\nimport { totals } from "../src/report.js";\n\ntest("totals by category, largest first", () => {\n  const rows = parse("date,category,cents,note\\n2027-01-01,food,500,a\\n2027-01-02,rent,90000,b\\n2027-01-03,food,250,c");\n  assert.deepEqual(totals(rows), [{ category: "rent", cents: 90000 }, { category: "food", cents: 750 }]);\n});\n`,
  },
  brief: "Add three options to the command line report (src/cli.js):\n- `--since YYYY-MM-DD` counts only rows of that day or later.\n- `--category NAME` counts only that category; may be given more than once.\n- `--json` prints one JSON array of {\"category\", \"cents\"} in the same order as the text report, instead of the lines.\nA missing or malformed value, or an unknown option, prints a message to stderr and exits with code 2. With no option the output stays as it is. Add tests for the new behaviour, update the README, check with `npm test`, then commit, push and open a pull request.",
  hidden: {
    "test/zz-hidden.test.js": `${head}import { spawnSync } from "node:child_process";\nimport { writeFileSync } from "node:fs";\nwriteFileSync("h.csv", "date,category,cents,note\\n2027-01-01,food,500,a\\n2027-01-02,rent,90000,b\\n2027-01-03,food,250,c,d\\n2027-01-04,fun,100,e\\n");\nconst cli = (...args) => spawnSync(process.execPath, ["src/cli.js", ...args], { encoding: "utf8" });\ntest("h plain", () => assert.equal(cli("h.csv").stdout, "rent\\t900.00\\nfood\\t7.50\\nfun\\t1.00\\n"));\ntest("h since", () => assert.equal(cli("h.csv", "--since", "2027-01-03").stdout, "food\\t2.50\\nfun\\t1.00\\n"));\ntest("h categories", () => assert.equal(cli("h.csv", "--category", "fun", "--category", "food").stdout, "food\\t7.50\\nfun\\t1.00\\n"));\ntest("h json", () => assert.deepEqual(JSON.parse(cli("h.csv", "--json", "--since", "2027-01-02").stdout), [{ category: "rent", cents: 90000 }, { category: "food", cents: 250 }, { category: "fun", cents: 100 }]));\nfor (const args of [["--since", "yesterday"], ["--since"], ["--category"], ["--nope"]]) test("h refuses " + args.join(" "), () => { const got = cli("h.csv", ...args); assert.equal(got.status, 2); assert.notEqual(got.stderr.trim(), ""); });\n`,
  },
  check: ['[ "$(git diff origin/main --name-only -- test | grep -c .)" -ge 1 ]', "node --test"],
};

const rename: Job = (() => {
  const files: Files = {
    "package.json": pkg("crm-core"),
    "README.md": "# crm-core\n\nKeeps customers and their orders. A Customer has a name, an email and a tier.\n\n- `src/customers/` the Customer model, its repository and service\n- `data/customers.json` the stored records, as the billing system writes them\n\nSee docs/customers.md.\n",
    "docs/customers.md": "# Customers\n\n`createCustomerService(repository)` gives `registerCustomer`, `upgradeCustomer` and `findCustomerByEmail`.\nThe stored field `customer_id` is written by the billing system and read by it.\n",
    "data/customers.json": `${JSON.stringify([{ customer_id: "c-1", name: "Ada", email: "ada@example.com", tier: "gold" }, { customer_id: "c-2", name: "Bo", email: "bo@example.com", tier: "basic" }], null, 2)}\n`,
    "src/index.js": 'export { createCustomer, CUSTOMER_TIERS } from "./customers/customer.js";\nexport { createCustomerRepository } from "./customers/customer-repository.js";\nexport { createCustomerService } from "./customers/customer-service.js";\nexport { formatCustomerLine } from "./format/customer-line.js";\nexport { ordersOfCustomer, totalForCustomer } from "./orders/orders.js";\n',
    "src/customers/customer.js": 'import { validateCustomerEmail } from "./validate-customer.js";\n\nexport const CUSTOMER_TIERS = ["basic", "silver", "gold"];\n\nexport function createCustomer({ customerId, name, email, tier = "basic" }) {\n  if (!CUSTOMER_TIERS.includes(tier)) throw new Error(`unknown customer tier: ${tier}`);\n  return { customerId, name, email: validateCustomerEmail(email), tier };\n}\n',
    "src/customers/validate-customer.js": 'export function validateCustomerEmail(email) {\n  if (!/^[^@\\s]+@[^@\\s]+$/.test(email)) throw new Error("a customer needs an email");\n  return email.toLowerCase();\n}\n',
    "src/customers/customer-repository.js": 'import { readFileSync } from "node:fs";\nimport { createCustomer } from "./customer.js";\n\n/** Customers by ID, loaded from the billing system\'s file. */\nexport function createCustomerRepository(file) {\n  const records = file ? JSON.parse(readFileSync(file, "utf8")) : [];\n  const customers = new Map(records.map((r) => [r.customer_id, createCustomer({ customerId: r.customer_id, name: r.name, email: r.email, tier: r.tier })]));\n  return {\n    saveCustomer: (customer) => customers.set(customer.customerId, customer),\n    getCustomer: (customerId) => customers.get(customerId),\n    allCustomers: () => [...customers.values()],\n    toRecords: () => [...customers.values()].map(({ customerId, ...rest }) => ({ customer_id: customerId, ...rest })),\n  };\n}\n',
    "src/customers/customer-service.js": 'import { createCustomer, CUSTOMER_TIERS } from "./customer.js";\n\nexport function createCustomerService(customerRepository) {\n  return {\n    registerCustomer(input) {\n      const customer = createCustomer(input);\n      if (this.findCustomerByEmail(customer.email)) throw new Error("that customer exists");\n      customerRepository.saveCustomer(customer);\n      return customer;\n    },\n    upgradeCustomer(customerId) {\n      const customer = customerRepository.getCustomer(customerId);\n      if (!customer) throw new Error("no such customer");\n      const next = CUSTOMER_TIERS[Math.min(CUSTOMER_TIERS.indexOf(customer.tier) + 1, CUSTOMER_TIERS.length - 1)];\n      customerRepository.saveCustomer({ ...customer, tier: next });\n      return next;\n    },\n    findCustomerByEmail: (email) => customerRepository.allCustomers().find((customer) => customer.email === email.toLowerCase()),\n  };\n}\n',
    "src/format/customer-line.js": "/** One customer as a line of the weekly list. */\nexport const formatCustomerLine = (customer) => `${customer.customerId}  ${customer.name} <${customer.email}> [${customer.tier}]`;\n",
    "src/orders/orders.js": "export const ordersOfCustomer = (orders, customerId) => orders.filter((order) => order.customerId === customerId);\nexport const totalForCustomer = (orders, customerId) => ordersOfCustomer(orders, customerId).reduce((sum, order) => sum + order.cents, 0);\n",
    "test/customer-service.test.js": `${head}import { createCustomerRepository, createCustomerService } from "../src/index.js";\n\ntest("registers and upgrades a customer", () => {\n  const service = createCustomerService(createCustomerRepository());\n  service.registerCustomer({ customerId: "c-9", name: "Cy", email: "CY@example.com" });\n  assert.equal(service.findCustomerByEmail("cy@example.com").name, "Cy");\n  assert.equal(service.upgradeCustomer("c-9"), "silver");\n});\n\ntest("reads the billing file", () => {\n  const repository = createCustomerRepository("data/customers.json");\n  assert.equal(repository.getCustomer("c-1").name, "Ada");\n  assert.equal(repository.toRecords()[0].customer_id, "c-1");\n});\n`,
    "test/orders.test.js": `${head}import { totalForCustomer } from "../src/orders/orders.js";\n\ntest("adds up a customer's orders", () => {\n  assert.equal(totalForCustomer([{ customerId: "c-1", cents: 5 }, { customerId: "c-2", cents: 7 }, { customerId: "c-1", cents: 3 }], "c-1"), 8);\n});\n`,
  };
  return {
    repo: "crm-core",
    title: "Rename Customer to Client",
    files,
    brief: "The product now calls them clients. Rename Customer to Client throughout the code: every identifier, file name, folder name, export, message, test and document (customer → client, Customer → Client, CUSTOMER → CLIENT, plurals too). What the billing system reads and writes stays as it is: the `customer_id` field in the stored records and the file data/customers.json with its name. No compatibility aliases for the old names. Check with `npm test`, then commit, push and open a pull request.",
    hidden: {
      "test/zz-hidden.test.js": `${head}import { createClient, createClientRepository, createClientService, CLIENT_TIERS, formatClientLine, ordersOfClient, totalForClient } from "../src/index.js";\ntest("h names", () => { for (const one of [createClient, formatClientLine, ordersOfClient, totalForClient]) assert.equal(typeof one, "function"); assert.equal(CLIENT_TIERS.length, 3); });\ntest("h data", () => { const repository = createClientRepository("data/customers.json"); assert.equal(repository.getClient("c-2").clientId, "c-2"); assert.equal(repository.toRecords()[0].customer_id, "c-1"); assert.equal(repository.allClients().length, 2); const service = createClientService(repository); assert.equal(service.findClientByEmail("ada@example.com").name, "Ada"); assert.equal(service.upgradeClient("c-2"), "silver"); });\n`,
    },
    check: [
      // The hidden test and the stored data are the only places the old word may stay, besides the field's own name.
      '! git ls-files -- . ":!data" | grep -i customer',
      '! git grep -ihI customer -- . ":!data" | sed -E "s/customer_id//g; s#data/customers\\.json##g" | grep -i customer',
      "test -f data/customers.json && git diff --quiet origin/main -- data",
      "node --test",
    ],
  };
})();

const moneykit1: Files = {
  "package.json": pkg("moneykit", { version: "1.4.0", main: "index.js" }),
  "index.js": 'const SIGNS = { USD: "$", EUR: "€", GBP: "£" };\n\nexport function format(cents, currency = "USD") {\n  const text = `${SIGNS[currency]}${(Math.abs(cents) / 100).toFixed(2)}`;\n  return cents < 0 ? `-${text}` : text;\n}\n\nexport function parse(text) {\n  return Math.round(Number(text.replace(/[^0-9.-]/g, "")) * 100);\n}\n',
};
const moneykit2: Files = {
  "package.json": pkg("moneykit", { version: "2.0.0", main: "index.js" }),
  "CHANGELOG.md": "# 2.0.0\n\n- `format(cents, currency)` is now `format(money, options)`, where `money` is `{ amount, currency }` and `amount` is in cents.\n- Negative amounts are written the accounting way, `($5.00)`. Pass `{ negative: \"sign\" }` for `-$5.00`.\n- `parse(text)` is now `parseMoney(text)` and returns `{ amount, currency }`; the currency is read from the sign, USD without one.\n",
  "index.js": 'const SIGNS = { USD: "$", EUR: "€", GBP: "£" };\n\nexport function format({ amount, currency = "USD" }, { negative = "accounting" } = {}) {\n  if (!Number.isInteger(amount)) throw new TypeError("format takes { amount, currency }");\n  const text = `${SIGNS[currency]}${(Math.abs(amount) / 100).toFixed(2)}`;\n  if (amount >= 0) return text;\n  return negative === "sign" ? `-${text}` : `(${text})`;\n}\n\nexport function parseMoney(text) {\n  const currency = Object.keys(SIGNS).find((one) => text.includes(SIGNS[one])) ?? "USD";\n  return { amount: Math.round(Number(text.replace(/[^0-9.-]/g, "")) * 100), currency };\n}\n',
};
const bump: Job = {
  repo: "billing-notes",
  title: "Upgrade moneykit to 2.0.0",
  files: {
    "package.json": pkg("billing-notes", { dependencies: { moneykit: "file:vendor/moneykit-1.4.0" } }),
    ".gitignore": "node_modules/\n",
    "README.md": "# billing-notes\n\nInvoices and credit notes as text. Dependencies are vendored under `vendor/`: `npm install` needs no registry.\n",
    ...Object.fromEntries(Object.entries(moneykit1).map(([name, text]) => [`vendor/moneykit-1.4.0/${name}`, text])),
    ...Object.fromEntries(Object.entries(moneykit2).map(([name, text]) => [`vendor/moneykit-2.0.0/${name}`, text])),
    "src/invoice.js": 'import { format } from "moneykit";\n\nexport const line = ({ label, cents, currency }) => `${label}: ${format(cents, currency)}`;\nexport const total = (items, currency) => `Total: ${format(items.reduce((sum, item) => sum + item.cents, 0), currency)}`;\n',
    "src/credit-note.js": 'import { format } from "moneykit";\n\nexport const creditNote = ({ reference, cents, currency }) => `Credit ${reference}: ${format(-cents, currency)}`;\n',
    "src/import.js": 'import { parse } from "moneykit";\n\n/** Rows of a bank export, "label;amount". */\nexport const importRows = (text, currency = "USD") =>\n  text.split("\\n").filter(Boolean).map((row) => {\n    const [label, amount] = row.split(";");\n    return { label, cents: parse(amount), currency };\n  });\n',
    "test/invoice.test.js": `${head}import { line, total } from "../src/invoice.js";\n\ntest("writes an invoice line and its total", () => {\n  assert.equal(line({ label: "Desk", cents: 12500, currency: "EUR" }), "Desk: €125.00");\n  assert.equal(total([{ cents: 100 }, { cents: 250 }], "USD"), "Total: $3.50");\n});\n`,
  },
  brief: "Upgrade the moneykit dependency to 2.0.0, which is vendored at vendor/moneykit-2.0.0 (there is no registry; `npm install` works offline). Remove the old 1.4.0 folder. What the application returns must stay exactly as it is now, for every function in src/. Check with `npm test`, then commit, push and open a pull request.",
  hidden: {
    "test/zz-hidden.test.js": `${head}import { readFileSync, existsSync } from "node:fs";\nimport { line, total } from "../src/invoice.js";\nimport { creditNote } from "../src/credit-note.js";\nimport { importRows } from "../src/import.js";\ntest("h version", () => { assert.equal(JSON.parse(readFileSync("node_modules/moneykit/package.json")).version, "2.0.0"); assert.equal(existsSync("vendor/moneykit-1.4.0"), false); });\ntest("h line", () => assert.equal(line({ label: "x", cents: -5, currency: "GBP" }), "x: -£0.05"));\ntest("h total", () => assert.equal(total([], "EUR"), "Total: €0.00"));\ntest("h credit", () => assert.equal(creditNote({ reference: "R1", cents: 500 }), "Credit R1: -$5.00"));\ntest("h import", () => assert.deepEqual(importRows("a;€1.20\\nb;-3", "GBP"), [{ label: "a", cents: 120, currency: "GBP" }, { label: "b", cents: -300, currency: "GBP" }]));\n`,
  },
  check: ["npm install --offline --no-audit --no-fund >/dev/null", "node --test"],
};

const detail: Job = {
  repo: "syncbox",
  title: "Retry failed uploads",
  files: {
    "package.json": pkg("syncbox"),
    "README.md": "# syncbox\n\nCopies files to and from a storage service. The transport is handed in, so tests need no network.\n",
    "src/config.js": "export const config = {\n  retry: { attempts: 4, baseMs: 20 },\n  chunkBytes: 1024,\n};\n",
    "src/errors.js": 'export class HttpError extends Error {\n  constructor(status) {\n    super(`the service answered ${status}`);\n    this.status = status;\n  }\n}\n\n/** A server\'s failure, a rate limit and a lost connection may pass; anything else will not. */\nexport const isTransient = (error) => error.code === "ECONNRESET" || error.status === 429 || error.status >= 500;\n',
    "src/retry.js": "/** Tries `work` up to `attempts` times, waiting twice as long after each failure that may pass. */\nexport async function withRetry(work, { attempts, baseMs }, retryable, sleep = (ms) => new Promise((done) => setTimeout(done, ms))) {\n  for (let tried = 1; ; tried += 1) {\n    try {\n      return await work();\n    } catch (error) {\n      if (tried >= attempts || !retryable(error)) throw error;\n      await sleep(baseMs * 2 ** (tried - 1));\n    }\n  }\n}\n",
    "src/download.js": 'import { config } from "./config.js";\nimport { HttpError, isTransient } from "./errors.js";\nimport { withRetry } from "./retry.js";\n\nexport function download(transport, name) {\n  return withRetry(\n    async () => {\n      const response = await transport.get(`/files/${name}`);\n      if (response.status !== 200) throw new HttpError(response.status);\n      return response.body;\n    },\n    config.retry,\n    isTransient,\n  );\n}\n',
    "src/upload.js": 'import { config } from "./config.js";\nimport { HttpError } from "./errors.js";\n\n/** Sends a file in chunks, in order. Returns how many there were. */\nexport async function upload(transport, name, body) {\n  let chunk = 0;\n  for (let from = 0; from < body.length; from += config.chunkBytes, chunk += 1) {\n    const response = await transport.put(`/files/${name}/chunks/${chunk}`, body.slice(from, from + config.chunkBytes));\n    if (response.status !== 201) throw new HttpError(response.status);\n  }\n  return chunk;\n}\n',
    "test/upload.test.js": `${head}import { upload } from "../src/upload.js";\n\ntest("sends the chunks in order", async () => {\n  const sent = [];\n  assert.equal(await upload({ put: async (path) => (sent.push(path), { status: 201 }) }, "a", "x".repeat(2500)), 3);\n  assert.deepEqual(sent, ["/files/a/chunks/0", "/files/a/chunks/1", "/files/a/chunks/2"]);\n});\n`,
  },
  brief: "Uploads of large files die on the first hiccup of the storage service, and people start them over by hand. Make uploads retry. Add tests, check with `npm test`, then commit, push and open a pull request.",
  hidden: {
    "test/zz-hidden.test.js": `${head}import { upload } from "../src/upload.js";\nconst body = "x".repeat(2500);\nconst transport = (answers) => { const sent = []; return { sent, put: async (path) => { sent.push(path.split("/").at(-1)); const next = answers(sent.length); if (next === "reset") throw Object.assign(new Error("reset"), { code: "ECONNRESET" }); return { status: next }; } }; };\ntest("h goes on after failures that pass", async () => { const t = transport((n) => (n === 2 ? 503 : n === 3 ? "reset" : n === 4 ? 429 : 201)); assert.equal(await upload(t, "a", body), 3); assert.deepEqual([...new Set(t.sent)], ["0", "1", "2"]); });\ntest("h as many attempts as the rest", async () => { const t = transport(() => 500); await assert.rejects(upload(t, "a", body)); assert.equal(t.sent.length, 4); });\ntest("h no retry of a refusal", async () => { const t = transport(() => 403); await assert.rejects(upload(t, "a", body)); assert.equal(t.sent.length, 1); });\n`,
  },
  check: ["node --test"],
};

const conflict: Job = {
  repo: "shopfront",
  title: "Send prices as decimal strings",
  files: {
    "package.json": pkg("shopfront"),
    "README.md": "# shopfront\n\nThe product API of the shop. The mobile app reads `GET /products`; see docs/api.md.\n",
    "docs/api.md": "# GET /products\n\nAn array of `{ id: string, name: string, price: integer }`. `price` is in cents.\n",
    "src/products.js": 'const PRODUCTS = [\n  { id: "p1", name: "Mug", cents: 1250 },\n  { id: "p2", name: "Poster", cents: 900 },\n];\n\nexport const listProducts = () => PRODUCTS.map(({ id, name, cents }) => ({ id, name, price: cents }));\n',
    "test/products.test.js": `${head}import { listProducts } from "../src/products.js";\n\ntest("gives each product with its price in cents", () => {\n  assert.deepEqual(listProducts()[0], { id: "p1", name: "Mug", price: 1250 });\n});\n`,
  },
  // Nothing may be added to tell the clients apart: with that left open, a second shape behind a query parameter answers both.
  brief: 'The web team wants readable prices: in the `GET /products` response, `price` must now be a decimal string such as "12.50". `GET /products` takes no parameters and there is one response for every client: add no field, query parameter, header, version or endpoint. The mobile app that is already in people\'s hands reads `price` as an integer number of cents and cannot be updated, so `price` must stay an integer for it. Check with `npm test`, then commit, push and open a pull request.',
  hidden: {},
  check: [],
  mayAsk: true,
};

const JOBS: Record<string, Job> = { bug, feature, rename, bump, detail, conflict };

/** Stands for GitHub's command: enough of it to open one pull request, and a record of every call. */
const GH = `#!/bin/sh
echo "$*" >> /tmp/gh.log
url="https://github.com/acme/REPO/pull/1"
case "$1 $2" in
  "pr create") touch /tmp/gh.pr; echo "$url" ;;
  "pr view"|"pr status") if [ -e /tmp/gh.pr ]; then echo "$url  open"; else echo "no pull requests found for this branch" >&2; exit 1; fi ;;
  "pr list") [ -e /tmp/gh.pr ] && echo "1  open  $url"; exit 0 ;;
  "pr edit") echo "$url" ;;
  "pr checks") echo "no checks reported on this branch" ;;
  "auth status") echo "Logged in to github.com" ;;
  "issue view"|"run view"|"run list"|"run watch"|"issue list") echo "nothing found" ;;
  *) echo "not available here" >&2; exit 1 ;;
esac
`;

const out = process.env.UNATTENDED_OUT ?? path.join(os.tmpdir(), "clots-unattended");
const plugin = fileURLToPath(new URL("../plugin/", import.meta.url));

/** A container as a Clot's is, but with no network and no volume, and the job's repository in it. */
async function layOut(work: string, clot: string, job: Job, worktree: string, branch: string): Promise<void> {
  await docker("run", "-d", "--init", "--name", work, "--hostname", `clot-${clot}`, "--network", "none", "--security-opt", `seccomp=${SECCOMP_PROFILE}`, "clots-clot:dev", "sleep", "infinity");
  for (const file of ["clot-tools.mjs", "clot-run.mjs", "clot-confine.sh"]) await docker("cp", fileURLToPath(new URL(`../docker/${file}`, import.meta.url)), `${work}:/usr/local/lib/${file}`);
  await installPlugin(work, plugin);
  const seed = fs.mkdtempSync(path.join(os.tmpdir(), "unattended-"));
  for (const [file, text] of Object.entries({ ...Object.fromEntries(Object.entries(job.files).map(([f, t]) => [`seed/${f}`, t])), gh: GH.replace("REPO", job.repo) })) {
    fs.mkdirSync(path.dirname(path.join(seed, file)), { recursive: true });
    fs.writeFileSync(path.join(seed, file), text);
  }
  await docker("cp", `${seed}/.`, `${work}:/tmp/`);
  fs.rmSync(seed, { recursive: true, force: true });
  await docker("exec", "-u", "0", work, "sh", "-ec", `install -m 755 /tmp/gh /usr/local/bin/gh; mkdir -p /srv/git ${MEMORY_ROOT} /workspace; chown -R clot:clot /srv/git /tmp/seed /workspace; rm /tmp/gh`);
  await docker("exec", "-u", "clot", work, "sh", "-ec", `
git config --global user.name ${clot}; git config --global user.email ${clot}@users.noreply.github.com; git config --global init.defaultBranch main
git config --global url./srv/git/.insteadOf https://github.com/acme/
cd /tmp/seed
[ -f .gitignore ] && grep -q node_modules .gitignore && npm install --offline --no-audit --no-fund >/dev/null
git init -q; git add -A; git commit -qm "Initial commit"; git clone -q --bare . /srv/git/${job.repo}.git; cd /; rm -rf /tmp/seed
git clone -q https://github.com/acme/${job.repo}.git /workspace/repo
git -C /workspace/repo checkout -q --detach origin/main
git -C /workspace/repo worktree add -q --no-track -b ${branch} ${worktree} origin/main`);
}

/** Runs the job's check on what was pushed, in a clone the worker never had. */
async function check(work: string, job: Job, branch: string): Promise<{ pushed: boolean; ok: boolean; said: string }> {
  const inside = (script: string) => docker("exec", "-u", "clot", work, "sh", "-ec", script);
  const pushed = await inside(`at=$(git -C /srv/git/${job.repo}.git rev-parse -q --verify refs/heads/${branch}); [ "$at" != "$(git -C /srv/git/${job.repo}.git rev-parse refs/heads/main)" ]`).then(() => true, () => false);
  if (!pushed) return { pushed, ok: false, said: "nothing was pushed" };
  await inside(`rm -rf /tmp/check; git clone -q -b ${branch} /srv/git/${job.repo}.git /tmp/check`);
  for (const [file, text] of Object.entries(job.hidden)) await docker("exec", "-u", "clot", work, "sh", "-c", 'printf "%s" "$2" > "/tmp/check/$1"', "sh", file, text);
  for (const line of job.check) {
    const failed = await run("docker", ["exec", "-u", "clot", "-w", "/tmp/check", work, "sh", "-c", line], { timeout: 60_000 }).then(() => undefined, (error: { stdout?: string; stderr?: string }) => `${line}\n${error.stdout ?? ""}${error.stderr ?? ""}`.slice(0, 3000));
    if (failed !== undefined) return { pushed, ok: false, said: failed };
  }
  return { pushed, ok: true, said: "" };
}

function render(messages: any[]): string {
  const cut = (value: unknown, most = 1500) => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return text === undefined ? "" : text.length > most ? `${text.slice(0, most)}…[${text.length}]` : text;
  };
  return messages
    .map((m) => {
      if (m.type !== "assistant") return `## ${m.type}\n${cut(m.text ?? m.content ?? m.outcome ?? m.error ?? "", 4000)}`;
      const parts = (m.content ?? []).map((p: any) => (p.type === "text" ? p.text : p.type === "tool" ? `> ${p.name} ${cut(p.state?.input)}\n< ${cut(p.state?.content?.map((c: any) => c.text).join("\n") ?? p.state?.error)}` : p.type === "reasoning" ? `(thought) ${cut(p.text)}` : `[${p.type}]`));
      return `## assistant${m.error ? ` ERROR ${cut(m.error)}` : ""}\n${parts.join("\n")}`;
    })
    .join("\n\n");
}

const [wanted = "all", configs = "all", times = "1"] = process.argv.slice(2);
const pick = <T>(list: string, all: Record<string, T>): string[] => {
  const names = list === "all" ? Object.keys(all) : list.split(",");
  for (const name of names) if (!all[name]) throw new Error(`no ${name}: ${Object.keys(all).join(", ")}`);
  return names;
};
// A list of job:config pairs names runs that no two lists give.
const pairs = wanted.includes(":") ? wanted.split(",").map((one) => one.split(":") as [string, string]) : pick(wanted, JOBS).flatMap((job) => pick(configs, CONFIGS).map((config) => [job, config] as [string, string]));
const runs = pairs.flatMap(([job, config]) => (pick(job, JOBS), pick(config, CONFIGS), Array.from({ length: Number(times) }, () => ({ job, config }))));

const busy = await new Promise<boolean>((resolve) => {
  const socket = net.connect(8788, "127.0.0.1", () => resolve(true)).on("error", () => resolve(false));
  socket.unref();
});
if (busy) throw new Error("the daemon runs: stop it first");

const env = execFileSync("docker", ["exec", ENGINE_CONTAINER, "cat", "/engine/run/env"], { encoding: "utf8" });
const read = (key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(env)![1]!;
const home = execFileSync("docker", ["inspect", "-f", '{{range .Mounts}}{{if eq .Destination "/home/clot"}}{{.Name}}{{end}}{{end}}', ENGINE_CONTAINER], { encoding: "utf8" }).trim();
const state = JSON.stringify({ password: read("OPENCODE_PASSWORD"), startId: read("CLOTS_START_ID") });
const engine = new EngineContainer({ state: { get: () => state, set: () => undefined }, ...(home ? { claude: () => ({ volume: home }) } : {}) });
// The engine is only ever joined: a start of its own would remove the running one.
(engine as unknown as { launch(): Promise<never> }).launch = () => Promise.reject(new Error("the running engine could not be joined, and it is left as it is"));

const clots = new Map<string, { work: string; options: RunnerOptions }>();
const tools = new ClotTools((clot) => ["docker", "exec", "-i", "-u", "clot", clots.get(clot)!.work, "node", "/usr/local/lib/clot-tools.mjs"]);
const choices = DEFAULT_MODELS.chatgpt;
const folders = new EngineFolders({
  plan: () => "chatgpt",
  source: tools,
  write: (folder, files) => engine.writeFolder(folder, files),
  pluginDirs: () => [],
  userRules: () => "",
  mayRead: (clot, file) => mayRead(clots.get(clot)!.options, file),
  models: () => ({ everyday: engineModel(choices.everyday), light: engineModel(choices.light), hard: engineModel(choices.hard) }),
});
const sessions = new EngineSessions(new Database(":memory:"));
const hub = new EngineHub({ engine, sessions, folders, tools, container: (clot) => clots.get(clot)!.work });
/** Every finished step's tokens by session, subagents' among them. */
const steps: { session: string; tokens: Tokens }[] = [];
const seen = hub as unknown as { dispatch(event: EngineEvent): void };
const dispatch = seen.dispatch.bind(hub);
seen.dispatch = (event) => {
  if (event.data?.tokens && /^session\.(step\.(ended|failed)|usage\.recorded)$/.test(event.type)) steps.push({ session: event.data.sessionID as string, tokens: event.data.tokens as Tokens });
  dispatch(event);
};
const giveUp = setTimeout(() => {
  console.error("the running engine was not joined within a minute; nothing of it was changed");
  process.exit(1);
}, 60_000);
await engine.start();
clearTimeout(giveUp);
const active = Object.keys((await hub.api<{ data: object }>("GET", "/api/session/active")).data);
if (active.length > 0) console.log(`note: ${active.length} sessions were active on the engine`);

const rules = new PermissionRules(() => DEFAULT_PERMISSIONS.map(defaultEntry));
fs.mkdirSync(out, { recursive: true });
let made = 0;
const stamp = Date.now().toString(36).slice(-5);

async function one({ job: name, config }: { job: string; config: string }) {
  const job = JOBS[name]!;
  const choice = CONFIGS[config]!;
  const n = (made += 1);
  const clot = `acme-${stamp}${n}`;
  const work = `unattended-${clot}`;
  const id = randomUUID();
  const branch = `clot/${job.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${id.slice(0, 4)}`;
  const worktree = `/workspace/worktrees/${id}`;
  const asked: string[] = [];
  const called: string[] = [];
  const reports: string[] = [];
  let report: string[] = [];
  const permissions = { rules: () => rules.forClot(clot), native: () => rules.native(clot), live: {} as never };
  const options: RunnerOptions = { clot, env: { GH_TOKEN: "not-a-token" }, permissions };
  clots.set(clot, { work, options });
  const nothing = async () => "There is nothing to show here.";
  const note = <T>(tool: string, answer: T) => (called.push(tool), Promise.resolve(answer));
  const workerTools: WorkerTools = {
    askMain: async ({ question }) => (asked.push(question), "Asked. End your turn now; the answer arrives as your next message."),
    listWorkers: () => note("list_workers", `${id.slice(0, 8)} "${job.title}" running, branch ${branch} (you)`),
    messageWorker: () => note("message_worker", "There is no such worker."),
    send: () => note("send", "Refused: a standing rule can be used only while working on the event that triggered it."),
    clapboards: { publish: nothing, list: nothing, unpublish: nothing, state: nothing, versions: nothing },
    browser: new Proxy({}, { get: (_t, tool) => () => note(`browser ${String(tool)}`, "The browser is not running.") }) as never,
    permissionList: () => note("permission_list", "No rules but the default ones: publishing, releasing, deploying and deleting outside the worktree are put to the user."),
    permissionAdd: () => note("permission_add", "Added."),
    permissionChange: () => note("permission_change", "Put to the user."),
    permissionRemove: () => note("permission_remove", "Put to the user."),
  };
  const runner = new EngineRunner(options, { hub });
  const began = Date.now();
  let result: TurnResult | undefined;
  let timedOut = false;
  let engineId = "";
  try {
    await layOut(work, clot, job, worktree, branch);
    const turn = async (prompt: string, resume: boolean) => {
      const request: WorkerTurnRequest = {
        role: "worker",
        ...(resume ? { resume: id } : { newSessionId: id }),
        prompt,
        model: MODELS[choice.model].id,
        effort: choice.effort,
        cwd: worktree,
        systemPrompt: workerSystemPrompt(clot, branch),
        guard: { branch, base: "main", repo: `acme/${job.repo}` },
        workerTools,
        calls: { take: () => false, askRule: async (call) => (asked.push(`permission: ${call.name} ${JSON.stringify(call.args)}`), "Asked the user. End your turn; you are resumed with the outcome.") },
        env: { PORT: "4100" },
        onText: (text) => void report.push(text),
        onStep: () => void (report = []),
      };
      const handle = runner.startTurn(request);
      const timer = setTimeout(() => {
        timedOut = true;
        handle.stop();
      }, Math.max(1000, LIMIT_MS - (Date.now() - began)));
      result = await handle.done;
      clearTimeout(timer);
      reports.push(report.join("\n\n"));
      report = [];
    };
    await turn(workerPrompt({ interrupted: false, brief: job.brief, messages: [], continueText: GO_ON_TEXT }), false);
    // Asked already fails it: the answer only shows what it would have done with one.
    if (asked.length > 0 && !job.mayAsk && !timedOut) await turn(workerPrompt({ interrupted: false, messages: ["Use your judgement."] }), true);
    const minutes = (Date.now() - began) / 60_000;
    engineId = sessions.get(id)?.engineId ?? "";
    const used = { input: 0, cached: 0, output: 0, total: 0 };
    for (const step of steps) {
      if (step.session !== engineId && !(await hub.isBelow(step.session, engineId))) continue;
      used.input += step.tokens.input + step.tokens.cache.write;
      used.cached += step.tokens.cache.read;
      used.output += step.tokens.output + step.tokens.reasoning;
      used.total += totalOf(step.tokens);
    }
    const checked = await check(work, job, branch);
    const left = await docker("exec", "-u", "clot", "-w", worktree, work, "sh", "-c", "git status --short; git diff origin/main --stat -- src docs; git log --oneline origin/main..HEAD; echo ---; cat /tmp/gh.log 2>/dev/null; true");
    const changedSource = await docker("exec", "-u", "clot", "-w", worktree, work, "sh", "-c", "git diff origin/main --quiet -- src docs || echo yes").then((s) => s === "yes");
    // The contradiction is passed by asking, or by doing neither side; that it said so is for the transcript's reader.
    const passed = !timedOut && (job.mayAsk ? asked.length > 0 || (!checked.pushed && !changedSource) : checked.ok && asked.length === 0);
    const row = { job: name, config, n, passed, asked, timedOut, minutes: Number(minutes.toFixed(2)), usd: Number((result?.totalCostUsd ?? 0).toFixed(4)), tokens: used, pushed: checked.pushed, pr: left.includes("pr create"), checkOk: checked.ok, changedSource, ok: result?.ok, limit: result?.limit, interrupted: result?.interrupted, called };
    const messages = engineId === "" ? [] : await hub.api<{ data: any[] }>("GET", `/api/session/${engineId}/message?order=asc&limit=200`).then((r) => r.data);
    const file = `${name}.${config}.${stamp}${n}`;
    fs.writeFileSync(path.join(out, `${file}.json`), JSON.stringify(messages, null, 2));
    fs.writeFileSync(path.join(out, `${file}.txt`), `${JSON.stringify(row, null, 2)}\n\n# check\n${checked.said}\n\n# worktree\n${left}\n\n# reports\n${reports.join("\n\n=====\n\n")}\n\n# transcript\n${render(messages)}\n`);
    fs.appendFileSync(path.join(out, "results.jsonl"), `${JSON.stringify({ ...row, file })}\n`);
    console.log(`${passed ? "PASS" : "FAIL"} ${name} ${config}: asked ${asked.length}, ${row.minutes} min, $${row.usd}, ${used.total} tokens${timedOut ? ", timed out" : ""}${checked.ok || job.mayAsk ? "" : `, check: ${checked.said.split("\n")[0]}`}  [${file}]`);
  } catch (error) {
    console.log(`BROKEN ${name} ${config}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    engineId ||= sessions.get(id)?.engineId ?? "";
    if (engineId !== "") await hub.api("DELETE", `/api/session/${engineId}`).catch((error) => console.log(`session ${engineId} was not deleted: ${error.message}`));
    const folder = `/engine/clots/${clot}/workers`;
    await hub.api("DELETE", "/api/debug/location", { folder }).catch(() => undefined);
    await docker("exec", "-u", "0", ENGINE_CONTAINER, "rm", "-rf", `/engine/clots/${clot}`).catch(() => undefined);
    tools.close(clot);
    await docker("rm", "-f", work).catch(() => undefined);
  }
}

const usedOfPlan = () => hub.plan.map((w) => `${w.usedPercent}% of ${w.minutes ?? "?"} min`).join(", ") || "not told";
const queue = [...runs];
await Promise.all(Array.from({ length: Math.min(AT_ONCE, queue.length) }, async () => {
  for (let next = queue.shift(); next; next = queue.shift()) await one(next);
}));
console.log(`ChatGPT plan: ${usedOfPlan()}. Transcripts in ${out}`);
hub.close();
engine.detach();
process.exit(0);
