"use client";

import type { ClapboardSummary } from "@clots/ui-api-schemas";
import { ClapboardIcon } from "./clapboard-icon";
import { useOpenClapboard } from "./clapboard-link";
import { useClapboards } from "./use-clapboards";

/** The side pane that lists a Clot's Clapboards, newest first; a row opens one in its place. */
export function ClapboardList({ clot }: { clot: string }) {
  const list = useClapboards(clot);
  const open = useOpenClapboard();
  const rows: ClapboardSummary[] = Array.isArray(list) ? list : [];
  return (
    <div className="flex flex-col gap-4">
      <h2 className="text-section leading-normal">Clapboards</h2>
      {rows.length === 0 ? (
        <p className="text-body text-muted-foreground">No Clapboards yet.</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {rows.map((c) => (
            <li key={c.slug}>
              <button type="button" onClick={() => open(clot, c.slug, c.title)} className="flex w-full cursor-pointer items-center gap-2.5 rounded-card px-2 py-2 text-left text-body hover:bg-muted">
                <span className="grid size-8 shrink-0 place-items-center rounded-tile-sm bg-muted text-foreground-soft">
                  <ClapboardIcon size={20} />
                </span>
                <span className="min-w-0 flex-1 truncate font-medium">{c.title}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
