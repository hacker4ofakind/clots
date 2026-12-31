import type { WorkerView } from "@clots/ui-api-schemas";
import { modelLabel } from "../../models.js";
import type { Store, WorkerRow } from "../../store.js";
import { shortId } from "../../workers.js";
import { ApiError, type UiApi } from "../server.js";

/** The first line of a brief, at most 140 characters: one line of the worker card. */
const oneLine = (text: string): string => {
  const first = text.trim().split("\n")[0] ?? "";
  return first.length > 140 ? `${first.slice(0, 139)}…` : first;
};

/**
 * What the worker card shows of a worker. Its status folds the daemon's own into what the card says: waiting for a
 * place, running, its pull request opened (whatever happened to the worker after), stopped with no pull request, done with no pull request, or failed.
 */
export function workerView(w: WorkerRow, label = modelLabel(w.model, w.effort)): WorkerView {
  const status = w.status === "queued" ? "queued" : w.status === "running" ? "running" : w.status === "failed" ? "failed" : w.prUrl !== null ? "pr-open" : w.status === "stopped" ? "stopped" : "done";
  // A running worker that has opened its pull request is working on it still; the card links to it either way.
  return { id: w.id, title: w.title, brief: oneLine(w.brief), model: label.replace(/ (low|medium|high|xhigh)$/, ""), effort: (/ (low|medium|high|xhigh)$/.exec(label)?.[1] as WorkerView["effort"]) ?? w.effort, status, ...(w.prUrl === null ? {} : { pr: w.prUrl }) };
}

export function registerWorkerRoutes(api: UiApi, d: { store: Store; /** What a worker really runs on, where its row does not say it. */ label?: (w: WorkerRow) => string | undefined; /** Stops a worker the way the main session's stop_worker does. Absent: the route answers 503. */ workers?: { stop(clot: string, id: string): Promise<string> } }): void {
  api.route("GET", "/turns/:id/workers", (req) => {
    const workers = d.store.workersOfTurn(req.params.id!);
    if (workers.length === 0) throw new ApiError(404, "There are no workers for that turn.");
    return { turnId: req.params.id!, clot: workers[0]!.clot, workers: workers.map((w) => workerView(w, d.label?.(w))) };
  });

  /** The user's stop button on a worker's row. A worker already stopped or closed answers 200 with the "already" message. */
  api.route("POST", "/workers/:id/stop", async (req) => {
    const worker = d.store.getWorker(req.params.id!);
    if (!worker) throw new ApiError(404, "That worker could not be found.");
    if (!d.workers) throw new ApiError(503, "Workers are not running. Try again in a moment.");
    const message = await d.workers.stop(worker.clot, worker.id);
    // The Clot is told at its next turn, so it does not wait for a report that will not come.
    if (worker.status !== "stopped" && worker.status !== "closed") d.store.addNote(worker.clot, `The user stopped worker ${shortId(worker.id)} ("${oneLine(worker.title)}") with the stop button on its card. It makes no report; its branch stays.`);
    return { ok: true, message };
  });
}
