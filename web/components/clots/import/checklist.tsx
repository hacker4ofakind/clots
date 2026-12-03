"use client";

import { useMemo, useState } from "react";
import { flexRender } from "@tanstack/react-table";
import { getCoreRowModel, useLegacyTable, type LegacyColumnDef, type LegacyRow } from "@tanstack/react-table/legacy";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table";
import { labelOfName } from "@/lib/clots";
import { chosenCount, defaultChoices, importRows, type Choices, type Current, type GroupId, type ImportClot, type ImportRow, type ImportRows, type MemoryRow } from "@/lib/import/rows";
import type { Manifest } from "@/lib/import/scan";
import { cn } from "@/lib/utils";
import { ProjectPicker } from "./project-picker";

const ALL = "__all__";

/** A scope choice, with a value standing for "all" (a select cannot hold an empty value). */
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

/** One line of the table: something to import, or one Clot's project memories. */
type Line = { id: string; group: GroupId; item: ImportRow; memory?: never } | { id: string; group: "memories"; memory: MemoryRow; item?: never };

interface Meta {
  list: ReturnType<typeof useChecklist>;
  clots: string[];
}

const NOTE = "text-label font-normal text-muted-foreground";
const controlId = (id: string) => `import-${id}`;
const canSelect = (line: Line) => line.item !== undefined && line.item.selectable && line.item.disabled === undefined;

function NameCell({ line }: { line: Line }) {
  if (line.memory) {
    return (
      <>
        <p className="truncate text-body">{labelOfName(line.memory.clot)}</p>
        <p className={NOTE}>Memories from one of your projects</p>
      </>
    );
  }
  const row = line.item;
  // A service plugin's "Import its skills too" is the box's own label.
  const [first, ...rest] = row.notes;
  const skillsToo = row.group === "services" && first === "Import its skills too";
  const notes = skillsToo ? rest : row.notes;
  return (
    <>
      <label htmlFor={row.selectable ? controlId(line.id) : undefined} className="block truncate text-body">
        {row.name}
        {skillsToo ? <span className="text-muted-foreground">: Import its skills too</span> : null}
      </label>
      {row.description ? <p className={cn("truncate", NOTE)}>{row.description}</p> : null}
      {row.disabled !== undefined ? <p className="text-label font-normal text-primary-ink">{row.disabled}</p> : null}
      {notes.length > 0 ? <p className={cn("break-words", NOTE)}>{notes.join(" · ")}</p> : null}
    </>
  );
}

function ScopeCell({ line, meta }: { line: Line; meta: Meta }) {
  const { choices, change } = meta.list;
  if (line.memory) {
    const { key, clot, options } = line.memory;
    return <ProjectPicker label={`Project memories for ${labelOfName(clot)}`} value={choices.memories[key] ?? null} options={options} onChange={(folder) => change({ ...choices, memories: { ...choices.memories, [key]: folder } })} />;
  }
  const row = line.item;
  if (!row.scopeable) return <p className={cn("text-right", NOTE)}>All Clots</p>;
  if (!row.selectable) return null;
  return (
    <div className="flex justify-end">
      <ScopeSelect label={`Where ${row.name} goes`} value={choices.scope[row.key] ?? null} clots={meta.clots} onChange={(scope) => change({ ...choices, scope: { ...choices.scope, [row.key]: scope } })} disabled={row.disabled !== undefined} />
    </div>
  );
}

// Outside the component: a column's cell is drawn as a component, which a new function each time would mount afresh.
const columns: LegacyColumnDef<Line, unknown>[] = [
  {
    id: "select",
    cell: ({ row }) =>
      row.original.item?.selectable ? <Checkbox id={controlId(row.id)} className="mt-0.5" checked={row.getIsSelected()} disabled={!row.getCanSelect()} onCheckedChange={(v) => row.toggleSelected(v === true)} /> : null,
  },
  { id: "name", cell: ({ row }) => <NameCell line={row.original} /> },
  { id: "scope", cell: ({ row, table }) => <ScopeCell line={row.original} meta={table.options.meta as unknown as Meta} /> },
];

/** A category's divider row, with the box checking or clearing all of it, and its lines. */
function Category({ id, title, rows, onAll }: { id: GroupId; title: string; rows: LegacyRow<Line>[]; onAll: (keys: string[], value: boolean) => void }) {
  const able = rows.filter((row) => row.getCanSelect());
  const on = able.filter((row) => row.getIsSelected()).length;
  const heading = `import-group-${id}`;
  return (
    <TableBody aria-labelledby={heading} className="border-b last:border-b-0">
      <TableRow className="border-b bg-muted-strong/60 hover:bg-muted-strong/60">
        <TableCell className="rounded-l-control">
          {able.length > 0 ? (
            <Checkbox aria-label={`Select all ${title.toLowerCase()}`} className="bg-card" checked={on === able.length ? true : on > 0 ? "indeterminate" : false} onCheckedChange={(v) => onAll(able.map((row) => row.id), v === true)} />
          ) : null}
        </TableCell>
        <th scope="colgroup" colSpan={2} className="rounded-r-control p-2 text-left align-middle">
          <span id={heading} className="text-section">
            {title}
          </span>
          {id === "services" ? <span className={cn("ml-2", NOTE)}>Their servers are set up after the import.</span> : null}
        </th>
      </TableRow>
      {rows.map((row) => (
        <TableRow key={row.id} data-state={row.getIsSelected() ? "selected" : undefined} className="data-[state=selected]:bg-transparent data-[state=selected]:hover:bg-muted/50">
          {row.getVisibleCells().map((cell) => (
            <TableCell key={cell.id} className={cn("whitespace-normal", cell.column.id === "select" && "align-top", cell.column.id === "name" && "min-w-0")}>
              {flexRender(cell.column.columnDef.cell, cell.getContext())}
            </TableCell>
          ))}
        </TableRow>
      ))}
    </TableBody>
  );
}

/** What was found, as a table by category with no column headers: shadcn's data table on TanStack Table. */
export function ImportChecklist({ list, scopeChoices }: { list: ReturnType<typeof useChecklist>; scopeChoices: string[] }) {
  const { rows, choices, change } = list;
  const groups = useMemo(() => [...rows.groups.map(({ id, title }) => ({ id: id as GroupId, title })), ...(rows.memories.length > 0 ? [{ id: "memories" as GroupId, title: "Project memories" }] : [])], [rows]);
  const lines = useMemo<Line[]>(
    () => [...rows.groups.flatMap((group) => group.rows.map((item): Line => ({ id: item.key, group: group.id, item }))), ...rows.memories.map((memory): Line => ({ id: memory.key, group: "memories", memory }))],
    [rows],
  );
  const selection = Object.fromEntries(lines.filter((line) => canSelect(line) && choices.checked[line.id]).map((line) => [line.id, true as const]));
  const select = (keys: string[], values: Partial<Record<string, boolean>>) => change({ ...choices, checked: { ...choices.checked, ...Object.fromEntries(keys.map((key) => [key, values[key] === true])) } });
  const table = useLegacyTable<Line>({
    data: lines,
    columns,
    getRowId: (line) => line.id,
    getCoreRowModel: getCoreRowModel(),
    enableRowSelection: (row) => canSelect(row.original),
    state: { rowSelection: selection },
    onRowSelectionChange: (next) => select(lines.filter(canSelect).map((line) => line.id), typeof next === "function" ? next(selection) : next),
    meta: { list, clots: scopeChoices } satisfies Meta as never,
  });
  const all = table.getRowModel().rows;
  return (
    <Table aria-label="What to import" className="table-fixed">
      <colgroup>
        <col className="w-8" />
        <col />
        <col className="w-40" />
      </colgroup>
      {groups.map((group) => (
        <Category key={group.id} id={group.id} title={group.title} rows={all.filter((row) => row.original.group === group.id)} onAll={(keys, value) => select(keys, Object.fromEntries(keys.map((key) => [key, value])))} />
      ))}
    </Table>
  );
}
