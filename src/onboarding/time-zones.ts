/** The time zones as the onboarding chat names them: by the city alone. What is stored stays the IANA ID. */

export interface ZoneItem {
  value: string;
  /** "New York", so typing the city finds the row. */
  label: string;
}

const spaced = (part: string) => part.replaceAll("_", " ");
const cityOf = (zone: string) => spaced(zone.slice(zone.lastIndexOf("/") + 1));

/** Each zone's name among these: its city, and where two have one city, the region too ("Louisville (America, Kentucky)"). */
export function zoneNames(zones: Iterable<string>): Map<string, string> {
  const all = [...new Set(zones)];
  const count = new Map<string, number>();
  for (const zone of all) count.set(cityOf(zone), (count.get(cityOf(zone)) ?? 0) + 1);
  return new Map(all.map((zone) => [zone, count.get(cityOf(zone)) === 1 || !zone.includes("/") ? cityOf(zone) : `${cityOf(zone)} (${zone.split("/").slice(0, -1).map(spaced).join(", ")})`]));
}

/** Every zone the platform lists, with UTC and `also`: a browser can name a zone by an alias, such as Asia/Kolkata for Asia/Calcutta. */
const listed = (also?: string): Set<string> => new Set([...Intl.supportedValuesOf("timeZone"), "UTC", ...(also === undefined ? [] : [also])]);

/** What a zone is called where the chat speaks of it. */
export const zoneName = (zone: string): string => zoneNames(listed(zone)).get(zone)!;

/** The zones to choose from, the browser's first and the rest by their names. */
export function zoneItems(browserZone?: string): ZoneItem[] {
  const items = [...zoneNames(listed(browserZone))].map(([value, label]) => ({ value, label }));
  return items.sort((a, b) => Number(b.value === browserZone) - Number(a.value === browserZone) || a.label.localeCompare(b.label, "en"));
}
