// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const resync = new Set<() => void>();
const onResync = (fn: () => void) => {
  resync.add(fn);
  return () => void resync.delete(fn);
};
vi.mock("@/components/clots/app-state", () => ({ useAppState: () => ({ onResync }) }));
vi.mock("sonner", () => ({ toast: vi.fn() }));

import { toast } from "sonner";
import { ApiFailure } from "@/lib/api-client";
import { useLoad } from "@/lib/use-load";

/** A fetcher whose answers the test settles one by one. */
function controlled<T>() {
  const calls: { resolve: (v: T) => void; reject: (e: unknown) => void }[] = [];
  const fetcher = vi.fn(
    () =>
      new Promise<T>((resolve, reject) => {
        calls.push({ resolve, reject });
      }),
  );
  return { fetcher, calls };
}

const flush = () => act(async () => void (await Promise.resolve()));
const failure = () => new ApiFailure(500, null);
const GENERIC = "Couldn't load this page.";

beforeEach(() => {
  resync.clear();
  vi.mocked(toast).mockClear();
});
afterEach(cleanup);

describe("useLoad", () => {
  it("goes from loading to ready, with data and onData set once", async () => {
    const onData = vi.fn();
    const { result } = renderHook(() => useLoad(async () => "a", { onData }));
    expect(result.current.status).toBe("loading");
    expect(result.current.data).toBeUndefined();
    await flush();
    expect(result.current.status).toBe("ready");
    expect(result.current.data).toBe("a");
    expect(onData).toHaveBeenCalledTimes(1);
    expect(onData).toHaveBeenCalledWith("a");
  });

  it("fails on a first load that rejects, then retry shows retrying until it resolves", async () => {
    const { fetcher, calls } = controlled<string>();
    const { result } = renderHook(() => useLoad(fetcher));
    await act(async () => calls[0]!.reject(failure()));
    expect(result.current.status).toBe("failed");
    expect(result.current.failure).toBe(GENERIC);
    expect(result.current.data).toBeUndefined();
    expect(result.current.retrying).toBe(false);

    let done: Promise<void> = Promise.resolve();
    act(() => {
      done = result.current.retry();
    });
    expect(result.current.retrying).toBe(true);
    expect(result.current.status).toBe("failed");
    await act(async () => {
      calls[1]!.resolve("b");
      await done;
    });
    expect(result.current.retrying).toBe(false);
    expect(result.current.status).toBe("ready");
    expect(result.current.data).toBe("b");
    expect(result.current.failure).toBeUndefined();
  });

  it("keeps data and the ready status when a later reload rejects", async () => {
    const { fetcher, calls } = controlled<string>();
    const { result } = renderHook(() => useLoad(fetcher));
    await act(async () => calls[0]!.resolve("a"));
    await act(async () => {
      const p = result.current.reload();
      calls[1]!.reject(failure());
      await p;
    });
    expect(result.current.status).toBe("ready");
    expect(result.current.data).toBe("a");
    expect(result.current.failure).toBeUndefined();
  });

  it("reloads on a resync (the app state's call for a tab coming back too) and listens to nothing else", async () => {
    const fetcher = vi.fn(async () => "a");
    renderHook(() => useLoad(fetcher));
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(1);

    await act(async () => [...resync].forEach((fn) => fn()));
    expect(fetcher).toHaveBeenCalledTimes(2);

    // The tab coming back reaches the hook through the resync alone: its own listener would fetch a second time.
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    expect(fetcher).toHaveBeenCalledTimes(2);
    visibility.mockRestore();
  });

  it("drops the failure of an older loud reload after a newer one was applied", async () => {
    const { fetcher, calls } = controlled<string>();
    const { result } = renderHook(() => useLoad(fetcher));
    await act(async () => calls[0]!.resolve("first"));
    await act(async () => void result.current.reload({ loud: true }));
    await act(async () => void result.current.reload());
    await act(async () => calls[2]!.resolve("newer"));
    await act(async () => calls[1]!.reject(failure()));
    expect(result.current.data).toBe("newer");
    expect(toast).not.toHaveBeenCalled();
  });

  it("poll applies an ordered answer, returns it, rejects on failure and returns the newer data when it was overtaken", async () => {
    const { fetcher, calls } = controlled<string>();
    const { result } = renderHook(() => useLoad(fetcher));
    await act(async () => calls[0]!.resolve("first"));
    let polled: Promise<string> | undefined;
    await act(async () => void (polled = result.current.poll()));
    await act(async () => void result.current.reload());
    await act(async () => calls[2]!.resolve("newer"));
    await act(async () => calls[1]!.resolve("older"));
    await expect(polled).resolves.toBe("newer");
    expect(result.current.data).toBe("newer");

    let failing: Promise<string> | undefined;
    await act(async () => void (failing = result.current.poll()));
    const caught = failing!.catch((e) => e);
    await act(async () => calls[3]!.reject(failure()));
    expect(await caught).toBeInstanceOf(ApiFailure);
    expect(result.current.data).toBe("newer");
  });

  it("drops an older answer that arrives after a newer one was applied", async () => {
    const { fetcher, calls } = controlled<string>();
    const onData = vi.fn();
    const { result } = renderHook(() => useLoad(fetcher, { onData }));
    await act(async () => void result.current.reload());
    // calls[0] is the mount load, calls[1] the newer reload.
    await act(async () => calls[1]!.resolve("new"));
    await act(async () => calls[0]!.resolve("old"));
    expect(result.current.data).toBe("new");
    expect(onData).toHaveBeenCalledTimes(1);
  });

  it("applies both answers in order when the older answers first", async () => {
    const { fetcher, calls } = controlled<string>();
    const { result } = renderHook(() => useLoad(fetcher));
    await act(async () => void result.current.reload());
    await act(async () => calls[0]!.resolve("old"));
    expect(result.current.data).toBe("old");
    await act(async () => calls[1]!.resolve("new"));
    expect(result.current.data).toBe("new");
  });

  it("poll returns the newer data, not a rejection, when it fails after a newer poll was applied", async () => {
    const { fetcher, calls } = controlled<string>();
    const { result } = renderHook(() => useLoad(fetcher));
    await act(async () => calls[0]!.resolve("first"));
    let older: Promise<string> | undefined;
    let newer: Promise<string> | undefined;
    await act(async () => void (older = result.current.poll()));
    await act(async () => void (newer = result.current.poll()));
    await act(async () => calls[2]!.resolve("newer"));
    await act(async () => calls[1]!.reject(failure()));
    await expect(older).resolves.toBe("newer");
    await expect(newer).resolves.toBe("newer");
  });

  it("changes nothing after unmount", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { fetcher, calls } = controlled<string>();
    const onData = vi.fn();
    const { unmount } = renderHook(() => useLoad(fetcher, { onData }));
    unmount();
    await act(async () => calls[0]!.resolve("late"));
    expect(onData).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("reloads when reloadOn changes, not when only the fetcher's identity does", async () => {
    const calls: string[] = [];
    const { rerender } = renderHook(({ on }) => useLoad(async () => (calls.push(on), on), { reloadOn: on }), { initialProps: { on: "1" } });
    await flush();
    expect(calls).toEqual(["1"]);
    rerender({ on: "1" });
    await flush();
    expect(calls).toEqual(["1"]);
    rerender({ on: "2" });
    await flush();
    expect(calls).toEqual(["1", "2"]);
  });

  it("does not let a reload that began before setData overwrite it", async () => {
    const { fetcher, calls } = controlled<string>();
    const { result } = renderHook(() => useLoad(fetcher));
    await act(async () => calls[0]!.resolve("a"));
    await act(async () => void result.current.reload());
    act(() => result.current.setData("saved"));
    await act(async () => calls[1]!.resolve("stale"));
    expect(result.current.data).toBe("saved");
  });

  it("setData before any answer makes the page ready and drops the first load", async () => {
    const { fetcher, calls } = controlled<string>();
    const { result } = renderHook(() => useLoad(fetcher));
    act(() => result.current.setData("mine"));
    expect(result.current.status).toBe("ready");
    await act(async () => calls[0]!.resolve("first"));
    expect(result.current.data).toBe("mine");
  });

  it("clears retrying when a resync reload overtakes the retry", async () => {
    const { fetcher, calls } = controlled<string>();
    const { result } = renderHook(() => useLoad(fetcher));
    await act(async () => calls[0]!.reject(failure()));
    let done: Promise<void> = Promise.resolve();
    act(() => {
      done = result.current.retry();
    });
    expect(result.current.retrying).toBe(true);
    // calls[1] is the retry; a resync starts calls[2], which answers first.
    await act(async () => [...resync].forEach((fn) => fn()));
    await act(async () => calls[2]!.resolve("newer"));
    await act(async () => {
      calls[1]!.resolve("older");
      await done;
    });
    expect(result.current.retrying).toBe(false);
    expect(result.current.data).toBe("newer");
  });

  it("returns promises that resolve even when the fetcher rejects, and toasts only for a loud reload with data showing", async () => {
    const { fetcher, calls } = controlled<string>();
    const { result } = renderHook(() => useLoad(fetcher));
    await act(async () => calls[0]!.resolve("a"));

    await act(async () => {
      const p = result.current.reload();
      calls[1]!.reject(failure());
      await expect(p).resolves.toBeUndefined();
    });
    expect(toast).not.toHaveBeenCalled();

    await act(async () => {
      const p = result.current.reload({ loud: true });
      calls[2]!.reject(failure());
      await expect(p).resolves.toBeUndefined();
    });
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith("Couldn't refresh this page.");

    await act(async () => {
      const p = result.current.retry();
      calls[3]!.reject(failure());
      await expect(p).resolves.toBeUndefined();
    });
    expect(result.current.status).toBe("ready");
  });

  it("reaches ready inside Strict Mode and calls onData once per successful answer", async () => {
    const onData = vi.fn();
    const fetcher = vi.fn(async () => "a");
    const { result } = renderHook(() => useLoad(fetcher, { onData }), { wrapper: StrictMode });
    await flush();
    await flush();
    expect(result.current.status).toBe("ready");
    expect(result.current.data).toBe("a");
    // One call per fetch: Strict Mode's second mount makes a second load, and each answer is applied once.
    expect(onData).toHaveBeenCalledTimes(fetcher.mock.calls.length);
  });
});
