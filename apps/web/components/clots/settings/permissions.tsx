"use client";

import { useEffect, useId, useRef, useState } from "react";
import { PlusIcon, TrashIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { toast } from "sonner";
import { CONNECTOR_RULE, isConnectorTool, normaliseRule, parseRule, PERMISSION_NOTE_MAX, permissionsViewSchema, ruleKey, type PermissionAction, type PermissionEntry, type PermissionsView } from "@clots/ui-api-schemas";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiParsed } from "@/lib/api-client";
import { labelOfName } from "@/lib/clots";
import { readableError } from "@/lib/readable-error";
import { useLoad } from "@/lib/use-load";
import { cn } from "@/lib/utils";
import { useAppState } from "../app-state";
import { ConfirmDialog } from "../confirm-dialog";
import { PageHeader } from "../field-row";
import { ListCard, ListRow } from "../list-card";
import { LoadFailed } from "../load-failed";
import { Segmented } from "../segmented";
import { Section } from "./section";
import { PermissionsSkeleton, RULE_COLUMNS, RULE_NOTE_CELL } from "./settings-skeletons";

const ACTIONS: { value: PermissionAction; label: string }[] = [
  { value: "ask", label: "Ask" },
  { value: "deny", label: "Deny" },
];

const scopeName = (clot: string | undefined) => (clot === undefined ? "All Clots" : labelOfName(clot));

const sameRule = (a: PermissionEntry, b: PermissionEntry) => ruleKey(a) === ruleKey(b);

/** The row that adds a rule to one scope, checked as it is typed with the parser the daemon uses. */
function AddRule({ clot, listed, onAdd }: { clot: string | undefined; listed: PermissionEntry[]; onAdd: (entry: PermissionEntry) => Promise<boolean> }) {
  const [rule, setRule] = useState("");
  const [action, setAction] = useState<PermissionAction>("ask");
  const [note, setNote] = useState("");
  const errorId = useId();
  const scope = scopeName(clot);
  const parsed = rule.trim() === "" ? undefined : parseRule(rule);
  const error = parsed === undefined ? undefined : "error" in parsed ? parsed.error : listed.some((r) => r.rule === normaliseRule(rule)) ? "That rule is already listed." : isConnectorTool(rule.trim()) ? CONNECTOR_RULE : undefined;

  return (
    <form
      // Where the rows are two lines, the rule's box takes the first one whole.
      className={cn(RULE_COLUMNS, "grid-cols-[6.5rem_minmax(0,1fr)_2.25rem]")}
      onSubmit={(event) => {
        event.preventDefault();
        if (parsed === undefined || error !== undefined) return;
        void onAdd({ rule: normaliseRule(rule), action, ...(clot === undefined ? {} : { clot }), ...(note.trim() ? { note: note.trim() } : {}) }).then((added) => {
          if (!added) return;
          setRule("");
          setNote("");
        });
      }}
    >
      <Input aria-label={`New rule for ${scope}`} aria-invalid={error !== undefined} aria-describedby={error === undefined ? undefined : errorId} value={rule} onChange={(e) => setRule(e.target.value)} placeholder="Bash(npm publish:*)" spellCheck={false} autoComplete="off" className="font-mono @max-xl:col-span-full md:text-code" />
      <Segmented label={`Action of the new rule for ${scope}`} value={action} options={ACTIONS} onValueChange={setAction} />
      <Input aria-label={`Note of the new rule for ${scope}`} value={note} onChange={(e) => setNote(e.target.value)} maxLength={PERMISSION_NOTE_MAX} placeholder="Note (optional)" />
      <Button type="submit" variant="outline" size="icon" aria-label={`Add rule for ${scope}`} disabled={parsed === undefined || error !== undefined}>
        <PlusIcon />
      </Button>
      {error === undefined ? null : (
        <p id={errorId} role="alert" className="col-span-full -mt-1.5 text-caption text-primary-ink">
          {error}
        </p>
      )}
    </form>
  );
}

function RuleRow({ entry, onAction, onRemove }: { entry: PermissionEntry; onAction: (action: PermissionAction) => void; onRemove: () => void }) {
  return (
    <ListRow className="p-2" data-rule={entry.rule}>
      <div className={cn(RULE_COLUMNS, "@max-xl:gap-y-1")}>
        <span className="font-mono text-code break-words">{entry.rule}</span>
        <Segmented label={`Action of ${entry.rule}`} value={entry.action} options={ACTIONS} onValueChange={onAction} />
        <span className={cn(RULE_NOTE_CELL, "text-label font-normal break-words text-muted-foreground @max-xl:empty:hidden")}>{isConnectorTool(entry.rule) ? ["No longer used", entry.note].filter(Boolean).join(" · ") : entry.note}</span>
        <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${entry.rule}`} onClick={onRemove}>
          <TrashIcon />
        </Button>
      </div>
    </ListRow>
  );
}

/**
 * Settings, Permissions: the ask and deny rules, those of every Clot and each Clot's own. The user's edits apply at once, in either
 * direction; a Clot's loosening is what has to ask.
 */
export function PermissionSettings() {
  const { subscribe } = useAppState();
  const { data, setData, status, failure, retrying, retry, reload } = useLoad<PermissionsView>(() => apiParsed(permissionsViewSchema, "/permissions"));
  const [removal, setRemoval] = useState<PermissionEntry>();
  // One save at a time: each is made against the version the one before it answered with.
  const saving = useRef(false);

  // A Clot's own change, a yes to one, or a hand edit of the file.
  useEffect(() => subscribe((event) => event.type === "config.changed" && void reload()), [subscribe, reload]);

  const save = async (change: (rules: PermissionEntry[]) => PermissionEntry[]): Promise<boolean> => {
    if (saving.current || !data) return false;
    saving.current = true;
    try {
      setData(await apiParsed(permissionsViewSchema, "/permissions", { method: "PUT", body: { rules: change(data.rules), version: data.version } }));
      return true;
    } catch (e) {
      toast(readableError(e, "That could not be saved."));
      await reload();
      return false;
    } finally {
      saving.current = false;
    }
  };

  const table = (clot: string | undefined, rules: PermissionEntry[]) => (
    <Section key={clot ?? "*"} title={scopeName(clot)}>
      <ListCard>
        {rules.length === 0 ? (
          <ListRow className="min-h-13 p-2 text-body text-muted-foreground">{clot === undefined ? "No rule for every Clot." : "No rules of its own."}</ListRow>
        ) : (
          rules.map((entry) => (
            <RuleRow key={entry.rule} entry={entry} onAction={(action) => void save((all) => all.map((r) => (sameRule(r, entry) ? { ...r, action } : r)))} onRemove={() => setRemoval(entry)} />
          ))
        )}
        <ListRow className="p-2">
          <AddRule clot={clot} listed={rules} onAdd={(entry) => save((all) => [...all, entry])} />
        </ListRow>
      </ListCard>
    </Section>
  );

  const orphans = data?.rules.filter((r) => r.clot !== undefined && !data.clots.includes(r.clot)) ?? [];

  return (
    <div className="@container flex flex-col gap-6">
      <div className="flex flex-col gap-1.5">
        <PageHeader title="Permissions" />
        <p className="text-body text-muted-foreground">Before a Clot does what a rule covers, it asks you or is refused.</p>
      </div>
      {status === "loading" ? (
        <PermissionsSkeleton />
      ) : data === undefined ? (
        <LoadFailed message={failure ?? "Couldn't load this page."} retrying={retrying} onRetry={() => void retry()} />
      ) : (
        <>
          {data.skipped.length === 0 ? null : (
            <Alert>
              <WarningCircleIcon aria-hidden />
              <AlertTitle>{data.skipped.length === 1 ? "A rule in clots.config.json is not applied" : "Some rules in clots.config.json are not applied"}</AlertTitle>
              <AlertDescription>
                <ul className="list-disc pl-4">
                  {data.skipped.map((s, i) => (
                    <li key={i}>
                      <code className="font-mono text-code break-all">{s.rule}</code>
                      {s.clot === undefined ? "" : ` (${labelOfName(s.clot)})`}: {s.error}
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}
          {table(
            undefined,
            data.rules
              .filter((r) => r.clot === undefined)
              .map((r) => {
                const out = (data.exclusions ?? []).filter((x) => x.rule === r.rule).map((x) => labelOfName(x.clot));
                return out.length === 0 ? r : { ...r, note: [`Not for ${out.join(", ")}`, r.note].filter(Boolean).join(" · ") };
              }),
          )}
          {data.clots.map((clot) =>
            table(
              clot,
              data.rules.filter((r) => r.clot === clot),
            ),
          )}
          {orphans.length === 0 ? null : (
            <Section title="No Clot">
              <p className="text-label font-normal text-muted-foreground">These name a Clot that does not exist, so they bind nothing.</p>
              <ListCard>
                {orphans.map((entry) => (
                  <RuleRow key={ruleKey(entry)} entry={{ ...entry, note: [`For ${entry.clot}`, entry.note].filter(Boolean).join(" · ") }} onAction={(action) => void save((all) => all.map((r) => (sameRule(r, entry) ? { ...r, action } : r)))} onRemove={() => setRemoval(entry)} />
                ))}
              </ListCard>
            </Section>
          )}
        </>
      )}

      <ConfirmDialog
        open={removal !== undefined}
        onOpenChange={(open) => !open && setRemoval(undefined)}
        title="Remove this rule?"
        description={
          removal ? (
            <>
              <code className="font-mono break-all">{removal.rule}</code> stops applying to {removal.clot === undefined ? "every Clot" : labelOfName(removal.clot)} at once.
            </>
          ) : (
            ""
          )
        }
        confirmLabel="Remove"
        onConfirm={() => {
          const target = removal;
          setRemoval(undefined);
          if (target) void save((all) => all.filter((r) => !sameRule(r, target)));
        }}
      />
    </div>
  );
}
