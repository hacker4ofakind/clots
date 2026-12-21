import { parse } from "yaml";

/**
 * The user's rules, as every Clot's main sessions and workers get them in their system prompt. A Clot's memory is read only
 * when its index line seems relevant; the user's rules apply always, so they are not memories.
 */

const FRONT = /^---[ \t]*\r?\n([\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;

/** A rule's body, and the paths its frontmatter limits it to. */
export function splitRule(text: string): { body: string; paths: string[] } {
  const clean = text.replace(/^﻿/, "");
  const match = FRONT.exec(clean);
  if (!match) return { body: clean, paths: [] };
  let paths: unknown;
  try {
    paths = (parse(match[1] ?? "") as { paths?: unknown } | null)?.paths;
  } catch {
    paths = undefined;
  }
  const list = (Array.isArray(paths) ? paths : typeof paths === "string" ? paths.split(",") : []).filter((p): p is string => typeof p === "string").map((p) => p.trim()).filter(Boolean);
  return { body: clean.slice(match[0].length), paths: list };
}

const order = (a: string, b: string): number => (a === "CLAUDE.md" ? -1 : b === "CLAUDE.md" ? 1 : a < b ? -1 : a > b ? 1 : 0);

export function rulesPrompt(rules: { path: string; text: string }[]): string {
  if (rules.length === 0) return "";
  const sections = [...rules]
    .sort((a, b) => order(a.path, b.path))
    .map((rule) => {
      const { body, paths } = splitRule(rule.text);
      return [`### ${rule.path}`, ...(paths.length > 0 ? [`Only for files matching: ${paths.join(", ")}`] : []), body.replace(/\r\n/g, "\n").trim()].join("\n");
    });
  return ["## The user's rules", "These come from the user's Claude Code setup and apply to all work.", "", sections.join("\n\n")].join("\n");
}
