"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { ServiceMatchResponse, ServiceMcpResult } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { api } from "@/lib/api-client";
import { labelOfName } from "@/lib/clots";
import { matchRequest, serviceRows, type ComposioServiceRow, type Current, type ImportClot, type McpServiceRow, type ServiceRow } from "@/lib/import/rows";
import type { Manifest } from "@/lib/import/scan";
import type { Job } from "@/lib/integrations";
import { readableError, readableText } from "@/lib/readable-error";
import { IntegrationDialog } from "../integration-dialog";
import { ScopeSelect } from "./checklist";

/** `caveat`: it was added but does not work yet, said wherever its name is passed on. */
type Outcome = { state: "running"; text: string } | { state: "done"; text: string; caveat?: string } | { state: "failed"; text: string } | { state: "connect"; text: string; jobId: string };

const POLL_MS = 1500;

/** What an added server's row says. */
export function mcpOutcome(result: ServiceMcpResult, clot: string): Outcome {
  if (result.status === "connected") return { state: "done", text: "Connected" };
  if (result.status === "needs login") return { state: "done", caveat: "needs a sign-in", text: `Sign-in needed. Open the link in ${labelOfName(clot)}'s chat within 10 minutes` };
  if (result.status === "starting") return { state: "done", caveat: "still starting", text: "Added. Still starting; check Integrations in a few minutes." };
  return { state: "done", caveat: "added, but it didn't start", text: `Added, but it didn't start. ${readableText(result.reason, "Its state is under Settings, Integrations.")}` };
}

/**
 * The services of the imported plugins: each looked up in Composio first, the rest written as MCP servers. "Set them up" does
 * the checked rows one at a time; a Composio one that needs a sign-in or a key is finished in the integration dialog.
 */
export function ServicesStep({
  manifest,
  clots,
  current,
  onDone,
  onUnfinished,
  intro,
  onSetUp,
}: {
  manifest: Manifest;
  clots: ImportClot[];
  current: Current;
  /** "Done", once there is nothing left here to set up. */
  onDone: () => void;
  /** Whether something here is not done yet, so closing asks first. */
  onUnfinished: (unfinished: boolean) => void;
  /** Words the setup chat puts above the rows. */
  intro?: string;
  /** Told the names of the services that are set up, each with what is still wrong with it, if anything. */
  onSetUp?: (names: string[]) => void;
}) {
  const [match, setMatch] = useState<ServiceMatchResponse>();
  const [matchFailed, setMatchFailed] = useState(false);
  const [rows, setRows] = useState<ServiceRow[]>([]);
  const [values, setValues] = useState<Record<string, Record<string, string>>>({});
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [running, setRunning] = useState(false);
  const [finishing, setFinishing] = useState<{ jobId: string; open: boolean }>();
  const live = useRef(true);

  const load = useCallback(async () => {
    setMatchFailed(false);
    try {
      const found = await api<ServiceMatchResponse>("/import/services/match", { method: "POST", body: matchRequest(manifest) });
      if (!live.current) return;
      setMatch(found);
      setRows(serviceRows(manifest, found, clots, current));
    } catch {
      if (live.current) setMatchFailed(true);
    }
  }, [manifest, clots, current]);
  useEffect(() => {
    live.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a fetch on mount: the state is set after the await, not in the effect's own run
    void load();
    return () => {
      live.current = false;
    };
    // Asked once per scan.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [manifest]);

  const outcome = (key: string, next: Outcome) => setOutcomes((all) => ({ ...all, [key]: next }));
  const done = (row: ServiceRow) => outcomes[row.key]?.state === "done";
  const waiting = (row: ServiceRow) => row.checked && !done(row);
  const typed = Object.values(values).some((fields) => Object.values(fields).some((v) => v !== ""));
  const unfinished = rows.some((row) => waiting(row) || outcomes[row.key]?.state === "connect") || (typed && rows.some((row) => !done(row) && values[row.key]));
  useEffect(() => onUnfinished(unfinished), [unfinished, onUnfinished]);
  const setUpNames = rows.filter(done).map((row) => {
    const name = row.kind === "composio" ? row.slug : row.service.server.name;
    const state = outcomes[row.key];
    return state?.state === "done" && state.caveat ? `${name} (${state.caveat})` : name;
  });
  const told = JSON.stringify(setUpNames);
  useEffect(() => {
    if (setUpNames.length > 0) onSetUp?.(setUpNames);
    // Told when the set changes, whatever the caller's function is by then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [told]);

  const patch = (key: string, change: Partial<ServiceRow>) => setRows((all) => all.map((row) => (row.key === key ? ({ ...row, ...change } as ServiceRow) : row)));
  const secretsOf = (row: McpServiceRow) => ({ ...row.service.secrets, ...values[row.key] });
  const toSetUp = rows.some((row) => waiting(row) && outcomes[row.key]?.state !== "connect");
  const nothingLeft = match !== undefined && !running && !toSetUp;
  const missing = rows.some((row) => row.kind === "mcp" && waiting(row) && row.needs.some((need) => !secretsOf(row)[need]));

  /** Follows a Composio job until it needs the user, or ends. */
  const follow = async (row: ComposioServiceRow, jobId: string) => {
    while (live.current) {
      const job = await api<Job>(`/integrations/jobs/${jobId}`);
      if (job.state === "active") return outcome(row.key, { state: "done", text: job.needsRestart ? "Connected. Restart Clots to finish." : "Connected" });
      if (job.state === "failed") return outcome(row.key, { state: "failed", text: readableText(job.error, "The connection could not be made.") });
      if (job.state === "oauth" || job.state === "key") return outcome(row.key, { state: "connect", text: job.state === "key" ? "It needs a key" : "It needs a sign-in", jobId });
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  };

  const setUp = async () => {
    setRunning(true);
    for (const row of rows.filter((r) => waiting(r) && outcomes[r.key]?.state !== "connect")) {
      outcome(row.key, { state: "running", text: "Setting up" });
      try {
        if (row.kind === "composio") {
          const { jobId } = await api<{ jobId: string }>("/integrations/configure", { method: "POST", body: { toolkit: row.slug, ...(row.scope === null ? {} : { clot: row.scope }), audience: "team", selfIsUser: true, events: false } });
          await follow(row, jobId);
        } else {
          const result = await api<ServiceMcpResult>("/import/services/mcp", { method: "POST", body: { server: row.service.server, secrets: secretsOf(row), clot: row.scope } });
          outcome(row.key, mcpOutcome(result, row.scope ?? clots[0]?.name ?? ""));
        }
      } catch (e) {
        outcome(row.key, { state: "failed", text: readableError(e, "It could not be set up.") });
      }
    }
    setRunning(false);
  };

  const recheck = async (key: string, jobId: string) => {
    const row = rows.find((r) => r.key === key);
    if (row?.kind === "composio") await follow(row, jobId).catch(() => undefined);
  };

  const clotNames = clots.map((c) => c.name);
  const failedBefore = rows.some((row) => outcomes[row.key]?.state === "failed");
  return (
    <>
      {intro ? <p className="pb-2 text-body">{intro}</p> : null}
      <p className="pb-2 text-label font-normal text-muted-foreground">MCP servers from your plugins. What each value holds is only used once and never shown.</p>
      <div className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1">
        {matchFailed ? (
          <div className="flex flex-col items-start gap-3">
            <p role="alert" className="text-body text-primary-ink">
              The services could not be looked up.
            </p>
            <Button type="button" variant="outline" onClick={() => void load()}>
              Try again
            </Button>
          </div>
        ) : match === undefined ? (
          <div aria-busy className="flex flex-col gap-4 py-2">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-10 w-full bg-muted-strong" />
            ))}
          </div>
        ) : (
          <>
            {!match.composio ? <p className="pb-2 text-label font-normal text-muted-foreground">To connect these through Composio instead, add COMPOSIO_API_KEY under Settings, Integrations, Keys, restart Clots, and import again.</p> : null}
            <ul aria-live="polite">
              {rows.map((row) => (
                <ServiceItem
                  key={row.key}
                  row={row}
                  clots={clotNames}
                  outcome={outcomes[row.key]}
                  disabled={running || done(row)}
                  values={values[row.key] ?? {}}
                  onValues={(next) => setValues((all) => ({ ...all, [row.key]: next }))}
                  onChange={(change) => patch(row.key, change)}
                  onFinishConnecting={(jobId) => setFinishing({ jobId, open: true })}
                />
              ))}
            </ul>
          </>
        )}
      </div>
      <div className="flex shrink-0 justify-end py-3.5">
        {nothingLeft ? (
          <Button key="done" type="button" onClick={onDone}>
            Done
          </Button>
        ) : (
          <Button key="set-up" type="button" onClick={() => void setUp()} disabled={running || missing || !toSetUp}>
            {failedBefore ? "Retry the failed ones" : "Set them up"}
          </Button>
        )}
      </div>
      <IntegrationDialog
        open={finishing?.open ?? false}
        onOpenChange={(open) => {
          setFinishing((f) => (f ? { ...f, open } : f));
          if (!open && finishing) void recheck(rows.find((row) => outcomes[row.key]?.state === "connect" && (outcomes[row.key] as { jobId: string }).jobId === finishing.jobId)?.key ?? "", finishing.jobId);
        }}
        resume={finishing?.jobId}
        connectOnly
        onAdded={() => undefined}
      />
    </>
  );
}

function ServiceItem({
  row,
  clots,
  outcome,
  disabled,
  values,
  onValues,
  onChange,
  onFinishConnecting,
}: {
  row: ServiceRow;
  clots: string[];
  outcome?: Outcome;
  disabled: boolean;
  values: Record<string, string>;
  onValues: (values: Record<string, string>) => void;
  onChange: (change: Partial<ServiceRow>) => void;
  onFinishConnecting: (jobId: string) => void;
}) {
  const id = useId();
  const problem = row.kind === "mcp" ? row.disabled : undefined;
  return (
    <li className="flex items-start gap-3 py-2.5 not-first:border-t">
      <Checkbox id={id} className="mt-0.5" checked={row.checked && !problem} disabled={disabled || problem !== undefined} onCheckedChange={(v) => onChange({ checked: v === true })} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {/* A command row's title is its whole command line: it is what runs, so it is never cut. */}
        <label htmlFor={id} className="text-body break-all">
          {row.title}
        </label>
        <p className="text-label font-normal text-muted-foreground">{[row.kind === "composio" ? `From ${row.plugins.join(", ")}` : `From ${row.plugin}`, ...row.notes].join(" · ")}</p>
        {row.kind === "mcp" && row.envNames.length > 0 ? <p className="text-label font-normal text-muted-foreground">Environment: {row.envNames.join(", ")}</p> : null}
        {problem ? <p className="text-label font-normal text-primary-ink">{problem}</p> : null}
        {row.kind === "mcp" && !problem && row.checked
          ? row.needs.map((need) => (
              <label key={need} className="flex items-center gap-2 text-label">
                <span className="w-40 shrink-0 truncate font-mono">{need}</span>
                <Input type="password" autoComplete="off" disabled={disabled} value={values[need] ?? row.service.secrets[need] ?? ""} onChange={(e) => onValues({ ...values, [need]: e.target.value })} />
              </label>
            ))
          : null}
        {outcome ? (
          <p className={outcome.state === "failed" ? "text-label font-normal text-primary-ink" : "flex items-center gap-1.5 text-label font-normal"}>
            {outcome.state === "running" ? <Spinner className="size-3.5 shrink-0" aria-hidden /> : null}
            {outcome.text}
          </p>
        ) : null}
        {outcome?.state === "connect" ? (
          <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => onFinishConnecting(outcome.jobId)}>
            Finish connecting
          </Button>
        ) : null}
      </div>
      <ScopeSelect label={`Who may use ${row.title}`} value={row.scope} clots={clots} onChange={(scope) => onChange({ scope })} disabled={disabled} />
    </li>
  );
}
