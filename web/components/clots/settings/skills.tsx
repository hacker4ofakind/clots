"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { TrashIcon } from "@phosphor-icons/react";
import type { ImportStatus, PluginsResponse, PluginView, RulesResponse, RuleView, SkillsResponse, SkillView } from "@clots/ui-api-schemas";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api-client";
import { labelOfName } from "@/lib/clots";
import type { Current, ImportClot } from "@/lib/import/rows";
import type { Manifest } from "@/lib/import/scan";
import type { Overview } from "@/lib/integrations";
import { readableError } from "@/lib/readable-error";
import { useAppState } from "../app-state";
import { ConfirmDialog } from "../confirm-dialog";
import { PageHeader } from "../field-row";
import { ImportDialog } from "../import/import-dialog";
import { PickerCard } from "../import/picker-card";
import { ListCard, ListRow } from "../list-card";
import { Section } from "./section";

interface Data {
  plugins: PluginView[];
  skills: SkillView[];
  rules: RuleView[];
  tools: Overview["tools"];
}

/** What is about to be removed, as the confirm step words it. */
interface Removal {
  title: string;
  description: string;
  label: string;
  path: string;
  done: string;
}

const scopeName = (x: { scope: "all" | "clot"; clot?: string }): string => (x.scope === "all" || !x.clot ? "All Clots" : x.clot.split(", ").map(labelOfName).join(", "));
/** "{scope} stops seeing it…": "Every Clot" when it was for all of them. */
const stopsSeeing = (x: { scope: "all" | "clot"; clot?: string }) => `${x.scope === "all" || !x.clot ? "Every Clot" : scopeName(x)} stops seeing it at the next session. Send /close to apply now.`;
const checked = (at: number) => new Date(at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

const skillPath = (s: SkillView) => {
  if (s.source === "imported") return `/skills/imported/${s.type}?name=${encodeURIComponent(s.name)}${s.scope === "clot" ? `&clot=${encodeURIComponent(s.clot ?? "")}` : ""}`;
  return s.scope === "all" ? `/skills/all/${encodeURIComponent(s.name)}` : `/clots/${encodeURIComponent(s.clot ?? "")}/skills/${encodeURIComponent(s.name)}`;
};

function RowSkeletons() {
  return (
    <ListCard>
      {[0, 1].map((i) => (
        <ListRow key={i} className="py-3">
          <div className="flex flex-1 flex-col gap-1.5">
            <Skeleton className="h-4 w-40 bg-muted-strong" />
            <Skeleton className="h-3.5 w-72 bg-muted-strong" />
          </div>
        </ListRow>
      ))}
    </ListCard>
  );
}

function List<T>({ items, empty, children }: { items: T[] | undefined; empty: string; children: (item: T) => ReactNode }) {
  if (items === undefined) return <RowSkeletons />;
  if (items.length === 0) return <p className="text-body text-muted-foreground">{empty}</p>;
  return <ListCard>{items.map(children)}</ListCard>;
}

/**
 * Settings, Skills and plugins: what was imported from the user's Claude Code setup (plugins, skills, agents, commands and rules)
 * and the skills they taught in the live view, with the import itself. What is removed is gone at each Clot's next session.
 */
export function SkillSettings() {
  const { clots } = useAppState();
  const [data, setData] = useState<Data>();
  const [failed, setFailed] = useState(false);
  const [removal, setRemoval] = useState<Removal>();
  // The folder just scanned: the import dialog is open while there is one.
  const [scanned, setScanned] = useState<Manifest>();
  const [job, setJob] = useState<string>();
  const [updating, setUpdating] = useState<string>();

  const load = useCallback(async () => {
    try {
      const [plugins, skills, rules, overview] = await Promise.all([api<PluginsResponse>("/plugins"), api<SkillsResponse>("/skills"), api<RulesResponse>("/rules"), api<Overview>("/integrations").catch(() => undefined)]);
      setData({ plugins: plugins.plugins, skills: skills.skills, rules: rules.rules, tools: overview?.tools ?? [] });
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- a fetch on mount: the state is set after the await, not in the effect's own run
  useEffect(() => void load(), [load]);
  useEffect(() => {
    const onVisible = () => document.visibilityState === "visible" && void load();
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [load]);

  // An import the daemon took: its rows appear as they come in, also after the dialog is closed.
  useEffect(() => {
    if (job === undefined) return;
    const timer = setInterval(() => {
      void api<ImportStatus>(`/import/${encodeURIComponent(job)}`).then(
        (status) => {
          void load();
          if (status.state === "done") setJob(undefined);
        },
        (e: { status?: number }) => e.status === 404 && setJob(undefined),
      );
    }, 3000);
    return () => clearInterval(timer);
  }, [job, load]);

  const remove = async ({ path, done }: Removal) => {
    try {
      await api(path, { method: "DELETE" });
      toast(done);
    } catch (e) {
      toast(readableError(e, "That could not be removed."));
    }
    await load();
  };

  const update = async (plugin: PluginView) => {
    setUpdating(plugin.name);
    try {
      await api(`/plugins/${encodeURIComponent(plugin.name)}/update`, { method: "POST", body: {} });
      toast(`Updated ${plugin.name}.`);
    } catch (e) {
      toast(readableError(e, "It could not be updated."));
    }
    await load();
    setUpdating(undefined);
  };

  const importClots = useMemo<ImportClot[]>(() => clots.map((c) => ({ name: c.name, repository: c.repository })), [clots]);
  const current = useMemo<Current>(() => ({ plugins: data?.plugins ?? [], skills: data?.skills ?? [], tools: data?.tools ?? [], rules: data?.rules ?? [] }), [data]);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Skills and plugins" />
      {failed ? (
        <p role="alert" className="text-body text-primary-ink">
          The skills could not be loaded. Reload the page to try again.
        </p>
      ) : null}

      <Section title="Import from Claude Code">
        <div className="flex flex-col items-start gap-3">
          <p className="text-body text-muted-foreground">Plugins, skills, rules and project memories from your computer.</p>
          <PickerCard disabled={data === undefined || clots.length === 0} onScanned={setScanned} />
          <p aria-live="polite" className="text-label font-normal text-muted-foreground empty:hidden">
            {job === undefined ? "" : "Importing…"}
          </p>
        </div>
      </Section>

      <Section title="Plugins">
        <List items={data?.plugins} empty="No plugin is imported.">
          {(plugin) => (
            <ListRow key={plugin.name} className="items-start gap-3.5 py-3">
              <div className="min-w-0 flex-1">
                <p className="truncate font-mono text-code">{plugin.name}</p>
                <p className="text-label font-normal break-words text-muted-foreground">
                  {[plugin.origin, plugin.kind === "git" ? `Updates automatically${plugin.checkedAt ? `, checked ${checked(plugin.checkedAt)}` : ""}` : "Doesn't update", scopeName(plugin), plugin.requiredBy ? `Needed by ${plugin.requiredBy.join(", ")}` : undefined].filter(Boolean).join(" · ")}
                </p>
                {plugin.checkError ? <p className="text-label font-normal text-primary-ink">Couldn&apos;t check for updates: {plugin.checkError}</p> : null}
                {plugin.syncErrors?.map((error) => (
                  <p key={error.clot} className="text-label font-normal text-primary-ink">
                    Not in {labelOfName(error.clot)}: {error.reason}
                  </p>
                ))}
                {plugin.held ? (
                  <div className="mt-1 flex items-center gap-3">
                    <p className="text-label font-normal">Update {plugin.held.version} is waiting: it adds hooks or MCP servers</p>
                    <Button type="button" variant="outline" size="sm" disabled={updating === plugin.name} onClick={() => void update(plugin)}>
                      Update
                    </Button>
                  </div>
                ) : null}
              </div>
              {plugin.requiredBy ? null : (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={`Remove ${plugin.name}`}
                  onClick={() =>
                    setRemoval({
                      title: `Remove ${plugin.name}?`,
                      description: `${stopsSeeing(plugin)}${plugin.removes ? ` ${plugin.removes.join(", ")} ${plugin.removes.length === 1 ? "goes" : "go"} with it.` : ""}`,
                      label: "Remove",
                      path: `/plugins/${encodeURIComponent(plugin.name)}`,
                      done: `Removed ${plugin.name}.`,
                    })
                  }
                >
                  <TrashIcon />
                </Button>
              )}
            </ListRow>
          )}
        </List>
      </Section>

      <Section title="Skills">
        <List items={data?.skills} empty="No skills yet. Import some, or press Teach in a Clot's browser, do a task once, and save what it learns.">
          {(s) => (
            <ListRow key={`${s.source}:${s.type}:${s.scope}:${s.clot ?? ""}:${s.name}`} className="gap-3.5 py-3">
              <div className="min-w-0 flex-1">
                <p className="flex items-center gap-2">
                  <span className="truncate font-mono text-code">{s.name}</span>
                  <Badge variant="secondary">{s.source === "imported" ? "Imported" : "Taught"}</Badge>
                  {s.type === "skill" ? null : <Badge variant="outline">{s.type === "agent" ? "Agent" : "Command"}</Badge>}
                  <span className="shrink-0 text-label font-normal text-muted-foreground">{scopeName(s)}</span>
                </p>
                {s.description ? <p className="text-label font-normal text-muted-foreground">{s.description}</p> : null}
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Delete ${s.name}`}
                onClick={() =>
                  setRemoval({
                    title: `Delete ${s.name}?`,
                    description: s.source === "imported" ? stopsSeeing(s) : s.scope === "all" ? "Every Clot loses it from its next turn." : `${labelOfName(s.clot ?? "The Clot")} loses it from its next turn.`,
                    label: "Delete",
                    path: skillPath(s),
                    done: `Deleted the ${s.type} ${s.name}.`,
                  })
                }
              >
                <TrashIcon />
              </Button>
            </ListRow>
          )}
        </List>
      </Section>

      <Section title="Rules">
        <List items={data?.rules} empty="No rule is imported.">
          {(rule) => (
            <ListRow key={rule.path} className="gap-3.5 py-3">
              <div className="min-w-0 flex-1">
                <p className="truncate font-mono text-code">{rule.path}</p>
                <p className="truncate text-label font-normal text-muted-foreground">{rule.firstLine}</p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Remove ${rule.path}`}
                onClick={() => setRemoval({ title: `Remove ${rule.path}?`, description: `${rule.path}: Clots stop following it at their next session. Send /close to apply now.`, label: "Remove", path: `/rules?path=${encodeURIComponent(rule.path)}`, done: `Removed ${rule.path}.` })}
              >
                <TrashIcon />
              </Button>
            </ListRow>
          )}
        </List>
      </Section>

      <ConfirmDialog
        open={removal !== undefined}
        onOpenChange={(open) => !open && setRemoval(undefined)}
        title={removal?.title ?? ""}
        description={removal?.description ?? ""}
        confirmLabel={removal?.label ?? "Remove"}
        onConfirm={() => {
          const target = removal;
          setRemoval(undefined);
          if (target) void remove(target);
        }}
      />
      <ImportDialog
        manifest={scanned}
        onClose={() => {
          setScanned(undefined);
          void load();
        }}
        clots={importClots}
        current={current}
        onAccepted={setJob}
      />
    </div>
  );
}
