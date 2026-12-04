/**
 * Restarting the daemon, which only means something where it is started again after it exits (the systemd service's
 * `Restart=always`): once nothing runs that an exit would cut off.
 */
export interface RestartDeps {
  /** Whether a turn, a worker or a Clot's build is running. */
  busy: () => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  exit?: () => void;
}

const GIVE_UP_MS = 30 * 60_000;
const LOOK_MS = 2000;
const SAY_MS = 1000;

/** Waits until nothing runs, then does `beforeExit` and exits. False when something still ran after half an hour. */
export async function restartWhenIdle(d: RestartDeps, beforeExit?: () => Promise<unknown>): Promise<boolean> {
  const now = d.now ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const give = now() + GIVE_UP_MS;
  const idle = async (): Promise<boolean> => {
    while (d.busy()) {
      if (now() > give) return false;
      await sleep(LOOK_MS);
    }
    return true;
  };
  if (!(await idle())) return false;
  await beforeExit?.();
  // A moment for what was just said to reach the user. What started meanwhile is waited for too.
  await sleep(SAY_MS);
  if (!(await idle())) return false;
  // The service starts the daemon again after a few seconds.
  (d.exit ?? (() => process.exit(0)))();
  return true;
}
