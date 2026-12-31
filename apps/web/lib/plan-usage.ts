import type { UsageWindowView } from "@clots/ui-api-schemas";

const nameOf = (minutes: number | undefined): string => (minutes === undefined ? "" : minutes === 10_080 ? "weekly" : minutes % 1440 === 0 ? `${minutes / 1440}-day` : `${Math.round(minutes / 60)}-hour`);

/** "5-hour usage 23%, weekly 41%"; "" when nothing is known of the plan's use. */
export const usageText = (windows: UsageWindowView[]): string => windows.map((one, i) => `${[nameOf(one.minutes), i === 0 ? "usage" : ""].filter(Boolean).join(" ")} ${Math.round(one.percent)}%`.trim()).join(", ").replace(/^usage/, "Usage");
