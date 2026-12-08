import { describe, expect, it } from "vitest";
import { coverLayout, reconnectDelay, screenPoint, SCREEN } from "@/components/browser/stream-math";

describe("coverLayout", () => {
  it("fits the height and crops the sides of a tall, narrow pane evenly", () => {
    const l = coverLayout({ width: 480, height: 740 });
    expect(l.scale).toBeCloseTo(740 / 800);
    expect(l.height).toBeCloseTo(740);
    expect(l.width).toBeCloseTo(1280 * (740 / 800));
    expect(l.top).toBeCloseTo(0);
    expect(l.left).toBeCloseTo((480 - l.width) / 2);
    expect(l.left).toBeLessThan(0);
  });

  it("fits the width and crops the top and bottom of a wide, short pane", () => {
    const l = coverLayout({ width: 1600, height: 500 });
    expect(l.scale).toBeCloseTo(1.25);
    expect(l.left).toBeCloseTo(0);
    expect(l.top).toBeCloseTo((500 - 1000) / 2);
  });

  it("shows more of the screen as the pane widens, and all of it at the screen's own shape", () => {
    const shown = (w: number) => w / coverLayout({ width: w, height: 600 }).scale;
    expect(shown(800)).toBeGreaterThan(shown(480));
    const exact = coverLayout({ width: 640, height: 400 });
    expect(exact).toMatchObject({ scale: 0.5, left: 0, top: 0 });
  });

  it("is empty for a pane with no size yet", () => {
    expect(coverLayout({ width: 0, height: 700 }).scale).toBe(0);
  });
});

describe("screenPoint", () => {
  it("maps the pane's centre to the screen's centre whatever the crop", () => {
    for (const pane of [{ width: 480, height: 740 }, { width: 1600, height: 500 }, { width: 900, height: 900 }]) {
      const p = screenPoint({ x: pane.width / 2, y: pane.height / 2 }, coverLayout(pane));
      expect(p).toEqual({ x: SCREEN.width / 2, y: SCREEN.height / 2 });
    }
  });

  it("maps the pane's corners to the visible part's corners in full-screen coordinates", () => {
    const layout = coverLayout({ width: 480, height: 740 });
    const topLeft = screenPoint({ x: 0, y: 0 }, layout);
    const bottomRight = screenPoint({ x: 480, y: 740 }, layout);
    expect(topLeft.y).toBe(0);
    expect(bottomRight.y).toBe(800);
    expect(topLeft.x).toBeGreaterThan(0);
    expect(bottomRight.x).toBeLessThan(1280);
    expect(topLeft.x + (1280 - bottomRight.x)).toBeLessThanOrEqual(2 * topLeft.x + 1);
  });
});

describe("reconnectDelay", () => {
  it("doubles from a second to a cap", () => {
    expect([0, 1, 2, 3, 4, 5, 9].map(reconnectDelay)).toEqual([1000, 2000, 4000, 8000, 15000, 15000, 15000]);
  });
});
