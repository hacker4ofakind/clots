import type { OnboardingKeyName, OnboardingStatus } from "@clots/ui-api-schemas";
import type { ConfigStore } from "../config-store.js";
import type { LiveEnv } from "../live-env.js";
import type { ComposioApi } from "../composio/api.js";
import { checkGithubToken } from "./github-token.js";

/**
 * The two keys the setup chat writes. A GitHub token is in force at once. A Composio key is wired when the daemon starts, so saving
 * one restarts the daemon once nothing runs, or says to restart it by hand. Neither is ever put in a message or a log.
 */

/** Composio as this daemon has it. */
export interface ComposioSetup {
  /** Composio is wired in this process. */
  wired: boolean;
  /** Whether the daemon is started again after it exits (it runs as a systemd service). */
  automatic: boolean;
  /** One read-only call with a key; why Composio did not take it, or undefined. */
  check(key: string): Promise<string | undefined>;
  /** Restarts once no turn, worker or build runs. False when it gave up waiting. */
  restart(): Promise<boolean>;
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
  /** Whether any Clot is being built. */
  building: () => boolean;
  /** A new GitHub token is in `.env`: what already runs takes it. */
  onGithubToken: () => void;
  fetchFn?: typeof fetch;
  log?: (text: string) => void;
}

type Saved<T> = ({ ok: true } & T) | { ok: false; error: string };

export class OnboardingKeys {
  /** A restart was asked for and has not given up. */
  private restarting = false;

  constructor(private d: KeyDeps) {}

  /** Whether a Composio key is still to be given: not wired, and none waiting in `.env` for a restart. */
  composioWanted(): boolean {
    return !this.d.composio.wired && !this.d.liveEnv.get("COMPOSIO_API_KEY");
  }

  /** What the restart that wires a saved Composio key waits for; undefined when no key waits for one. */
  restartState(): OnboardingStatus["restart"] {
    if (this.d.composio.wired || !this.d.liveEnv.get("COMPOSIO_API_KEY")) return undefined;
    if (this.d.building()) return "waiting-build";
    // "gave-up" is also what a daemon nothing would start again says: restart it by hand.
    return this.restarting ? "pending" : "gave-up";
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
    this.d.onGithubToken();
    return { ok: true, login: checked.login };
  }

  async setComposioKey(value: string): Promise<Saved<{ restart: "auto" | "manual" }>> {
    const key = value.trim();
    if (key !== "" && !/[\r\n]/.test(key)) {
      // Asked before it is written: a wrong key could afterwards only be changed on the server, since Settings protects it.
      const problem = await this.d.composio.check(key);
      if (problem !== undefined) return { ok: false, error: problem };
    }
    const written = this.write("COMPOSIO_API_KEY", key);
    if (!written.ok) return written;
    if (!this.d.composio.automatic) return { ok: true, restart: "manual" };
    this.restarting = true;
    void this.d.composio
      .restart()
      .catch((error) => {
        (this.d.log ?? console.error)(`[onboarding] the restart for Composio failed: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      })
      .then((restarted) => {
        if (!restarted) this.restarting = false;
      });
    return { ok: true, restart: "auto" };
  }
}
