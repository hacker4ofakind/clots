/** The Clot's screen: Xvnc runs at this size and noVNC never resizes it. */
export const SCREEN = { width: 1280, height: 800 } as const;

export interface Size {
  width: number;
  height: number;
}

/** Where the screen sits in the pane when it fills it (cover): its scale, size and the offset of its top left corner, which is negative where the overflow is cropped. */
export interface CoverLayout {
  scale: number;
  width: number;
  height: number;
  left: number;
  top: number;
}

/**
 * The screen scaled to cover the pane: the smaller side fits exactly and the other overflows, cropped evenly on both sides, so widening
 * the pane shows more of the screen. noVNC's own `scaleViewport` only fits, so the stream gives noVNC a container of exactly this size
 * (it scales its canvas to fill it) and clips that container to the pane. noVNC then maps pointer positions from the canvas's own box,
 * so they stay in the full screen's coordinates.
 */
export function coverLayout(pane: Size, screen: Size = SCREEN): CoverLayout {
  if (pane.width <= 0 || pane.height <= 0) return { scale: 0, width: 0, height: 0, left: 0, top: 0 };
  const scale = Math.max(pane.width / screen.width, pane.height / screen.height);
  const width = screen.width * scale;
  const height = screen.height * scale;
  return { scale, width, height, left: (pane.width - width) / 2, top: (pane.height - height) / 2 };
}

/** The point on the Clot's screen under a point of the pane (both in pixels from their own top left), as noVNC reads it; rounded as VNC sends whole pixels. */
export function screenPoint(point: { x: number; y: number }, layout: CoverLayout): { x: number; y: number } {
  if (layout.scale === 0) return { x: 0, y: 0 };
  return { x: Math.round((point.x - layout.left) / layout.scale), y: Math.round((point.y - layout.top) / layout.scale) };
}

const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 15_000;
/** How long the stream waits before opening again: 1 s, doubling to 15 s. */
export function reconnectDelay(attempt: number): number {
  return Math.min(FIRST_RETRY_MS * 2 ** attempt, MAX_RETRY_MS);
}

/** A page hidden this long closes its stream (the daemon counts only live sockets as watching); it opens again when the page is shown. */
export const HIDDEN_CLOSE_MS = 60_000;
/** Real input is reported to the daemon at most this often (it restarts the 30-minute lapse). */
export const INPUT_REPORT_MS = 10_000;
