"use client";

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { BuildingsIcon, GithubLogoIcon, LockSimpleIcon, StarIcon, UserIcon } from "@phosphor-icons/react";
import type { GithubSuggestions, OwnerSuggestion, RepoSuggestion } from "@clots/ui-api-schemas";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { api } from "@/lib/api-client";
import { fuzzy, Highlight } from "./slash-menu";

/** How long typing must pause before GitHub is asked: its search allows 30 calls a minute. */
const PAUSE_MS = 200;
const MAX_ROWS = 8;
const OWNER = /^[A-Za-z0-9-]*$/;
const TEXT = /^[A-Za-z0-9._-]*$/;
const stars = new Intl.NumberFormat("en-US", { notation: "compact" });

/**
 * What the field holds, read as an owner and the text typed after it: `octo` is a name still being typed (no owner yet), `octo/ke` an
 * owner and the start of a repository's name. Undefined when it is not either (an address, say), so nothing is suggested.
 */
export function parseRepoField(value: string): { owner?: string; q: string } | undefined {
  const slash = value.indexOf("/");
  if (slash < 0) return OWNER.test(value) ? { q: value } : undefined;
  const owner = value.slice(0, slash);
  const q = value.slice(slash + 1);
  return owner !== "" && OWNER.test(owner) && TEXT.test(q) ? { owner, q } : undefined;
}

export interface Ranked<T> {
  item: T;
  /** The positions in the shown name that match what was typed. */
  bold: number[];
}

/** Accounts as GitHub found them (its best match first), kept only if the typed letters are in the name in order, the nearest first. */
export function rankOwners(items: OwnerSuggestion[], q: string): Ranked<OwnerSuggestion>[] {
  return items
    .flatMap((item, at) => {
      const m = fuzzy(item.login, q);
      return m ? [{ item, bold: m.bold, score: m.score, at }] : [];
    })
    .sort((a, b) => a.score - b.score || a.at - b.at)
    .map(({ item, bold }) => ({ item, bold }));
}

/** An account's repositories: the most starred first while nothing is typed after the slash, then the best fuzzy match first. */
export function rankRepos(items: RepoSuggestion[], q: string): Ranked<RepoSuggestion>[] {
  return items
    .flatMap((item, at) => {
      const m = fuzzy(item.name, q);
      return m ? [{ item, bold: m.bold, score: q === "" ? 0 : m.score, at }] : [];
    })
    .sort((a, b) => a.score - b.score || b.item.stars - a.item.stars || a.at - b.at)
    .map(({ item, bold }) => ({ item, bold }));
}

type Row = { key: string; value: string; bold: number[] } & ({ owner: OwnerSuggestion } | { repo: RepoSuggestion });

/**
 * The repository field: a text box that suggests as it is typed. First the accounts matching what is typed; picking one writes
 * `owner/` and lists that account's repositories, the most starred while nothing follows the slash and the best fuzzy match once there
 * is. The letters that match are bold, as in the commands menu. Keys: arrows move (nothing is chosen until one is pressed or the pointer
 * is on a row), Enter chooses the one moved to (otherwise it submits the form, as it always did), Tab chooses the first or the one moved
 * to, Escape closes. The field stays an ordinary text box: with no suggestion, or none reachable, what is typed is what is used.
 */
export function RepoPicker({ id, value, onChange, onBlur, invalid, describedBy }: { id: string; value: string; onChange: (value: string) => void; onBlur?: () => void; invalid?: boolean; describedBy?: string }) {
  const parsed = parseRepoField(value);
  const owner = parsed?.owner;
  const q = parsed?.q ?? "";
  const asking = parsed !== undefined && (owner !== undefined || q !== "");
  const [open, setOpen] = useState(false);
  const [moved, setMoved] = useState(-1);
  const [data, setData] = useState<{ owner: string | undefined; result: GithubSuggestions }>();
  const latest = useRef(0);

  // Asks only while the person is typing, never for a value that was filled in.
  useEffect(() => {
    if (!open || !asking) return;
    const mine = ++latest.current;
    const timer = setTimeout(
      () => {
        api<GithubSuggestions>(`/github/suggest?${new URLSearchParams({ ...(owner === undefined ? {} : { owner }), q })}`)
          .then((result) => latest.current === mine && setData({ owner, result }))
          // Without suggestions the field is the plain text box it was.
          .catch(() => latest.current === mine && setData(undefined));
      },
      // Right after an account is picked its repositories are wanted at once.
      owner !== undefined && q === "" ? 0 : PAUSE_MS,
    );
    return () => clearTimeout(timer);
  }, [open, asking, owner, q]);

  const current = data !== undefined && asking && data.owner?.toLowerCase() === owner?.toLowerCase() ? data.result : undefined;
  const rows = useMemo<Row[]>(() => {
    if (!current) return [];
    if (current.kind === "owners") return rankOwners(current.items, q).slice(0, MAX_ROWS).map((r) => ({ key: `o:${r.item.login}`, value: `${r.item.login}/`, bold: r.bold, owner: r.item }));
    return rankRepos(current.items, q).slice(0, MAX_ROWS).map((r) => ({ key: `r:${r.item.fullName}`, value: r.item.fullName, bold: r.bold, repo: r.item }));
  }, [current, q]);
  const note = rows.length === 0 ? current?.note : undefined;
  // A list whose one row is what is already typed has nothing to add (and would cover what is under it).
  const whole = rows.length === 1 && rows[0]!.value.toLowerCase() === value.toLowerCase();
  const visible = open && !whole && (rows.length > 0 || note !== undefined);
  const active = moved < rows.length ? moved : -1;
  const list = `${id}-suggestions`;

  const choose = (row: Row) => {
    onChange(row.value);
    setMoved(-1);
    // An account leaves its repositories to be picked next; a repository is the end of it.
    setOpen("owner" in row);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!visible) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    } else if (rows.length === 0) return;
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setMoved((at) => (e.key === "ArrowDown" ? (at + 1) % rows.length : (Math.max(at, 0) + rows.length - 1) % rows.length));
    } else if (e.key === "Enter" && active >= 0) {
      e.preventDefault();
      choose(rows[active]!);
    } else if (e.key === "Tab" && !e.shiftKey && rows[Math.max(active, 0)]!.value !== value) {
      e.preventDefault();
      choose(rows[Math.max(active, 0)]!);
    }
  };

  return (
    <Popover open={visible}>
      <PopoverAnchor asChild>
        <InputGroup aria-invalid={invalid}>
          <InputGroupAddon>
            <GithubLogoIcon />
          </InputGroupAddon>
          <InputGroupInput
            id={id}
            role="combobox"
            aria-expanded={visible}
            aria-controls={list}
            aria-autocomplete="list"
            aria-activedescendant={visible && active >= 0 ? `${id}-option-${active}` : undefined}
            value={value}
            placeholder="owner/name"
            onChange={(e) => {
              onChange(e.target.value);
              setOpen(true);
              setMoved(-1);
            }}
            onKeyDown={onKeyDown}
            onBlur={() => {
              setOpen(false);
              onBlur?.();
            }}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-invalid={invalid}
            aria-describedby={describedBy}
          />
        </InputGroup>
      </PopoverAnchor>
      <PopoverContent
        align="start"
        // The text box keeps the focus: the list only shows, and a click chooses.
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        onMouseDown={(e) => e.preventDefault()}
        className="w-(--radix-popover-trigger-width) gap-0 p-1.5 shadow-menu"
      >
        {rows.length === 0 ? (
          <p className="px-3 py-2 text-label text-muted-foreground">{note}</p>
        ) : (
          <div id={list} role="listbox" aria-label="Suggestions" className="flex max-h-72 flex-col overflow-y-auto">
            {rows.map((row, i) => (
              <div
                key={row.key}
                id={`${id}-option-${i}`}
                role="option"
                aria-selected={i === active}
                data-selected={i === active}
                onMouseMove={() => i !== active && setMoved(i)}
                onClick={() => choose(row)}
                className="flex min-h-9.5 cursor-default items-center gap-3 rounded-lg px-3 py-1.5 text-body data-[selected=true]:bg-muted"
              >
                {"owner" in row ? <OwnerRow row={row.owner} bold={row.bold} /> : <RepoRow row={row.repo} bold={row.bold} />}
              </div>
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

function OwnerRow({ row, bold }: { row: OwnerSuggestion; bold: number[] }) {
  const Icon = row.type === "Organization" ? BuildingsIcon : UserIcon;
  return (
    <>
      <Icon size={16} aria-hidden className="shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate font-mono text-code">
        <Highlight text={row.login} bold={bold} />
      </span>
      <span className="text-label leading-normal font-normal text-muted-foreground max-md:hidden">{row.type === "Organization" ? "Organization" : "User"}</span>
    </>
  );
}

function RepoRow({ row, bold }: { row: RepoSuggestion; bold: number[] }) {
  const Icon = row.private ? LockSimpleIcon : GithubLogoIcon;
  return (
    <>
      <Icon size={16} aria-hidden className="shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate font-mono text-code">
        <span className="text-muted-foreground">{row.fullName.slice(0, row.fullName.length - row.name.length)}</span>
        <Highlight text={row.name} bold={bold} />
      </span>
      <span className="min-w-0 flex-1 truncate text-label leading-normal font-normal text-muted-foreground max-md:hidden">{row.description}</span>
      <span className="ml-auto flex shrink-0 items-center gap-1 text-label leading-normal font-normal text-muted-foreground">
        <StarIcon size={14} aria-hidden />
        {stars.format(row.stars)}
      </span>
    </>
  );
}
