"use client";

import { useState } from "react";
import { parseSettingValue, type Setting, type SetupTrigger } from "@clots/ui-api-schemas";
import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type { TypedSettings, ToolOptions } from "@/lib/integrations";
import { FieldRow } from "../field-row";

/** A list longer than this has a search box. */
const SEARCH_ABOVE = 8;

const HINTS: Partial<Record<Setting["type"], string>> = { "text-list": "Separate several with commas", "integer-list": "Separate several numbers with commas" };

/** One thing the dialog asks, as a row. Its error shows once it has been typed in. */
export function SettingRow({ id, setting, value, onChange }: { id: string; setting: Setting; value: string | boolean; onChange: (value: string | boolean) => void }) {
  const [edited, setEdited] = useState(false);
  const change = (next: string | boolean) => {
    setEdited(true);
    onChange(next);
  };
  const parsed = parseSettingValue(setting, value);
  const error = edited && !parsed.ok ? parsed.error : undefined;
  const help = [setting.help, HINTS[setting.type]].filter(Boolean).join(" ");
  return (
    <FieldRow label={setting.label} help={help === "" ? undefined : help} htmlFor={id} error={error}>
      {setting.type === "switch" ? (
        <Switch id={id} checked={value === true} onCheckedChange={change} />
      ) : setting.type === "choice" ? (
        <Select value={String(value)} onValueChange={change}>
          <SelectTrigger id={id} className="w-52">
            <SelectValue placeholder="Choose one" />
          </SelectTrigger>
          <SelectContent>
            {(setting.options ?? []).map((option) => (
              <SelectItem key={option} value={option}>
                {option}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <Input id={id} value={String(value)} onChange={(e) => change(e.target.value)} inputMode={setting.type === "integer" || setting.type === "number" ? "decimal" : undefined} autoComplete="off" spellCheck={false} aria-invalid={error !== undefined} className="w-52" />
      )}
    </FieldRow>
  );
}

/** The toolkit's event triggers as a checklist; a checked one shows the settings it requires. */
export function TriggerList({ triggers, chosen, onChange }: { triggers: SetupTrigger[]; chosen: NonNullable<ToolOptions["triggers"]>; onChange: (chosen: NonNullable<ToolOptions["triggers"]>) => void }) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  // A checked one stays in view whatever is searched for: Finish may be waiting for its settings.
  const shown = triggers.filter((t) => chosen[t.slug] !== undefined || needle === "" || `${t.name} ${t.description} ${t.slug}`.toLowerCase().includes(needle));
  const check = (slug: string, on: boolean) => {
    const next: Record<string, TypedSettings> = { ...chosen };
    if (on) next[slug] = {};
    else delete next[slug];
    onChange(next);
  };
  // Takes the height the rows around it leave, and never so little that no trigger shows.
  return (
    <div className="flex min-h-30 flex-1 basis-0 flex-col gap-1">
      {triggers.length > SEARCH_ABOVE ? (
        <InputGroup className="mb-1">
          <InputGroupAddon>
            <MagnifyingGlassIcon aria-hidden />
          </InputGroupAddon>
          <InputGroupInput type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search triggers" aria-label="Search triggers" autoComplete="off" />
        </InputGroup>
      ) : null}
      {/* Focusable: Safari does not make a scroller so, and with every shown checkbox off the keyboard could not reach it. */}
      <ScrollArea className="-mx-5.5 min-h-0 flex-1" viewportProps={{ tabIndex: 0, role: "group", "aria-label": "Trigger results" }}>
        <div className="px-5.5">
          {shown.length === 0 ? <p className="py-2 text-body text-muted-foreground">No trigger matches “{query.trim()}”.</p> : null}
          <ul aria-label="Triggers" className="flex flex-col">
            {shown.map((trigger) => {
              const id = `trigger-${trigger.slug}`;
              const typed = chosen[trigger.slug];
              return (
                <li key={trigger.slug} className="py-1.5">
                  <div className="flex items-start gap-3">
                    <Checkbox id={id} className="mt-0.5" checked={typed !== undefined} disabled={trigger.unsupported} onCheckedChange={(on) => check(trigger.slug, on === true)} />
                    <div className="min-w-0">
                      <Label htmlFor={id} className="text-ui font-[550]">
                        {trigger.name}
                      </Label>
                      {trigger.description ? <p className="mt-px line-clamp-2 text-label leading-normal font-normal text-muted-foreground">{trigger.description}</p> : null}
                      {trigger.unsupported ? <p className="text-label leading-normal font-normal text-foreground-soft">Ask a Clot to set this one up</p> : null}
                    </div>
                  </div>
                  {typed !== undefined && trigger.settings.length > 0 ? (
                    <div className="pl-7">
                      {trigger.settings.map((setting) => (
                        <SettingRow key={setting.name} id={`${id}-${setting.name}`} setting={setting} value={typed[setting.name] ?? ""} onChange={(value) => onChange({ ...chosen, [trigger.slug]: { ...typed, [setting.name]: value } })} />
                      ))}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      </ScrollArea>
    </div>
  );
}
