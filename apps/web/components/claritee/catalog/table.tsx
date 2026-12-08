"use client";

import { useMemo, useState } from "react";
import { getCoreRowModel, getFilteredRowModel, getSortedRowModel, useLegacyTable, type LegacyColumnDef } from "@tanstack/react-table/legacy";
import { ArrowDownIcon, ArrowUpIcon } from "@phosphor-icons/react";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";

type Row = Record<string, unknown>;

const show = (v: unknown): string => (v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));
const MAX_ROWS = 2000;

/** The value of a column in a row: the key named exactly, else the key that differs only in case or in `_` and spaces, so `columns=PR+Title` finds `pr` and `title` and the header keeps the words as written. */
const flat = (s: string) => s.toLowerCase().replace(/[\s_]+/g, "");
function cell(row: Row, name: string): unknown {
  if (name in row) return row[name];
  const key = Object.keys(row).find((k) => flat(k) === flat(name));
  return key === undefined ? undefined : row[key];
}

/** Sortable on every column and filterable by text, on TanStack Table with shadcn's Table. */
export function ClTable({ data, columns, radius }: { data: Row[]; columns: string[] | undefined; radius: string }) {
  const rows = useMemo(() => data.slice(0, MAX_ROWS).filter((r) => r !== null && typeof r === "object"), [data]);
  const names = useMemo(() => (columns && columns.length > 0 ? columns : Array.from(new Set(rows.flatMap((r) => Object.keys(r))))), [columns, rows]);
  const defs = useMemo<LegacyColumnDef<Row, unknown>[]>(() => names.map((n) => ({ id: n, accessorFn: (r: Row) => cell(r, n), header: n, cell: (c) => show(c.getValue()) })), [names]);
  const [filter, setFilter] = useState("");
  const table = useLegacyTable<Row>({
    data: rows,
    columns: defs,
    state: { globalFilter: filter },
    onGlobalFilterChange: setFilter,
    globalFilterFn: (row, _id, value) => names.some((n) => show(cell(row.original, n)).toLowerCase().includes(String(value).toLowerCase())),
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
  });
  return (
    <div data-cl="Table" className="flex w-full flex-col gap-2">
      {rows.length > 5 ? <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter" aria-label="Filter rows" className="h-8 max-w-48" /> : null}
      <div className="overflow-hidden border" style={{ borderRadius: radius }}>
        <Table>
          <TableHeader>
            {table.getHeaderGroups().map((g) => (
              <TableRow key={g.id}>
                {g.headers.map((h) => {
                  const sorted = h.column.getIsSorted();
                  return (
                    <TableHead key={h.id} aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : "none"} className="text-label text-muted-foreground">
                      <button type="button" className={cn("inline-flex items-center gap-1 font-semibold", sorted && "text-foreground")} onClick={h.column.getToggleSortingHandler()}>
                        {String(h.column.columnDef.header)}
                        {sorted === "asc" ? <ArrowUpIcon size={12} aria-hidden /> : sorted === "desc" ? <ArrowDownIcon size={12} aria-hidden /> : null}
                      </button>
                    </TableHead>
                  );
                })}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {table.getRowModel().rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={names.length || 1} className="text-center text-muted-foreground">
                  No rows
                </TableCell>
              </TableRow>
            ) : (
              table.getRowModel().rows.map((row) => (
                <TableRow key={row.id}>
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id} className="text-body">
                      {show(cell.getValue())}
                    </TableCell>
                  ))}
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
