/** A link target a widget may open: https, http, mailto, or a Clapboard address. Anything else (`javascript:`, `data:`) is no link. */
export function safeHref(href: string): string | undefined {
  const h = href.trim();
  if (/^(https?:\/\/|mailto:)/i.test(h)) return h;
  if (/^\/c\/[^\s/][^\s]*$/.test(h)) return h;
  return undefined;
}
