"use client";

import { useEffect, useState } from "react";
import type { HighlighterGeneric } from "shiki";
import { cn } from "@/lib/utils";

type Highlighter = HighlighterGeneric<string, string>;
let highlighter: Promise<Highlighter> | undefined;

/**
 * One highlighter for the page, built the first time a code block is drawn. It uses Shiki's JavaScript regex engine, not
 * the WebAssembly one, which the page's content security policy would refuse; a language is loaded when first asked for.
 */
function load(): Promise<Highlighter> {
  highlighter ??= (async () => {
    const [{ createHighlighter }, { createJavaScriptRegexEngine }] = await Promise.all([import("shiki/bundle/web"), import("shiki/engine/javascript")]);
    return (await createHighlighter({ themes: ["github-light-high-contrast", "github-dark"], langs: [], engine: createJavaScriptRegexEngine() })) as unknown as Highlighter;
  })();
  return highlighter;
}

export async function highlight(code: string, lang: string): Promise<string | undefined> {
  const h = await load();
  const { bundledLanguages } = await import("shiki/bundle/web");
  const name = lang in bundledLanguages ? lang : undefined;
  if (name === undefined) return undefined;
  await h.loadLanguage(name as never);
  return h.codeToHtml(code, { lang: name, themes: { light: "github-light-high-contrast", dark: "github-dark" }, defaultColor: false });
}

/** A code block, plain at first (so the text is there at once) and highlighted when Shiki is ready. */
export function ClCode({ code, lang, diff, className }: { code: string; lang?: string; diff?: boolean; className?: string }) {
  // The highlighted markup with what it was made from: markup for other code or another language is not shown.
  const [done, setDone] = useState<{ code: string; language: string; html: string | undefined }>();
  const language = diff ? "diff" : (lang ?? "").toLowerCase();
  const html = done?.code === code && done.language === language ? done.html : undefined;
  useEffect(() => {
    let alive = true;
    if (language !== "") {
      highlight(code, language)
        .then((h) => alive && setDone({ code, language, html: h }))
        .catch(() => undefined);
    }
    return () => {
      alive = false;
    };
  }, [code, language]);
  const box = cn("max-w-full overflow-x-auto rounded-control bg-muted p-3 font-mono text-code leading-5 [&_pre]:m-0 [&_pre]:bg-transparent!", className);
  return html ? (
    <div data-cl="Code" className={box} dangerouslySetInnerHTML={{ __html: html }} />
  ) : (
    <pre data-cl="Code" className={cn(box, "whitespace-pre")}>
      <code>{code}</code>
    </pre>
  );
}
