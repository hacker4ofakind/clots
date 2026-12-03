"use client";

import { useRef, useState } from "react";
import { CaretUpDownIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { MemoryRow } from "@/lib/import/rows";
import { cn } from "@/lib/utils";

const NONE = "__none__";

/** One line which, too long, loses its start: that is where project paths and folder names are alike. */
function FromTheFront({ text, className }: { text: string; className?: string }) {
  return (
    // Right to left puts the cut at the start; the text itself still reads left to right.
    <span className={cn("block truncate text-left [direction:rtl]", className)}>
      <bdi dir="ltr">{text}</bdi>
    </span>
  );
}

/** Which project folder's memories a Clot gets: a searchable list showing each folder's name over the path above it, or "None". */
export function ProjectPicker({ label, value, options, onChange }: { label: string; value: string | null; options: MemoryRow["options"]; onChange: (folder: string | null) => void }) {
  const [open, setOpen] = useState(false);
  // The dialog the picker is in: the list stays inside it.
  const [dialog, setDialog] = useState<Element | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const chosen = options.find((option) => option.folder === value);
  const choose = (folder: string | null) => {
    onChange(folder);
    setOpen(false);
  };
  return (
    // Modal, so that the list scrolls inside a dialog, which otherwise holds every scroll to itself.
    <Popover
      modal
      open={open}
      onOpenChange={(next) => {
        if (next) setDialog(trigger.current?.closest("[data-slot=dialog-content]") ?? null);
        setOpen(next);
      }}
    >
      <PopoverTrigger asChild>
        <Button ref={trigger} type="button" variant="outline" size="sm" role="combobox" aria-expanded={open} aria-label={label} className="w-full justify-between font-normal">
          {chosen && !chosen.parent ? <FromTheFront text={chosen.name} className="min-w-0" /> : <span className="truncate">{chosen?.name ?? "None"}</span>}
          <CaretUpDownIcon className="shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" collisionBoundary={dialog ?? undefined} collisionPadding={12} className="max-h-(--radix-popover-content-available-height) w-80 gap-0 overflow-hidden p-0">
        <Command>
          <CommandInput placeholder="Search projects" aria-label="Search projects" />
          <CommandList className="max-h-[min(16rem,calc(var(--radix-popover-content-available-height)-3.25rem))]">
            <CommandEmpty>No project found.</CommandEmpty>
            <CommandGroup>
              <CommandItem value={NONE} keywords={["None"]} data-checked={value === null} onSelect={() => choose(null)}>
                None
              </CommandItem>
              {options.map((option) => (
                <CommandItem key={option.folder} value={option.folder} keywords={[option.name, option.parent]} data-checked={option.folder === value} onSelect={() => choose(option.folder)}>
                  <span className="min-w-0 flex-1">
                    {option.parent ? (
                      <>
                        <span className="block truncate">{option.name}</span>
                        <FromTheFront text={option.parent} className="text-label font-normal text-muted-foreground" />
                      </>
                    ) : (
                      // A folder whose path is not known goes by its own name, which starts like all the others.
                      <FromTheFront text={option.name} />
                    )}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
