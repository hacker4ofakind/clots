import { randomBytes } from "node:crypto";
import type { ChatGptLoginAttempt } from "@clots/ui-api-schemas";
import { EngineApiError } from "./api.js";

const AT = "/api/integration/openai";
/** The method with a code typed at OpenAI's page: the others send the browser back to an address only the engine can hear. */
const METHOD = "chatgpt-headless";
const PAGE = "https://auth.openai.com/";
const POLL_MS = 2_000;
/** A code is good for ten minutes. The engine says when it ran out; this is for when it cannot be asked. */
const CODE_MS = 11 * 60_000;
/** The engine finds its integrations some seconds after its start. */
const FOUND_MS = 20_000;
const TRIES = 4;

export const LOGIN_FAILED = "Sign-in didn't finish. Try again.";
export const LEFT_BEHIND = "Signed in, but the earlier sign-in could not be removed. Sign out, then sign in again.";
export const LOGIN_EXPIRED = "The code ran out. Get a new one.";

export interface ChatGptLoginDeps {
  api<T>(method: string, at: string, body?: unknown): Promise<T>;
  onSignedIn(): void;
  log(line: string): void;
  pollMs?: number;
  codeMs?: number;
}

interface Entry {
  attempt: ChatGptLoginAttempt;
  /** The engine's own ID of it, once it has one. */
  engineId?: string;
  timer?: NodeJS.Timeout;
  until?: number;
  /** Settled once its start is over, whichever way. */
  started?: Promise<void>;
}

/** A sign-in asked for while a sign-out is under way. */
export class SigningOutError extends Error {}

const active = (attempt: ChatGptLoginAttempt): boolean => attempt.state === "starting" || attempt.state === "waiting";

/**
 * Signs the engine in to ChatGPT, from the web app: the person types a code at OpenAI's page, and the engine keeps the login. One
 * attempt at a time. The daemon never asks the engine for the login itself, only whether there is one.
 */
export class ChatGptLogin {
  private entry: Entry | undefined;
  /** The sign-out under way, which every further one joins. */
  private leaving: Promise<void> | undefined;
  /** Attempts of the engine's that are to be ended: until they are, their code still signs in. */
  private stale = new Set<string>();

  constructor(private d: ChatGptLoginDeps) {}

  /** The latest attempt: the running one, or the last that ended. */
  attempt(): ChatGptLoginAttempt | null {
    return this.entry?.attempt ?? null;
  }

  /** The IDs of the ChatGPT logins the engine holds. An OpenAI API key it may hold too is not one of them. */
  async connections(): Promise<string[]> {
    for (const end = Date.now() + FOUND_MS; ; await new Promise((resolve) => setTimeout(resolve, 500))) {
      try {
        const { data } = await this.d.api<{ data: { connections: { type: string; id: string; method?: string }[] } }>("GET", AT);
        return data.connections.filter((one) => one.type === "credential" && one.method === "oauth").map((one) => one.id);
      } catch (error) {
        if (!(error instanceof EngineApiError && error.status === 404) || Date.now() > end) throw error;
      }
    }
  }

  /** Starts an attempt, or gives the one already running. */
  start(): ChatGptLoginAttempt {
    if (this.leaving) throw new SigningOutError();
    if (this.entry && active(this.entry.attempt)) return this.entry.attempt;
    const entry: Entry = { attempt: { id: randomBytes(8).toString("hex"), state: "starting" } };
    this.entry = entry;
    entry.started = this.run(entry).catch((error) => {
      this.d.log(`the ChatGPT sign-in failed: ${error instanceof Error ? error.message : String(error)}`);
      if (this.runs(entry)) this.end(entry, LOGIN_FAILED);
    });
    return entry.attempt;
  }

  /** Whether this attempt is still the one under way: it may have been ended while a call of it was out. */
  private runs(entry: Entry): boolean {
    return this.entry === entry && active(entry.attempt);
  }

  private async run(entry: Entry): Promise<void> {
    const before = await this.connections();
    if (!this.runs(entry)) return;
    const { data } = await this.d.api<{ data: { attemptID: string; url: string; instructions: string } }>("POST", `${AT}/connect/oauth`, { methodID: METHOD });
    entry.engineId = data.attemptID;
    if (!this.runs(entry)) return this.drop(entry);
    const code = /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/.exec(data.instructions)?.[0];
    if (code === undefined || !data.url.startsWith(PAGE)) {
      await this.drop(entry).catch(() => undefined);
      throw new Error("OpenAI's answer held no code, or a page of another site");
    }
    entry.attempt = { id: entry.attempt.id, state: "waiting", url: data.url, code };
    entry.until = Date.now() + (this.d.codeMs ?? CODE_MS);
    this.poll(entry, before);
  }

  private poll(entry: Entry, before: string[]): void {
    entry.timer = setTimeout(async () => {
      if (!this.runs(entry)) return;
      if (Date.now() > entry.until!) {
        this.end(entry, LOGIN_EXPIRED);
        // One that cannot be ended now is ended with the next sign-out or attempt.
        return void this.drop(entry).catch(() => undefined);
      }
      try {
        const { data } = await this.d.api<{ data: { status: string } }>("GET", `${AT}/connect/oauth/${entry.engineId}`);
        if (!this.runs(entry)) return;
        if (data.status === "pending") return this.poll(entry, before);
        if (data.status !== "complete") return this.end(entry, data.status === "expired" ? LOGIN_EXPIRED : LOGIN_FAILED);
        const clean = await this.replace(before);
        // Signed out meanwhile: the sign-out has removed this login too.
        if (!this.runs(entry)) return;
        if (!clean) this.end(entry, LEFT_BEHIND);
        else entry.attempt = { id: entry.attempt.id, state: "done" };
        this.d.onSignedIn();
      } catch (error) {
        // An attempt the engine no longer knows has ended; another failure of the call is tried again.
        if (!this.runs(entry)) return;
        if (error instanceof EngineApiError && error.status === 404) this.end(entry, LOGIN_FAILED);
        else this.poll(entry, before);
      }
    }, this.d.pollMs ?? POLL_MS);
  }

  /** The new login takes the place of those from before it: a second account must not stay behind, unseen. */
  private replace(before: string[]): Promise<boolean> {
    return this.clear((now) => (now.some((id) => !before.includes(id)) ? now.filter((id) => before.includes(id)) : []));
  }

  /** Removes the logins `of` picks, and looks again until none is left. False when some still are after several tries. */
  private async clear(of: (now: string[]) => string[]): Promise<boolean> {
    for (let i = 0; i < TRIES; i += 1) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, this.d.pollMs ?? POLL_MS));
      try {
        const left = of(await this.connections());
        if (left.length === 0) return true;
        for (const id of left) await this.gone(`/api/credential/${id}`);
        if (of(await this.connections()).length === 0) return true;
      } catch (error) {
        this.d.log(`a ChatGPT login could not be removed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return false;
  }

  /** Deletes what is at a path; one that is not there is gone too. */
  private async gone(at: string): Promise<void> {
    await this.d.api("DELETE", at).catch((error) => (error instanceof EngineApiError && error.status === 404 ? undefined : Promise.reject(error)));
  }

  private end(entry: Entry, error: string): void {
    clearTimeout(entry.timer);
    entry.attempt = { id: entry.attempt.id, state: "failed", error };
  }

  private async drop(entry: Entry): Promise<void> {
    clearTimeout(entry.timer);
    if (entry.engineId !== undefined) this.stale.add(entry.engineId);
    for (const id of this.stale) {
      await this.gone(`${AT}/connect/oauth/${id}`);
      this.stale.delete(id);
    }
  }

  /** Ends a running attempt and forgets it. The login from before stays. */
  private async cancel(): Promise<void> {
    const { entry } = this;
    if (!entry || !active(entry.attempt)) {
      // What an earlier try could not end.
      if (this.stale.size > 0) await this.drop({ attempt: { id: "", state: "starting" } });
      return;
    }
    this.entry = undefined;
    // One that is still being started may get its code after this: it ends itself then.
    await entry.started;
    await this.drop(entry);
  }

  /** The engine went away, and a running attempt with it. */
  lost(): void {
    if (this.entry && active(this.entry.attempt)) this.end(this.entry, LOGIN_FAILED);
  }

  /** Ends a running attempt, so that it cannot sign in again behind this, and removes every ChatGPT login the engine holds. */
  signOut(): Promise<void> {
    return (this.leaving ??= this.leave().finally(() => (this.leaving = undefined)));
  }

  /** Whether a sign-out is under way: what is still listed then is on its way out. */
  get signingOut(): boolean {
    return this.leaving !== undefined;
  }

  private async leave(): Promise<void> {
    await this.cancel();
    if (!(await this.clear((now) => now))) throw new Error("some ChatGPT logins are still there");
  }
}
