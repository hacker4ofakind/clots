"use client";

import { useId, useMemo, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { labelOfName } from "@/lib/clots";
import { chosenCount, defaultChoices, importRows, type Choices, type Current, type ImportClot, type ImportRow, type ImportRows } from "@/lib/import/rows";
import type { Manifest } from "@/lib/import/scan";

const ALL = "__all__";
const NONE = "__none__";

/** A scope or folder choice, with a value standing for "none" (a select cannot hold an empty value). */
export function ScopeSelect({ label, value, clots, onChange, disabled }: { label: string; value: string | null; clots: string[]; onChange: (value: string | null) => void; disabled?: boolean }) {
  return (
    <Select value={value ?? ALL} onValueChange={(v) => onChange(v === ALL ? null : v)} disabled={disabled}>
      <SelectTrigger size="sm" aria-label={label} className="w-36 shrink-0">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ALL}>All Clots</SelectItem>
        {clots.map((clot) => (
          <SelectItem key={clot} value={clot}>
            {labelOfName(clot)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function GroupHeading({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex items-center justify-between pt-3 pb-1">
      <h3 className="text-section">{title}</h3>
      {children}
    </div>
  );
}

function Row({ row, checked, scope, clots, onChecked, onScope }: { row: ImportRow; checked: boolean; scope: string | null; clots: string[]; onChecked: (v: boolean) => void; onScope: (v: string | null) => void }) {
  const id = useId();
  const unavailable = row.disabled !== undefined;
  // A service plugin's "Import its skills too" is the box's own label.
  const [first, ...rest] = row.notes;
  const skillsToo = row.group === "services" && first === "Import its skills too";
  const notes = skillsToo ? rest : row.notes;
  return (
    <li className="flex items-start gap-3 py-2 not-first:border-t">
      {row.selectable ? <Checkbox id={id} className="mt-0.5" checked={checked && !unavailable} disabled={unavailable} onCheckedChange={(v) => onChecked(v === true)} /> : <span aria-hidden className="size-4 shrink-0" />}
      <div className="min-w-0 flex-1">
        <label htmlFor={row.selectable ? id : undefined} className="block truncate text-body">
          {row.name}
          {skillsToo ? <span className="text-muted-foreground">: Import its skills too</span> : null}
        </label>
        {row.description ? <p className="truncate text-label font-normal text-muted-foreground">{row.description}</p> : null}
        {unavailable ? <p className="text-label font-normal text-primary-ink">{row.disabled}</p> : null}
        {notes.length > 0 ? <p className="text-label font-normal text-muted-foreground">{notes.join(" · ")}</p> : null}
      </div>
      {row.scopeable ? row.selectable ? <ScopeSelect label={`Where ${row.name} goes`} value={scope} clots={clots} onChange={onScope} disabled={unavailable} /> : null : <span className="shrink-0 text-label font-normal text-muted-foreground">All Clots</span>}
    </li>
  );
}

export interface ChecklistState {
  rows: ImportRows;
  choices: Choices;
}

/** The checklist of what was found, with where each item goes. It keeps the choices and gives them back as they change. */
export function useChecklist(manifest: Manifest, clots: ImportClot[], current: Current) {
  const rows = useMemo(() => importRows(manifest, clots, current), [manifest, clots, current]);
  const [choices, setChoices] = useState<Choices>(() => defaultChoices(rows));
  const [changed, setChanged] = useState(false);
  const change = (next: Choices) => {
    setChoices(next);
    setChanged(true);
  };
  return { rows, choices, change, changed, count: chosenCount(rows, choices) };
}

export function ImportChecklist({ list, scopeChoices }: { list: ReturnType<typeof useChecklist>; scopeChoices: string[] }) {
  const { rows, choices, change } = list;
  const setAll = (group: ImportRows["groups"][number], value: boolean) =>
    change({ ...choices, checked: { ...choices.checked, ...Object.fromEntries(group.rows.filter((r) => r.selectable && !r.disabled).map((r) => [r.key, value])) } });
  return (
    <div className="flex flex-col pb-1">
      {rows.groups.map((group) => (
        <section key={group.id} aria-label={group.title}>
          <GroupHeading title={group.title}>
            {group.rows.some((r) => r.selectable && !r.disabled) ? (
              <div className="flex gap-1">
                <Button type="button" variant="ghost" size="sm" aria-label={`Select all ${group.title.toLowerCase()}`} onClick={() => setAll(group, true)}>
                  All
                </Button>
                <Button type="button" variant="ghost" size="sm" aria-label={`Select no ${group.title.toLowerCase()}`} onClick={() => setAll(group, false)}>
                  None
                </Button>
              </div>
            ) : null}
          </GroupHeading>
          {group.id === "services" ? <p className="text-label font-normal text-muted-foreground">Their servers are set up after the import.</p> : null}
          <ul>
            {group.rows.map((row) => (
              <Row
                key={row.key}
                row={row}
                checked={choices.checked[row.key] ?? false}
                scope={choices.scope[row.key] ?? null}
                clots={scopeChoices}
                onChecked={(v) => change({ ...choices, checked: { ...choices.checked, [row.key]: v } })}
                onScope={(v) => change({ ...choices, scope: { ...choices.scope, [row.key]: v } })}
              />
            ))}
          </ul>
        </section>
      ))}
      {rows.memories.length > 0 ? (
        <section aria-label="Project memories">
          <GroupHeading title="Project memories" />
          <ul>
            {rows.memories.map((row) => (
              <li key={row.key} className="flex items-center justify-between gap-3 py-2 not-first:border-t">
                <span className="min-w-0 truncate text-body">{labelOfName(row.clot)}</span>
                <Select value={choices.memories[row.key] ?? NONE} onValueChange={(v) => change({ ...choices, memories: { ...choices.memories, [row.key]: v === NONE ? null : v } })}>
                  <SelectTrigger size="sm" aria-label={`Project memories for ${labelOfName(row.clot)}`} className="w-72 shrink-0">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>None</SelectItem>
                    {row.options.map((option) => (
                      <SelectItem key={option.folder} value={option.folder}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
