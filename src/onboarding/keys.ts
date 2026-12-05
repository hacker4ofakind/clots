import type { OnboardingKeyName, OnboardingStatus } from "@clots/ui-api-schemas";
import type { ConfigStore } from "../config-store.js";
import type { LiveEnv } from "../live-env.js";
import type { ComposioApi } from "../composio/api.js";
import { checkGithubToken } from "./github-token.js";

/**
 * The two account keys, written from the setup chat's key cards and from Settings, Integrations, Keys. A GitHub token is in force at
 * once. A Composio key is wired when the daemon starts, so saving another one restarts the daemon once nothing runs, or says to
 * restart it by hand. Neither is ever put in a message or a log.
 */

/** Composio as this daemon has it. */
export interface ComposioSetup {
  /** The key Composio was wired with when this process started; undefined when it is not wired. */
  key: string | undefined;
  /** Whether the daemon is started again after it exits (it runs as a systemd service). */
  automatic: boolean;
  /** One read-only call with a key; why Composio did not take it, or undefined. */
  check(key: string): Promise<string | undefined>;
  /** Restarts once no turn, worker or build runs. False when it gave up waiting, or was called off. */
  restart(cancelled: () => boolean): Promise<boolean>;
}

/** What a saved Composio key that is not in force waits for. */
export interface PendingRestart {
  restart: NonNullable<OnboardingStatus["restart"]>;
  /** The Clot being built, which the restart waits for. */
  waitingFor?: string;
}

/** One read-only call with a key. Why it is not taken, in words for the card; undefined when Composio takes it. */
export async function checkComposioKey(key: string, apiFor: (key: string) => Pick<ComposioApi, "toolkitInfo">): Promise<string | undefined> {
  try {
    await apiFor(key).toolkitInfo("github");
    return undefined;
  } catch (error) {
    const { message, cause } = error as { message?: unknown; cause?: { message?: unknown } };
    return /\b401\b|unauthori[sz]ed|invalid api key/i.test(`${String(message)} ${String(cause?.message)}`) ? "Composio didn't accept this key." : "Composio could not be reached. Check the internet connection.";
  }
}

export interface KeyDeps {
  config: Pick<ConfigStore, "setOnboardingKey">;
  liveEnv: Pick<LiveEnv, "get">;
  composio: ComposioSetup;
  /** A Clot that is being built, if one is. */
  building: () => string | undefined;
  /** A new GitHub token is in `.env`: what already runs takes it. `login` is the account it reads. */
  onGithubToken: (login: string) => void;
  fetchFn?: typeof fetch;
  log?: (text: string) => void;
}

type Saved<T> = ({ ok: true } & T) | { ok: false; error: string };

export class OnboardingKeys {
  /** The wait for a restart that was asked for and has neither given up nor been called off. */
  private wait: { cancelled: boolean } | undefined;
  /** The restart was called off: the saved key waits for whatever starts the daemon next. */
  private calledOff = false;

  constructor(private d: KeyDeps) {}

  /** Whether the setup chat still has to ask for a Composio key: not wired, and none waiting in `.env` for a restart. */
  composioWanted(): boolean {
    return this.d.composio.key === undefined && !this.d.liveEnv.get("COMPOSIO_API_KEY");
  }

  /** What the restart that puts a saved Composio key in force waits for; undefined when no key waits for one. */
  pendingRestart(): PendingRestart | undefined {
    const saved = this.d.liveEnv.get("COMPOSIO_API_KEY");
    if (!saved || saved === this.d.composio.key) return undefined;
    const building = this.calledOff ? undefined : this.d.building();
    if (building !== undefined) return { restart: "waiting-build", waitingFor: building };
    // "gave-up" is also what a daemon nothing would start again says: restart it by hand.
    return { restart: this.wait ? "pending" : "gave-up" };
  }

  /** "Skip restart": the key stays saved, and the restart that was coming is not made. */
  cancelRestart(): void {
    if (this.wait) this.wait.cancelled = true;
    this.wait = undefined;
    this.calledOff = true;
  }

  private write(name: OnboardingKeyName, value: string): Saved<object> {
    return this.d.config.setOnboardingKey(name, value);
  }

  async setGithubToken(value: string): Promise<Saved<{ login: string }>> {
    const token = value.trim();
    const checked = await checkGithubToken({ token, ...(this.d.fetchFn ? { fetchFn: this.d.fetchFn } : {}) });
    if (!checked.ok) return { ok: false, error: checked.message };
    const written = this.write("CLOT_GITHUB_TOKEN", token);
    if (!written.ok) return written;
    this.d.onGithubToken(checked.login);
    return { ok: true, login: checked.login };
  }

  /** `restart` is absent when the key is the one already in force. */
  async setComposioKey(value: string): Promise<Saved<{ restart?: "auto" | "manual" }>> {
    const key = value.trim();
    if (key !== "" && !/[\r\n]/.test(key)) {
      // Asked before it is written: a wrong key would stop Composio at the next start.
      const problem = await this.d.composio.check(key);
      if (problem !== undefined) return { ok: false, error: problem };
    }
    const written = this.write("COMPOSIO_API_KEY", key);
    if (!written.ok) return written;
    if (key === this.d.composio.key) return { ok: true };
    this.calledOff = false;
    if (!this.d.composio.automatic) return { ok: true, restart: "manual" };
    // One wait is enough: the daemon that starts reads whatever key is in `.env` then.
    if (this.wait) return { ok: true, restart: "auto" };
    const wait = { cancelled: false };
    this.wait = wait;
    void this.d.composio
      .restart(() => wait.cancelled)
      .catch((error) => {
        (this.d.log ?? console.error)(`[onboarding] the restart for Composio failed: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      })
      .then((restarted) => {
        if (!restarted && this.wait === wait) this.wait = undefined;
      });
    return { ok: true, restart: "auto" };
  }
}
