import { randomBytes } from "node:crypto";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformation, OAuthClientInformationFull, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Store } from "../store.js";

/** How long a login link can be used. */
export const LOGIN_TTL_MS = 10 * 60_000;

const stateKey = (state: string) => `oauth-state:${state}`;

/**
 * The server a login's `state` was made for, once: the state is forgotten when it is read, and
 * one older than ten minutes names nothing.
 */
export function consumeLoginState(store: Store, state: string, now: number): string | undefined {
  const saved = store.getState(stateKey(state));
  if (saved === undefined) return undefined;
  store.deleteState(stateKey(state));
  const { server, at } = JSON.parse(saved) as { server: string; at: number };
  return now - at <= LOGIN_TTL_MS ? server : undefined;
}

/** Forgets everything kept of a server's login: when it is removed, or its URL changes. */
export function forgetOAuth(store: Store, server: string): void {
  for (const what of ["client", "tokens", "verifier", "url"]) store.deleteState(`oauth:${server}:${what}`);
}

/**
 * One MCP server's OAuth login, kept in the daemon's database: the client it registered as, its
 * tokens, and the code verifier of a login in progress (which never leaves the daemon). A login
 * link is handed to `onLink`, for the daemon to post in chat.
 */
export class StoredOAuth implements OAuthClientProvider {
  /** `url` is the server's: a login is kept with the URL it was made for, and dropped when the server of that name has another. */
  constructor(private o: { server: string; url?: string; store: Store; redirectUrl: string; now: () => number; onLink: (url: string) => void }) {}

  private checkUrl(): void {
    if (this.o.url === undefined) return;
    const saved = this.o.store.getState(`oauth:${this.o.server}:url`);
    if (saved !== undefined && saved !== this.o.url) forgetOAuth(this.o.store, this.o.server);
  }

  private read<T>(what: string): T | undefined {
    this.checkUrl();
    const value = this.o.store.getState(`oauth:${this.o.server}:${what}`);
    return value === undefined ? undefined : (JSON.parse(value) as T);
  }

  private write(what: string, value: unknown): void {
    this.checkUrl();
    if (this.o.url !== undefined) this.o.store.setState(`oauth:${this.o.server}:url`, this.o.url);
    this.o.store.setState(`oauth:${this.o.server}:${what}`, JSON.stringify(value));
  }

  get redirectUrl(): string {
    return this.o.redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return { client_name: "Clots", redirect_uris: [this.o.redirectUrl], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  }

  state(): string {
    const state = randomBytes(24).toString("base64url");
    this.o.store.setState(stateKey(state), JSON.stringify({ server: this.o.server, at: this.o.now() }));
    return state;
  }

  clientInformation(): OAuthClientInformation | undefined {
    return this.read<OAuthClientInformation>("client");
  }

  saveClientInformation(info: OAuthClientInformationFull): void {
    this.write("client", info);
  }

  tokens(): OAuthTokens | undefined {
    return this.read<OAuthTokens>("tokens");
  }

  saveTokens(tokens: OAuthTokens): void {
    this.write("tokens", tokens);
  }

  redirectToAuthorization(url: URL): void {
    this.o.onLink(url.toString());
  }

  saveCodeVerifier(verifier: string): void {
    this.write("verifier", verifier);
  }

  codeVerifier(): string {
    const verifier = this.read<string>("verifier");
    if (typeof verifier !== "string") throw new Error("no login is in progress for this server");
    return verifier;
  }

  /** Forgets what the SDK says is no longer good. The daemon keeps no discovery state of its own, so "discovery" forgets nothing. */
  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    if (scope === "discovery") return;
    for (const what of scope === "all" ? ["client", "tokens", "verifier"] : [scope]) this.o.store.deleteState(`oauth:${this.o.server}:${what}`);
  }

  /** Whether the server has given tokens. */
  loggedIn(): boolean {
    return this.tokens() !== undefined;
  }
}
