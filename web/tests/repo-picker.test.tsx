// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GithubSuggestions } from "@clots/ui-api-schemas";

const api = vi.fn();
vi.mock("@/lib/api-client", () => ({ api: (...args: unknown[]) => api(...args) }));

import { parseRepoField, rankOwners, rankRepos, RepoPicker } from "@/components/clots/repo-picker";

const repo = (name: string, stars: number, extra: object = {}) => ({ name, fullName: `octo/${name}`, stars, private: false, description: null, ...extra });

describe("parseRepoField", () => {
  it("reads an owner still being typed, an owner with the start of a name, and refuses anything else", () => {
    expect(parseRepoField("")).toEqual({ q: "" });
    expect(parseRepoField("oct")).toEqual({ q: "oct" });
    expect(parseRepoField("octo/")).toEqual({ owner: "octo", q: "" });
    expect(parseRepoField("octo/ke.e")).toEqual({ owner: "octo", q: "ke.e" });
    expect(parseRepoField("/x")).toBeUndefined();
    expect(parseRepoField("octo/a/b")).toBeUndefined();
    expect(parseRepoField("https://github.com/o/r")).toBeUndefined();
    expect(parseRepoField("a b")).toBeUndefined();
  });
});

describe("ranking", () => {
  it("puts a repository's most starred first while nothing is typed, and the nearest match first once it is", () => {
    const items = [repo("alpha", 5), repo("wild", 50), repo("widgets", 500), repo("wid", 1)];
    expect(rankRepos(items, "").map((r) => r.item.name)).toEqual(["widgets", "wild", "alpha", "wid"]);
    const typed = rankRepos(items, "wid");
    // Prefixes first (the more starred of the two first), then letters in order; no match, no row.
    expect(typed.map((r) => r.item.name)).toEqual(["widgets", "wid", "wild"]);
    expect(typed[0]!.bold).toEqual([0, 1, 2]);
    expect(typed[2]!.bold).toEqual([0, 1, 3]);
  });

  it("is fuzzy for accounts too, keeping GitHub's order between equals", () => {
    const owners = [{ login: "my-octo", type: "User" as const }, { login: "octo", type: "User" as const }, { login: "ocean", type: "User" as const }, { login: "zed", type: "User" as const }];
    expect(rankOwners(owners, "oc").map((r) => r.item.login)).toEqual(["octo", "ocean", "my-octo"]);
    expect(rankOwners(owners, "oc")[0]!.bold).toEqual([0, 1]);
  });
});

function Harness({ initial = "", onBlur }: { initial?: string; onBlur?: () => void }) {
  const [value, setValue] = useState(initial);
  return <RepoPicker id="r" value={value} onChange={setValue} onBlur={onBlur} />;
}
const box = () => screen.getByRole("combobox") as HTMLInputElement;
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });
const options = () => screen.queryAllByRole("option").map((o) => o.textContent);
const owners: GithubSuggestions = { kind: "owners", items: [{ login: "octo", type: "User" }, { login: "octo-labs", type: "Organization" }] };
const repos: GithubSuggestions = { kind: "repos", items: [repo("Truecast", 120), repo("keeper", 40, { private: true, description: "Notes" })] };

beforeEach(() => {
  api.mockReset();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("RepoPicker", () => {
  it("asks for accounts as it is typed, picks one, then lists its repositories by stars and follows what comes after the slash", async () => {
    api.mockImplementation(async (path: string) => (path.includes("owner=") ? repos : owners));
    render(<Harness />);
    type("oc");
    await waitFor(() => expect(options()).toHaveLength(2));
    expect(api).toHaveBeenCalledWith("/github/suggest?q=oc");
    // The letters typed are bold in each name.
    expect(screen.getAllByRole("option")[0]!.querySelector("b")?.textContent).toBe("o");
    fireEvent.click(screen.getByRole("option", { name: /octo-labs/ }));
    expect(box().value).toBe("octo-labs/");
    await waitFor(() => expect(options()[0]).toContain("Truecast"));
    expect(api).toHaveBeenLastCalledWith("/github/suggest?owner=octo-labs&q=");
    expect(options().map((o) => o?.includes("Truecast"))).toEqual([true, false]);
    type("octo-labs/kee");
    expect(options()).toHaveLength(1);
    expect(options()[0]).toContain("keeper");
    expect(screen.getByRole("option").querySelectorAll("b")).toHaveLength(3);
  });

  it("chooses a repository with the keyboard: Enter only once a row was moved to, Tab the first, Escape closes", async () => {
    api.mockResolvedValue(repos);
    const { container } = render(<Harness />);
    type("octo/");
    await waitFor(() => expect(options()).toHaveLength(2));
    // Nothing is chosen yet: Enter is the form's.
    expect(fireEvent.keyDown(box(), { key: "Enter" })).toBe(true);
    expect(box().value).toBe("octo/");
    fireEvent.keyDown(box(), { key: "ArrowDown" });
    fireEvent.keyDown(box(), { key: "ArrowDown" });
    expect(box().getAttribute("aria-activedescendant")).toBe("r-option-1");
    expect(fireEvent.keyDown(box(), { key: "Enter" })).toBe(false);
    expect(box().value).toBe("octo/keeper");
    expect(options()).toEqual([]);
    // Tab on a name that is already whole moves on as usual.
    expect(fireEvent.keyDown(box(), { key: "Tab" })).toBe(true);
    type("octo/");
    await waitFor(() => expect(options()).toHaveLength(2));
    expect(fireEvent.keyDown(box(), { key: "Tab" })).toBe(false);
    expect(box().value).toBe("octo/Truecast");
    type("octo/");
    await waitFor(() => expect(options()).toHaveLength(2));
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(options()).toEqual([]);
    expect(container.querySelector("input")).toBe(box());
  });

  it("offers nothing once what is typed is the only repository there is", async () => {
    api.mockResolvedValue({ kind: "repos", items: [repo("keeper", 40)] });
    render(<Harness />);
    type("octo/kee");
    await waitFor(() => expect(options()).toHaveLength(1));
    type("octo/Keeper");
    await waitFor(() => expect(options()).toEqual([]));
  });

  it("shows why there is nothing to offer, and stays a plain text box when asking fails", async () => {
    api.mockResolvedValueOnce({ kind: "owners", items: [], note: "GitHub is limiting searches right now. Keep typing the name." });
    render(<Harness />);
    type("oc");
    await waitFor(() => expect(screen.getByText(/limiting searches/)).toBeTruthy());
    api.mockRejectedValueOnce(new Error("down"));
    type("oct");
    await waitFor(() => expect(screen.queryByText(/limiting searches/)).toBeNull());
    expect(box().value).toBe("oct");
  });

  it("does not ask for a value it was given, an address, or a closed list, and closes on leaving", async () => {
    api.mockResolvedValue(owners);
    const onBlur = vi.fn();
    render(<Harness initial="octo/keeper" onBlur={onBlur} />);
    type("https://github.com/o/r");
    await act(() => new Promise((r) => setTimeout(r, 300)));
    expect(api).not.toHaveBeenCalled();
    type("oc");
    await waitFor(() => expect(options()).toHaveLength(2));
    fireEvent.blur(box());
    expect(options()).toEqual([]);
    expect(onBlur).toHaveBeenCalledTimes(1);
  });

  it("ignores an answer that a later keystroke made stale", async () => {
    let slow: (v: GithubSuggestions) => void = () => undefined;
    api.mockImplementationOnce(() => new Promise<GithubSuggestions>((r) => (slow = r)));
    api.mockResolvedValueOnce({ kind: "owners", items: [{ login: "octocat", type: "User" }] });
    render(<Harness />);
    type("o");
    await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
    type("oc");
    await waitFor(() => expect(options()).toEqual(["octocatUser"]));
    await act(async () => slow(owners));
    expect(options()).toEqual(["octocatUser"]);
  });
});
