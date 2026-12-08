/**
 * Restarting the daemon, which only means something where it is started again after it exits (the systemd service's
 * `Restart=always`): once nothing runs that an exit would cut off.
 */
export interface RestartDeps {
  /** Whether a turn, a worker or a Clot's build is running. */
  busy: () => boolean;
  /** Whether the restart was called off while it waited. */
  cancelled?: () => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  exit?: () => void;
}

const GIVE_UP_MS = 30 * 60_000;
const LOOK_MS = 2000;
const SAY_MS = 1000;

/** Waits until nothing runs, then does `beforeExit` and exits. False when it was called off, or when something still ran after half an hour and nothing had been announced. */
export async function restartWhenIdle(d: RestartDeps, beforeExit?: () => Promise<unknown>): Promise<boolean> {
  const now = d.now ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const give = now() + GIVE_UP_MS;
  while (d.busy()) {
    if (d.cancelled?.() || now() > give) return false;
    await sleep(LOOK_MS);
  }
  await beforeExit?.();
  // A moment for what was just said to reach the user.
  await sleep(SAY_MS);
  // What started meanwhile is waited for. An announced restart is made however long that takes.
  while (d.busy()) {
    if (d.cancelled?.() || (beforeExit === undefined && now() > give)) return false;
    await sleep(LOOK_MS);
  }
  if (d.cancelled?.()) return false;
  // The service starts the daemon again after a few seconds.
  (d.exit ?? (() => process.exit(0)))();
  return true;
}
