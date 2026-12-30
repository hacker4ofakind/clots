import { createHash } from "node:crypto";
import { RemoteError, type Checks, type CommitFacts, type FileWrite, type ProjectRemote, type Pull, type RemoteFailure, type RepoFacts } from "../../src/improvements/project/github.js";
import { blobOid } from "../../src/improvements/project/resources.js";
import type { TreeEntry, Visibility } from "../../src/improvements/project/types.js";

/**
 * GitHub as the coordinator sees it, held in memory: branches, commits with whole trees and pull requests, with a log of
 * what was asked, faults before or after an effect, and what people outside do meanwhile. For tests and the fake daemon.
 */

type Files = Map<string, { mode: string; text: string }>;
export type RemoteOp = "repo" | "head" | "commit" | "tree" | "blob" | "contains" | "openPulls" | "pull" | "pullsOf" | "direct" | "checks" | "createBranch" | "commitOn" | "openPull";
const WRITES: RemoteOp[] = ["createBranch", "commitOn", "openPull"];

export class FakeGithub implements ProjectRemote {
  writesLinks = false;
  commits = new Map<string, { parents: string[]; files: Files; message: string }>();
  branches = new Map<string, string>();
  pulls: Pull[] = [];
  /** Everything asked, in order; `text` never appears in it. */
  log: { op: RemoteOp; detail: string }[] = [];
  facts: RepoFacts;
  directState: { state: "allowed" | "blocked" | "unknown"; why: string } = { state: "allowed", why: "" };
  /** What someone else does in the moment before a pull request opens. */
  beforeOpen?: (branch: string) => void;
  check: Checks = { state: "passed", failed: 0 };
  private faults: { op: RemoteOp; when: "before" | "after"; error: RemoteError }[] = [];
  private gates = new Map<RemoteOp, Promise<void>>();
  private count = 0;

  constructor(files: Record<string, string> = {}, o: { id?: string; slug?: string; visibility?: Visibility } = {}) {
    this.facts = { id: o.id ?? "101", slug: o.slug ?? "octo/widgets", visibility: o.visibility ?? "public", defaultBranch: "main", archived: false, canPush: true, actor: { id: "7", login: "clots-dot-dev" } };
    const first = this.make([], new Map(Object.entries(files).map(([path, text]) => [path, { mode: "100644", text }])), "first");
    this.branches.set("main", first);
  }

  private make(parents: string[], files: Files, message: string): string {
    const sha = createHash("sha1").update(`${this.facts.id}:${(this.count += 1)}`).digest("hex");
    this.commits.set(sha, { parents, files, message });
    return sha;
  }

  // ---- what people do

  /** A commit by someone else, on top of a branch. Null takes a file away. */
  push(branch: string, changes: Record<string, string | null | { mode: string; text: string }>, message = "someone's work"): string {
    const at = this.branches.get(branch) ?? this.branches.get(this.facts.defaultBranch)!;
    const files: Files = new Map(this.commits.get(at)!.files);
    for (const [path, value] of Object.entries(changes)) {
      if (value === null) files.delete(path);
      else files.set(path, typeof value === "string" ? { mode: files.get(path)?.mode ?? "100644", text: value } : value);
    }
    const sha = this.make([at], files, message);
    this.move(branch, sha);
    return sha;
  }

  /** Points a branch somewhere, as a push or a forced one does. */
  move(branch: string, sha: string): void {
    this.branches.set(branch, sha);
    for (const p of this.pulls) if (p.state === "open" && p.branch === branch) p.headSha = sha;
  }

  open(o: Partial<Pull> & { branch: string }): Pull {
    if (!this.branches.has(o.branch)) this.push(o.branch, { [`src/${o.branch.replace(/\W/g, "-")}.ts`]: "export {};\n" });
    const number = this.pulls.length + 1;
    const pull: Pull = { number, title: `Work ${number}`, url: `https://github.com/${this.facts.slug}/pull/${number}`, state: "open", merged: false, draft: false, headRepo: this.facts.slug, base: "main", headSha: this.branches.get(o.branch)!, ...o };
    this.pulls.push(pull);
    return pull;
  }

  close(number: number): void {
    this.pulls.find((p) => p.number === number)!.state = "closed";
  }

  /** Squash-merges: one new commit on the base with what the branch changed since they parted. */
  merge(number: number): void {
    const p = this.pulls.find((one) => one.number === number)!;
    const head = this.commits.get(this.branches.get(p.branch)!)!;
    const base = this.commits.get(this.branches.get(p.base)!)!;
    const root = this.commits.get(this.ancestor(p.branch, p.base))!;
    const changes: Record<string, { mode: string; text: string } | null> = {};
    for (const [path, f] of head.files) if (root.files.get(path)?.text !== f.text) changes[path] = f;
    for (const path of root.files.keys()) if (!head.files.has(path) && base.files.has(path)) changes[path] = null;
    this.push(p.base, changes, p.title);
    p.state = "closed";
    p.merged = true;
  }

  /** What GitHub's "Update branch" does: a merge of the base into the branch. `extra` is a change smuggled in with it. */
  update(number: number, extra: Record<string, string> = {}): void {
    const p = this.pulls.find((one) => one.number === number)!;
    const [ours, theirs] = [this.branches.get(p.branch)!, this.branches.get(p.base)!];
    const root = this.commits.get(this.ancestor(p.branch, p.base))!.files;
    const files: Files = new Map(this.commits.get(theirs)!.files);
    for (const [path, f] of this.commits.get(ours)!.files) if (root.get(path)?.text !== f.text) files.set(path, f);
    for (const path of root.keys()) if (!this.commits.get(ours)!.files.has(path)) files.delete(path);
    for (const [path, text] of Object.entries(extra)) files.set(path, { mode: "100644", text });
    this.move(p.branch, this.make([ours, theirs], files, "Merge branch"));
  }

  private history(sha: string): string[] {
    const out: string[] = [];
    for (let at: string | undefined = sha; at !== undefined; at = this.commits.get(at)!.parents[0]) out.push(at);
    return out;
  }

  private ancestor(a: string, b: string): string {
    const known = new Set(this.history(this.branches.get(b)!));
    return this.history(this.branches.get(a)!).find((sha) => known.has(sha))!;
  }

  // ---- what a test looks at and breaks

  text(branch: string, path: string): string | undefined {
    return this.commits.get(this.branches.get(branch) ?? "")?.files.get(path)?.text;
  }

  writes(): string[] {
    return this.log.filter((l) => WRITES.includes(l.op)).map((l) => `${l.op} ${l.detail}`);
  }

  /** The next call of `op` fails: before anything happened, or after it did, with the answer lost. */
  fail(op: RemoteOp, when: "before" | "after" = "before", kind: RemoteFailure = when === "after" ? "ambiguous" : WRITES.includes(op) ? "ambiguous" : "unreachable", retryAt?: number): void {
    this.faults.push({ op, when, error: new RemoteError(kind, "scripted", retryAt) });
  }

  /** Holds every call of `op` until the function returned is called. */
  hold(op: RemoteOp): () => void {
    let release!: () => void;
    this.gates.set(op, new Promise<void>((resolve) => (release = resolve)));
    return () => {
      this.gates.delete(op);
      release();
    };
  }

  private async call<T>(op: RemoteOp, detail: string, run: () => T): Promise<T> {
    this.log.push({ op, detail });
    await this.gates.get(op);
    const take = (when: "before" | "after") => {
      const at = this.faults.findIndex((f) => f.op === op && f.when === when);
      if (at >= 0) throw this.faults.splice(at, 1)[0]!.error;
    };
    take("before");
    const result = run();
    take("after");
    return result;
  }

  private need(slug: string): void {
    if (slug !== this.facts.slug) throw new RemoteError("moved", "GitHub answered with a redirect");
  }

  // ---- ProjectRemote

  repo(slug: string) {
    return this.call("repo", slug, () => (this.need(slug), { ...this.facts, actor: { ...this.facts.actor } }));
  }

  head(slug: string, branch: string) {
    return this.call("head", branch, () => (this.need(slug), this.branches.get(branch) ?? null));
  }

  commit(slug: string, sha: string) {
    return this.call("commit", sha.slice(0, 7), (): CommitFacts => {
      this.need(slug);
      const c = this.commits.get(sha);
      if (!c) throw new RemoteError("refused", "GitHub answered 404");
      return { sha, parents: c.parents, message: c.message };
    });
  }

  tree(slug: string, sha: string) {
    return this.call("tree", sha.slice(0, 7), () => {
      this.need(slug);
      const out = new Map<string, TreeEntry>();
      for (const [path, f] of this.commits.get(sha)!.files) {
        const parts = path.split("/");
        for (let i = 1; i < parts.length; i += 1) {
          const folder = parts.slice(0, i).join("/");
          if (!out.has(folder)) out.set(folder, { path: folder, mode: "040000", type: "tree", oid: blobOid(folder), size: 0 });
        }
        out.set(path, { path, mode: f.mode, type: f.mode === "160000" ? "commit" : "blob", oid: blobOid(f.text), size: Buffer.byteLength(f.text) });
      }
      return out;
    });
  }

  blob(slug: string, oid: string, maxBytes: number) {
    return this.call("blob", oid.slice(0, 7), (): Uint8Array => {
      this.need(slug);
      for (const c of this.commits.values()) {
        for (const f of c.files.values()) {
          if (blobOid(f.text) !== oid) continue;
          if (Buffer.byteLength(f.text) > maxBytes) throw new RemoteError("incomplete", "the file is too large to be read here");
          return Buffer.from(f.text);
        }
      }
      throw new RemoteError("refused", "GitHub answered 404");
    });
  }

  contains(slug: string, branch: string, sha: string) {
    return this.call("contains", branch, () => (this.need(slug), this.branches.has(branch) && this.history(this.branches.get(branch)!).includes(sha)));
  }

  openPulls(slug: string, base: string) {
    return this.call("openPulls", base, () => (this.need(slug), this.pulls.filter((p) => p.state === "open" && p.base === base).map((p) => ({ ...p }))));
  }

  pull(slug: string, number: number) {
    return this.call("pull", String(number), () => {
      this.need(slug);
      const p = this.pulls.find((one) => one.number === number);
      if (!p) throw new RemoteError("refused", "GitHub answered 404");
      return { ...p };
    });
  }

  pullsOf(slug: string, branch: string) {
    return this.call("pullsOf", branch, () => (this.need(slug), this.pulls.filter((p) => p.branch === branch && p.headRepo === slug).map((p) => ({ ...p }))));
  }

  direct(_slug: string, branch: string) {
    return this.call("direct", branch, () => ({ ...this.directState }));
  }

  checks(_slug: string, sha: string) {
    return this.call("checks", sha.slice(0, 7), () => ({ ...this.check }));
  }

  createBranch(slug: string, branch: string, sha: string) {
    return this.call("createBranch", branch, () => {
      this.need(slug);
      if (this.branches.has(branch)) return "exists" as const;
      this.branches.set(branch, sha);
      return "created" as const;
    });
  }

  commitOn(slug: string, o: { branch: string; expected: string; headline: string; body: string; files: FileWrite[] }) {
    return this.call("commitOn", `${o.branch}: ${o.files.map((f) => `${f.text === null ? "-" : "+"}${f.path}`).join(" ")}`, () => {
      this.need(slug);
      if (this.branches.get(o.branch) !== o.expected) throw new RemoteError("stale", "the branch moved");
      return this.push(o.branch, Object.fromEntries(o.files.map((f) => [f.path, f.text === null ? null : { mode: f.mode!, text: f.text }])), `${o.headline}\n\n${o.body}`);
    });
  }

  openPull(slug: string, o: { branch: string; base: string; title: string; body: string }) {
    return this.call("openPull", `${o.branch} into ${o.base}`, () => {
      this.need(slug);
      this.beforeOpen?.(o.branch);
      if (this.pulls.some((p) => p.state === "open" && p.branch === o.branch && p.base === o.base)) throw new RemoteError("ambiguous", "exists");
      return { ...this.open({ branch: o.branch, base: o.base, title: o.title }) };
    });
  }
}
