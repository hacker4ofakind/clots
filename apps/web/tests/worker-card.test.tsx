// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerView } from "@clots/ui-api-schemas";

const api = vi.fn();
vi.mock("@/lib/api-client", () => ({ api: (...args: unknown[]) => api(...args) }));
vi.mock("sonner", () => ({ toast: vi.fn() }));

import { WorkerCard, workersSummary } from "@/components/clots/worker-card";

const worker = (id: string, status: WorkerView["status"], extra: Partial<WorkerView> = {}): WorkerView => ({ id, title: `Fix ${id}`, brief: "b", model: "Sonnet 5.5", effort: "high", status, ...extra });

beforeEach(() => {
  api.mockReset();
  api.mockResolvedValue({ ok: true });
});
afterEach(cleanup);

describe("the stop button on a worker row", () => {
  it("is on queued and running rows only", () => {
    render(<WorkerCard workers={[worker("a", "queued"), worker("b", "running")]} />);
    expect(screen.getAllByRole("button", { name: "Stop worker" })).toHaveLength(2);
    cleanup();
    render(<WorkerCard workers={[worker("a", "done"), worker("b", "stopped"), worker("c", "failed"), worker("d", "pr-open", { pr: "https://github.com/o/r/pull/1" })]} />);
    expect(screen.queryByRole("button", { name: "Stop worker" })).toBeNull();
  });

  it("asks first, and stops the worker only when confirmed", async () => {
    render(<WorkerCard workers={[worker("a", "running")]} />);
    fireEvent.click(screen.getByRole("button", { name: "Stop worker" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Stop this worker?")).toBeTruthy();
    expect(dialog.textContent).toContain("branch");
    expect(api).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Stop worker" }));
    await waitFor(() => expect(api).toHaveBeenCalledWith("/workers/a/stop", { method: "POST", body: {} }));
  });

  it("does nothing when cancelled", async () => {
    render(<WorkerCard workers={[worker("a", "running")]} />);
    fireEvent.click(screen.getByRole("button", { name: "Stop worker" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api).not.toHaveBeenCalled();
  });

  it("keeps the link to the pull request beside the button", () => {
    render(<WorkerCard workers={[worker("a", "running", { pr: "https://github.com/o/r/pull/9" })]} />);
    expect(screen.getByRole("link", { name: "Fix a, pull request" }).getAttribute("href")).toBe("https://github.com/o/r/pull/9");
    expect(screen.getByRole("button", { name: "Stop worker" })).toBeTruthy();
  });

  it("shows a stopped row quietly, as stopped", () => {
    render(<WorkerCard workers={[worker("a", "stopped")]} />);
    expect(screen.getByText("stopped")).toBeTruthy();
  });
});

describe("workersSummary", () => {
  it("counts stopped workers separately from done ones", () => {
    expect(workersSummary([worker("a", "stopped")])).toEqual({ text: "1 worker stopped", running: false });
    expect(workersSummary([worker("a", "stopped"), worker("b", "stopped"), worker("c", "failed")])).toEqual({ text: "1 worker failed, 2 workers stopped", running: false });
    expect(workersSummary([worker("a", "done"), worker("b", "done")])).toEqual({ text: "2 workers done", running: false });
    expect(workersSummary([worker("a", "running"), worker("b", "stopped")]).running).toBe(true);
  });
});
