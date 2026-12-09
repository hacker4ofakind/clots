import { describe, expect, it } from "vitest";
import { rebaseSchedule } from "@/components/clots/settings/schedule";

const days = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
const rows = (patch: Record<string, object> = {}) => days.map((day) => ({ day, on: day !== "sat" && day !== "sun", from: "09:00", to: "17:00", ...patch[day] }));
const schedule = (o: object = {}) => ({ timeZone: "UTC", scarce: rows(), leadIn: rows(), leadInPercent: 50, ...o });

describe("rebaseSchedule", () => {
  it("keeps the edited threshold, takes a changed weekday window and the time zone", () => {
    const before = schedule();
    const form = { ...before, leadInPercent: 70 };
    const next = schedule({ timeZone: "Europe/Paris", scarce: rows({ tue: { from: "10:00" } }) });
    const out = rebaseSchedule(form, before, next);
    expect(out.leadInPercent).toBe(70);
    expect(out.scarce[1]!.from).toBe("10:00");
    expect(out.timeZone).toBe("Europe/Paris");
  });
  it("keeps an edited window on when the file switched it off", () => {
    const before = schedule();
    const form = { ...before, scarce: rows({ mon: { from: "08:00" } }) };
    // A disabled row from the daemon carries placeholder times, so the untouched endpoint must come from the form.
    const next = schedule({ scarce: rows({ mon: { on: false, to: "08:00" }, tue: { on: false } }) });
    const out = rebaseSchedule(form, before, next);
    expect(out.scarce[0]).toMatchObject({ on: true, from: "08:00", to: "17:00" });
    expect(out.scarce[1]!.on).toBe(false);
  });
});
