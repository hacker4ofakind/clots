/** The zones the onboarding chat offers when the browser's is not the user's. */

export interface ZoneItem {
  value: string;
  /** "New York (America/New_York)": the city first, so typing it finds the row. */
  label: string;
}

function labelOf(zone: string): string {
  const city = zone.slice(zone.lastIndexOf("/") + 1).replaceAll("_", " ");
  return city === zone ? zone : `${city} (${zone})`;
}

/**
 * Every zone the platform lists, in IANA order (which groups them by region), with the browser's first. UTC and the browser's zone are
 * added when the list lacks them: a browser can name a zone by an alias, such as Asia/Kolkata for Asia/Calcutta.
 */
export function zoneItems(browserZone?: string): ZoneItem[] {
  const zones = new Set(Intl.supportedValuesOf("timeZone"));
  zones.add("UTC");
  if (browserZone !== undefined) zones.delete(browserZone);
  return [...(browserZone === undefined ? [] : [browserZone]), ...[...zones].sort()].map((value) => ({ value, label: labelOf(value) }));
}
