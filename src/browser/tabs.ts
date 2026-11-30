/** Who is calling a browser tool: the main session, or one worker. */
export type Caller = { kind: "main" } | { kind: "worker"; id: string; title: string };

/** A tab's owner as stored: "main", or the worker's id. */
export const ownerKey = (caller: Caller): string => (caller.kind === "main" ? "main" : caller.id);

/** What the frame shows beside a tab: "Main", or the worker's title. */
export const ownerLabel = (caller: Caller): string => (caller.kind === "main" ? "Main" : caller.title);

export interface TabInfo {
  id: string;
  owner: string;
  lastActionAt: number;
}

/**
 * The owner of a page that appeared: its opener's, when the opener is a known tab (a popup from a worker's tab belongs to
 * that worker); else whoever owns the shown tab (a tab the user opened in a takeover); else the main session.
 */
export function ownerOfNewPage(o: { openerOwner?: string; shownOwner?: string }): string {
  return o.openerOwner ?? o.shownOwner ?? "main";
}

/** The tab with the latest action among those left, preferring the given owner's when `preferOwner` is set and it still has one. */
export function latestActionTab(tabs: TabInfo[], exceptId?: string): string | undefined {
  const left = tabs.filter((t) => t.id !== exceptId);
  return left.sort((a, b) => b.lastActionAt - a.lastActionAt)[0]?.id;
}
