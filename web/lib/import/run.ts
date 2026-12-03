import type { ImportRowState, ImportStatus } from "@clots/ui-api-schemas";
import { buildRequests, type ImportChoices, type ImportRequests } from "./request";
import type { Manifest } from "./scan";

/** Sends one import: uploads its files, posts it, and follows its rows until it is done. */

export type Api = <T = unknown>(path: string, init?: { method?: string; body?: unknown }) => Promise<T>;

export type RunState =
  | { phase: "uploading"; done: number; total: number }
  /** The upload failed: nothing was started, and the choices can be sent again. */
  | { phase: "upload-failed"; error: unknown }
  /** The daemon took the import: it carries on whether or not this is followed. */
  | { phase: "importing"; rows: ImportRowState[] }
  | { phase: "done"; rows: ImportRowState[] }
  /** The daemon no longer knows the import (it restarted). */
  | { phase: "interrupted"; rows: ImportRowState[] };

const POLL_MS = 1500;

/** The rows of `next` put in place of those of the same key in `rows`, others kept. */
export function mergeRows(rows: ImportRowState[], next: ImportRowState[]): ImportRowState[] {
  const byKey = new Map(next.map((row) => [row.key, row]));
  const kept = rows.map((row) => byKey.get(row.key) ?? row);
  return [...kept, ...next.filter((row) => !rows.some((r) => r.key === row.key))];
}

export async function runImport(requests: ImportRequests, api: Api, onState: (state: RunState) => void, o: { pollMs?: number; signal?: AbortSignal; sleep?: (ms: number) => Promise<void> } = {}): Promise<void> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const unread: ImportRowState[] = requests.failed.map((f) => ({ key: f.key, name: f.name, state: "failed", reason: f.reason }));
  const { importId, items } = requests.body;
  if (items.length === 0) return onState({ phase: "done", rows: unread });
  try {
    for (const [i, upload] of requests.uploads.entries()) {
      // Closed before the import was posted: nothing is started.
      if (o.signal?.aborted) return;
      onState({ phase: "uploading", done: i, total: requests.uploads.length });
      await api("/import/files", { method: "POST", body: upload });
    }
    if (o.signal?.aborted) return;
    await api("/import", { method: "POST", body: requests.body });
  } catch (error) {
    return onState({ phase: "upload-failed", error });
  }
  let rows: ImportRowState[] = mergeRows(
    items.map((item) => ({ key: item.key, name: "", state: "pending" as const })),
    unread,
  );
  onState({ phase: "importing", rows });
  while (!o.signal?.aborted) {
    await sleep(o.pollMs ?? POLL_MS);
    if (o.signal?.aborted) return;
    let status: ImportStatus;
    try {
      status = await api<ImportStatus>(`/import/${encodeURIComponent(importId)}`);
    } catch (error) {
      // Only "not known" ends it: a daemon restarting or a connection lost is asked again.
      if ((error as { status?: unknown } | null)?.status === 404) return onState({ phase: "interrupted", rows });
      continue;
    }
    rows = [...status.rows, ...unread];
    if (status.state === "done") return onState({ phase: "done", rows });
    onState({ phase: "importing", rows });
  }
}

/** The requests that send one failed git plugin again as its picked files, under a new import id. */
export function uploadInstead(manifest: Manifest, choices: ImportChoices, key: string, importId: string): Promise<ImportRequests> {
  return buildRequests(manifest, { ...choices, importId, checked: { [key]: true }, memories: {}, snapshot: new Set([key]) });
}
