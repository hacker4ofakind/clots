"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { ServiceMatchResponse, ServiceMcpResult } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { needsAddress } from "@/lib/address";
import { api } from "@/lib/api-client";
import { labelOfName } from "@/lib/clots";
import { matchRequest, serviceRows, type ComposioServiceRow, type Current, type ImportClot, type McpServiceRow, type ServiceRow } from "@/lib/import/rows";
import type { Manifest } from "@/lib/import/scan";
import { DEFAULT_OPTIONS, type Job } from "@/lib/integrations";
import { readableError, readableText } from "@/lib/readable-error";
import { AddressNeeded } from "../address-form";
import { IntegrationDialog } from "../integration-dialog";

/** `caveat`: it was added but does not work yet, said wherever its name is passed on. `address`: it waits for the public address. */
type Outcome = { state: "running"; text: string } | { state: "done"; text: string; caveat?: string } | { state: "failed"; text: string } | { state: "connect"; text: string; jobId: string } | /** A value is missing that the dialog's options step asks for. */ { state: "options"; text: string; jobId: string; name: string } | { state: "address"; text: string };

const POLL_MS = 1500;
const STARTING = "still starting";

/** What an added server's row says. */
export function mcpOutcome(result: ServiceMcpResult, clot: string): Outcome {
  if (result.status === "connected") return { state: "done", text: "Connected" };
  if (result.status === "needs login") return { state: "done", caveat: "needs a sign-in", text: `Sign-in needed. Open the link in ${labelOfName(clot)}'s chat within 10 minutes` };
  if (result.status === "starting") return { state: "done", caveat: STARTING, text: "Added. Still starting; check Integrations in a few minutes." };
  return { state: "done", caveat: "added, but it didn't start", text: `Added, but it didn't start. ${readableText(result.reason, "Its state is under Settings, Integrations.")}` };
}

export interface ServiceSetupOptions {
  manifest: Manifest;
  clots: ImportClot[];
  current: Current;
  /** The ticked service plugins and the Clot chosen for each, from the table. */
  chosen: Map<string, string | null>;
  /** Set up at once, with no button to press (the setup chat). */
  auto?: boolean;
  /** Whether something here is not done yet, so closing asks first. */
  onUnfinished: (unfinished: boolean) => void;
  /** Told the names of the services that are set up, each with what is still wrong with it, if anything. */
  onSetUp?: (names: string[]) => void;
}

/**
 * Setting up the services of the ticked plugins: each looked up in Composio first, the rest written as MCP servers, one at a time.
 * A Composio one that needs a sign-in or a key is finished in the integration dialog; a server that needs a value waits for it.
 */
export function useServiceSetup({ manifest, clots, current, chosen, auto, onUnfinished, onSetUp }: ServiceSetupOptions) {
  const [found, setFound] = useState<{ match: ServiceMatchResponse; rows: ServiceRow[] }>();
  const [matchFailed, setMatchFailed] = useState(false);
  const [values, setValues] = useState<Record<string, Record<string, string>>>({});
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [running, setRunning] = useState(false);
  const [finishing, setFinishing] = useState<Finishing>();
  const live = useRef(true);
  const started = useRef(false);

  const load = useCallback(async () => {
    setMatchFailed(false);
    try {
      const match = await api<ServiceMatchResponse>("/import/services/match", { method: "POST", body: matchRequest(manifest) });
      if (live.current) setFound({ match, rows: serviceRows(manifest, match, chosen, current) });
    } catch {
      if (live.current) setMatchFailed(true);
    }
  }, [manifest, chosen, current]);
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

  const rows = found?.rows ?? [];
  const outcome = (key: string, next: Outcome) => setOutcomes((all) => ({ ...all, [key]: next }));
  const done = (row: ServiceRow) => outcomes[row.key]?.state === "done";
  /** Whether a row asks for anything to be done to it: one that cannot be set up, or is connected already, does not. */
  const wanted = (row: ServiceRow) => (row.kind === "mcp" ? row.disabled === undefined : !row.connected);
  const secretsOf = (row: McpServiceRow) => ({ ...row.service.secrets, ...values[row.key] });
  const lacks = (row: ServiceRow) => row.kind === "mcp" && row.needs.some((need) => !secretsOf(row)[need]);
  const waiting = rows.filter((row) => wanted(row) && !done(row));
  const toSetUp = waiting.filter((row) => outcomes[row.key]?.state !== "connect" && outcomes[row.key]?.state !== "options");
  const typed = Object.values(values).some((fields) => Object.values(fields).some((v) => v !== ""));
  // Set up by themselves, they are unfinished from the start: closing while they are looked up would lose them too.
  const unfinished = (auto === true && found === undefined) || waiting.length > 0 || (typed && rows.some((row) => !done(row) && values[row.key]));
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

  /** Follows a Composio job until it needs the user, or ends. */
  const follow = async (row: ComposioServiceRow, jobId: string) => {
    while (live.current) {
      const job = await api<Job>(`/integrations/jobs/${jobId}`);
      if (job.state === "active") return outcome(row.key, { state: "done", text: job.needsRestart ? "Connected. Restart Clots to finish." : "Connected" });
      if (job.state === "failed") {
        const text = readableText(job.error, "The connection could not be made.");
        return outcome(row.key, job.needsOptions ? { state: "options", text, jobId, name: job.name ?? row.slug } : { state: "failed", text });
      }
      if (job.state === "oauth" || job.state === "key") return outcome(row.key, { state: "connect", text: job.state === "key" ? "It needs a key" : "It needs a sign-in", jobId });
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  };

  const setUp = async (only: ServiceRow[] = toSetUp) => {
    setRunning(true);
    for (const row of only.filter((r) => !lacks(r))) {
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
        if (!needsAddress(e)) outcome(row.key, { state: "failed", text: readableError(e, "It could not be set up.") });
        else outcome(row.key, { state: "address", text: "Waits for the public address" });
      }
    }
    setRunning(false);
  };

  /** Rows that wait for the public address. */
  const unaddressed = rows.filter((row) => outcomes[row.key]?.state === "address");

  const loaded = found !== undefined;
  useEffect(() => {
    if (!auto || !loaded || started.current) return;
    started.current = true;
    void setUp();
    // Once, as soon as the rows are known.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auto, loaded]);

  const recheck = async (jobId: string) => {
    const row = rows.find((r) => {
      const state = outcomes[r.key];
      return (state?.state === "connect" || state?.state === "options") && state.jobId === jobId;
    });
    if (row?.kind === "composio") await follow(row, jobId).catch(() => undefined);
  };

  return {
    found,
    matchFailed,
    load,
    clots,
    outcomes,
    values,
    setValues,
    running,
    finishing,
    setFinishing,
    recheck,
    setUp,
    /** A row waits for the public address. Said once nothing is running, so what the address starts is never a second batch. */
    needsAddress: !running && unaddressed.length > 0,
    /** There is an address now: what waited for it is set up. */
    addressFound: () => void setUp(unaddressed),
    done,
    wanted,
    toSetUp,
    /** Rows that wait for a value the user has not given. */
    lacking: toSetUp.filter(lacks),
    failed: rows.filter((row) => outcomes[row.key]?.state === "failed"),
    unfinished,
    /** Everything chosen is set up and working, or only still starting: there is nothing to tell or to ask. */
    allWell:
      loaded &&
      !running &&
      rows.every((row) => {
        if (row.kind === "composio" && row.connected) return true;
        const state = outcomes[row.key];
        return state?.state === "done" && (state.caveat === undefined || state.caveat === STARTING);
      }),
  };
}
export type ServiceSetup = ReturnType<typeof useServiceSetup>;

/** The job the integration dialog is finishing; with `retool`, from its options, for the Clot in `scope`. */
interface Finishing {
  jobId: string;
  open: boolean;
  retool?: { name: string; slug: string; scope: string | null };
}

/** The services being set up, a row each, with what each still needs and how it went. */
export function ServiceRows({ setup }: { setup: ServiceSetup }) {
  const { found, matchFailed, load, outcomes, running, finishing, setFinishing, recheck } = setup;
  if (matchFailed) {
    return (
      <div className="flex flex-col items-start gap-3">
        <p role="alert" className="text-body text-primary-ink">
          The services could not be looked up.
        </p>
        <Button type="button" variant="outline" onClick={() => void load()}>
          Try again
        </Button>
      </div>
    );
  }
  if (found === undefined) {
    return (
      <div aria-busy className="flex flex-col gap-4 py-2">
        {[0, 1].map((i) => (
          <Skeleton key={i} className="h-10 w-full bg-muted-strong" />
        ))}
      </div>
    );
  }
  return (
    <>
      {setup.needsAddress ? <AddressNeeded lead="Some of these need this server's public address, where other services reach it." onFound={setup.addressFound} /> : null}
      <ul aria-live="polite" aria-label="Services">
        {found.rows.map((row) => (
          <ServiceItem
            key={row.key}
            row={row}
            outcome={outcomes[row.key]}
            disabled={running || setup.done(row)}
            asks={setup.wanted(row) && !setup.done(row)}
            values={setup.values[row.key] ?? {}}
            onValues={(next) => setup.setValues((all) => ({ ...all, [row.key]: next }))}
            onFinishConnecting={(jobId) => setFinishing({ jobId, open: true })}
            onSetOptions={(jobId, name) => row.kind === "composio" && setFinishing({ jobId, open: true, retool: { name, slug: row.slug, scope: row.scope } })}
          />
        ))}
      </ul>
      <IntegrationDialog
        open={finishing?.open ?? false}
        onOpenChange={(open) => {
          setFinishing((f) => (f ? { ...f, open } : f));
          if (!open && finishing) void recheck(finishing.jobId);
        }}
        {...(finishing?.retool
          ? {
              clot: finishing.retool.scope ?? undefined,
              retool: {
                jobId: finishing.jobId,
                toolkit: { slug: finishing.retool.slug, name: finishing.retool.name, auth: "key" as const },
                // What the import asked for, to start from: the user's own account, read by the team, with no events.
                options: { ...DEFAULT_OPTIONS, audience: "team" as const, selfIsUser: true, events: false, shared: finishing.retool.scope === null },
              },
            }
          : { resume: finishing?.jobId, connectOnly: true })}
        onAdded={() => undefined}
      />
    </>
  );
}

/**
 * Settings' services step: the services of the ticked plugins, for the Clots chosen in the table, set up by one button. A closing
 * "Done" takes its place once there is nothing left to set up.
 */
export function ServicesStep({ onDone, ...options }: ServiceSetupOptions & { onDone: () => void }) {
  const setup = useServiceSetup(options);
  const nothingLeft = setup.found !== undefined && !setup.running && setup.toSetUp.length === 0;
  return (
    <>
      <p className="pb-2 text-label font-normal text-muted-foreground">MCP servers from your plugins. What each value holds is only used once and never shown.</p>
      <div className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1">
        {setup.found && !setup.found.match.composio ? <p className="pb-2 text-label font-normal text-muted-foreground">To connect these through Composio instead, add COMPOSIO_API_KEY under Settings, Integrations, Keys, restart Clots, and import again.</p> : null}
        <ServiceRows setup={setup} />
      </div>
      <div className="flex shrink-0 justify-end py-3.5">
        {nothingLeft || setup.needsAddress ? (
          // While an address is waited for, its own buttons are the ones to press.
          <Button key="done" type="button" variant={setup.needsAddress ? "outline" : "default"} onClick={onDone}>
            Done
          </Button>
        ) : (
          <Button key="set-up" type="button" onClick={() => void setup.setUp()} disabled={setup.running || setup.lacking.length > 0 || setup.toSetUp.length === 0}>
            {setup.failed.length > 0 ? "Retry the failed ones" : "Set them up"}
          </Button>
        )}
      </div>
    </>
  );
}

function ServiceItem({
  row,
  outcome,
  disabled,
  asks,
  values,
  onValues,
  onFinishConnecting,
  onSetOptions,
}: {
  row: ServiceRow;
  outcome?: Outcome;
  disabled: boolean;
  /** Whether it is still to be set up, so its values are asked for. */
  asks: boolean;
  values: Record<string, string>;
  onValues: (values: Record<string, string>) => void;
  onFinishConnecting: (jobId: string) => void;
  onSetOptions: (jobId: string, name: string) => void;
}) {
  const id = useId();
  const problem = row.kind === "mcp" ? row.disabled : undefined;
  const scope = row.scope === null ? "For All Clots" : `For ${labelOfName(row.scope)}`;
  return (
    <li className="flex items-center gap-3 py-2.5">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
      {/* A command row's title is its whole command line: it is what runs, so it is never cut. */}
      <p id={id} className="text-body break-all">
        {row.title}
      </p>
      <p className="text-label font-normal text-muted-foreground">{[row.kind === "composio" ? `From ${row.plugins.join(", ")}` : `From ${row.plugin}`, scope, ...row.notes].join(" · ")}</p>
      {row.kind === "mcp" && row.envNames.length > 0 ? <p className="text-label font-normal text-muted-foreground">Environment: {row.envNames.join(", ")}</p> : null}
      {problem ? <p className="text-label font-normal text-primary-ink">{problem}</p> : null}
      {row.kind === "mcp" && asks
        ? row.needs.map((need) => (
            <label key={need} className="flex items-center gap-2 text-label">
              <span className="w-40 shrink-0 truncate font-mono">{need}</span>
              <Input type="password" autoComplete="off" aria-describedby={id} disabled={disabled} value={values[need] ?? row.service.secrets[need] ?? ""} onChange={(e) => onValues({ ...values, [need]: e.target.value })} />
            </label>
          ))
        : null}
      {outcome ? (
        <p className={outcome.state === "failed" ? "text-label font-normal text-primary-ink" : "flex items-center gap-1.5 text-label font-normal"}>
          {outcome.state === "running" ? <Spinner className="size-3.5 shrink-0" aria-hidden /> : null}
          {outcome.text}
        </p>
      ) : null}
      </div>
      {outcome?.state === "connect" ? (
        <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={() => onFinishConnecting(outcome.jobId)}>
          Finish connecting
        </Button>
      ) : null}
      {outcome?.state === "options" ? (
        <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={() => onSetOptions(outcome.jobId, outcome.name)}>
          Set it up
        </Button>
      ) : null}
    </li>
  );
}
