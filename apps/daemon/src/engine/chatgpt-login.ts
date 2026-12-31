import { randomBytes } from "node:crypto";
import type { ChatGptLoginAttempt } from "@clots/ui-api-schemas";
import { EngineApiError } from "./api.js";

const AT = "/api/integration/openai";
/** The method with a code typed at OpenAI's page: the others send the browser back to an address only the engine can hear. */
const METHOD = "chatgpt-headless";
const PAGE = "https://auth.openai.com/";
const POLL_MS = 2_000;
/** The engine finds its integrations some seconds after its start. */
const FOUND_MS = 20_000;

export const LOGIN_FAILED = "Sign-in didn't finish. Try again.";
export const LOGIN_EXPIRED = "The code ran out. Get a new one.";

export interface ChatGptLoginDeps {
  api<T>(method: string, at: string, body?: unknown): Promise<T>;
  onSignedIn(): void;
  log(line: string): void;
  pollMs?: number;
}

interface Entry {
  attempt: ChatGptLoginAttempt;
  /** The engine's own ID of it, once it has one. */
  engineId?: string;
  timer?: NodeJS.Timeout;
}

const active = (attempt: ChatGptLoginAttempt): boolean => attempt.state === "starting" || attempt.state === "waiting";

/**
 * Signs the engine in to ChatGPT, from the web app: the person types a code at OpenAI's page, and the engine keeps the login. One
 * attempt at a time. The daemon never asks the engine for the login itself, only whether there is one.
 */
export class ChatGptLogin {
  private entry: Entry | undefined;

  constructor(private d: ChatGptLoginDeps) {}

  /** The latest attempt: the running one, or the last that ended. */
  attempt(): ChatGptLoginAttempt | null {
    return this.entry?.attempt ?? null;
  }

  /** The IDs of the logins the engine holds. */
  async connections(): Promise<string[]> {
    for (const end = Date.now() + FOUND_MS; ; await new Promise((resolve) => setTimeout(resolve, 500))) {
      try {
        const { data } = await this.d.api<{ data: { connections: { type: string; id: string }[] } }>("GET", AT);
        return data.connections.filter((one) => one.type === "credential").map((one) => one.id);
      } catch (error) {
        if (!(error instanceof EngineApiError && error.status === 404) || Date.now() > end) throw error;
      }
    }
  }

  /** Starts an attempt, or gives the one already running. */
  start(): ChatGptLoginAttempt {
    if (this.entry && active(this.entry.attempt)) return this.entry.attempt;
    const entry: Entry = { attempt: { id: randomBytes(8).toString("hex"), state: "starting" } };
    this.entry = entry;
    void this.run(entry).catch((error) => {
      this.d.log(`the ChatGPT sign-in failed: ${error instanceof Error ? error.message : String(error)}`);
      this.end(entry, LOGIN_FAILED);
    });
    return entry.attempt;
  }

  private async run(entry: Entry): Promise<void> {
    const before = await this.connections();
    if (this.entry !== entry) return;
    const { data } = await this.d.api<{ data: { attemptID: string; url: string; instructions: string } }>("POST", `${AT}/connect/oauth`, { methodID: METHOD });
    entry.engineId = data.attemptID;
    if (this.entry !== entry) return this.drop(entry);
    const code = /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/.exec(data.instructions)?.[0];
    if (code === undefined || !data.url.startsWith(PAGE)) {
      this.drop(entry);
      throw new Error("OpenAI's answer held no code, or a page of another site");
    }
    entry.attempt = { id: entry.attempt.id, state: "waiting", url: data.url, code };
    this.poll(entry, before);
  }

  private poll(entry: Entry, before: string[]): void {
    entry.timer = setTimeout(async () => {
      try {
        const { data } = await this.d.api<{ data: { status: string } }>("GET", `${AT}/connect/oauth/${entry.engineId}`);
        if (this.entry !== entry || !active(entry.attempt)) return;
        if (data.status === "pending") return this.poll(entry, before);
        if (data.status !== "complete") return this.end(entry, data.status === "expired" ? LOGIN_EXPIRED : LOGIN_FAILED);
        await this.replace(before);
        entry.attempt = { id: entry.attempt.id, state: "done" };
        this.d.onSignedIn();
      } catch (error) {
        // An attempt the engine no longer knows has ended; another failure of the call is tried again.
        if (this.entry !== entry || !active(entry.attempt)) return;
        if (error instanceof EngineApiError && error.status === 404) this.end(entry, LOGIN_FAILED);
        else this.poll(entry, before);
      }
    }, this.d.pollMs ?? POLL_MS);
  }

  /** The new login takes the place of those from before it: a second account must not stay behind, unseen. */
  private async replace(before: string[]): Promise<void> {
    const now = await this.connections().catch(() => []);
    if (!now.some((id) => !before.includes(id))) return;
    for (const id of before) await this.remove(id).catch((error) => this.d.log(`an earlier ChatGPT login could not be removed: ${error instanceof Error ? error.message : String(error)}`));
  }

  private remove(id: string): Promise<unknown> {
    return this.d.api("DELETE", `/api/credential/${id}`);
  }

  private end(entry: Entry, error: string): void {
    clearTimeout(entry.timer);
    entry.attempt = { id: entry.attempt.id, state: "failed", error };
  }

  private drop(entry: Entry): void {
    clearTimeout(entry.timer);
    if (entry.engineId !== undefined) void this.d.api("DELETE", `${AT}/connect/oauth/${entry.engineId}`).catch(() => undefined);
  }

  /** Ends a running attempt and forgets it. The login from before stays. */
  private cancel(): void {
    const { entry } = this;
    if (!entry || !active(entry.attempt)) return;
    this.entry = undefined;
    this.drop(entry);
  }

  /** The engine went away, and a running attempt with it. */
  lost(): void {
    if (this.entry && active(this.entry.attempt)) this.end(this.entry, LOGIN_FAILED);
  }

  /** Removes every ChatGPT login the engine holds. */
  async signOut(): Promise<void> {
    this.cancel();
    for (const id of await this.connections()) await this.remove(id);
  }
}
