/** Timing and size constants of the browser, in one place so the manager, control and relay do not import each other for them. */

/** The browser stops after this long with no tool call, nobody watching and no control held. */
export const IDLE_STOP_MS = 10 * 60_000;
/** A tab that closed this shortly before a disconnect is counted as lost to a crash. */
export const LOST_WINDOW_MS = 3_000;
/** A start waiting for a free slot gives up after this long. */
export const SLOT_WAIT_MS = 10 * 60_000;
/** The takeover lapses after this long with no input from the user. */
export const TAKEOVER_LAPSE_MS = 30 * 60_000;
/** The last stream socket closing releases control after this long (survives a reload or a Wi-Fi blip). */
export const NO_SOCKET_RELEASE_MS = 2 * 60_000;
/** The pane closing (explicitly) releases control after this long without a stream socket. */
export const PANE_CLOSE_RELEASE_MS = 30_000;
/** Backoff after a failed start: the next start is refused until these have passed, 5 s, 30 s, then 2 min. */
export const START_BACKOFF_MS = [5_000, 30_000, 120_000];
/** State events are coalesced over this window. */
export const STATE_DEBOUNCE_MS = 100;
/** A phone frame of a tab is captured at most this often. */
export const FRAME_MIN_INTERVAL_MS = 2_000;
/** Most tabs one owner may have open. */
export const MAX_TABS_PER_OWNER = 5;
/** The launcher gives up after this long (the script itself gives up at 30 s). */
export const LAUNCHER_TIMEOUT_MS = 45_000;
/** The relay pings each hop this often, and drops a socket that misses two pongs. */
export const PING_MS = 20_000;
