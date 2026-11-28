import { LintPool } from "../../src/claritee/lint-pool.js";

const pool = new LintPool();
const rules = (d: { rule: string }[]) => d.map((x) => x.rule);
console.log(
  JSON.stringify({
    ok: rules(await pool.lint("Card { Text { hi } }", "inline")),
    broken: rules(await pool.lint("Button primary ghost { Go }", "inline")),
    big: rules(await pool.lint(`Text { ${"a ".repeat(40_000)} }`, "inline")),
  }),
);
pool.close();
