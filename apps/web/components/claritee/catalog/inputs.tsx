"use client";

import { useEffect, useState } from "react";
import { CalendarBlankIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import type { Ctx, Impl, ItemInfo, Resolved } from "../ctx";
import { boxProps, events, str } from "./shared";

/** What an input holds before the user touches it, as the text a submit sends. */
export function initialValue(component: string, r: Resolved): string {
  if (component === "Checkbox" || component === "Switch") return r.flags.has("checked") || r.values.checked === true ? "yes" : "no";
  if (component === "Slider") return String(Number(r.values.value ?? r.values.min ?? 0));
  return str(r.values.value);
}

/** Records an input for the submit while the widget is drawn (not when the input mounts), so one in a tab that is not showing still counts. */
export function registerInput(ctx: Ctx, name: string | undefined, component: string, r: Resolved): void {
  if (name === undefined) return;
  if (!ctx.form.order.includes(name)) ctx.form.order.push(name);
  const initial = initialValue(component, r);
  // A new default (a dynamic `value` or `checked` changed) replaces what is held, also for an input in a tab that is not showing; a draw with the same default keeps the edit.
  if (!ctx.form.values.has(name) || (ctx.form.defaults.has(name) && ctx.form.defaults.get(name) !== initial)) ctx.form.values.set(name, initial);
  ctx.form.defaults.set(name, initial);
}

/** The value an input shows: what it was sent as once the widget is submitted, else its own state, which follows `value=[…]` when that changes. */
function useField(ctx: Ctx, name: string | undefined, initial: string, dynamic: boolean): { value: string; set: (v: string) => void; locked: boolean } {
  const frozen = name !== undefined ? ctx.frozen?.[name] : undefined;
  const [value, setValue] = useState(initial);
  // A field that becomes dynamic, or whose dynamic value changes, shows the new value; one whose value stays put keeps what the user typed.
  const [seen, setSeen] = useState({ initial, dynamic });
  if (seen.initial !== initial || seen.dynamic !== dynamic) {
    setSeen({ initial, dynamic });
    if (dynamic) setValue(initial);
  }
  useEffect(() => {
    if (!dynamic) return;
    // The field now shows the new value, so a submit sends it too.
    if (name !== undefined) ctx.form.values.set(name, initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial, dynamic]);
  const set = (v: string) => {
    setValue(v);
    if (name !== undefined) ctx.form.values.set(name, v);
  };
  return { value: frozen ?? value, set, locked: ctx.frozen !== undefined };
}

const isDynamic = (r: Resolved, attr: string) => r.el.attrs.some((a) => a.name === attr && a.value.kind === "dynamic");
const label = (name: string | undefined, fallback: string) => name ?? fallback;

function ClInput({ r, ctx, name }: { r: Resolved; ctx: Ctx; name: string | undefined }) {
  const initial = str(r.values.value);
  const f = useField(ctx, name, initial, isDynamic(r, "value"));
  const type = str(r.values.type) || "text";
  const common = {
    value: f.value,
    placeholder: str(r.values.placeholder) || undefined,
    disabled: f.locked || r.flags.has("disabled"),
    required: r.flags.has("required"),
    "aria-label": label(name, str(r.values.placeholder) || "Input"),
    onChange: (e: { target: { value: string } }) => {
      f.set(e.target.value);
      r.events.change?.(type === "number" && e.target.value !== "" && !Number.isNaN(Number(e.target.value)) ? Number(e.target.value) : e.target.value);
    },
    onFocus: r.events.focus ? () => r.events.focus!() : undefined,
    onBlur: r.events.blur ? () => r.events.blur!() : undefined,
  };
  return r.flags.has("multiline") ? (
    <Textarea data-cl="Input" {...common} style={r.style} className={cn("min-h-20", r.className)} />
  ) : (
    <Input data-cl="Input" type={type} {...common} style={r.style} className={r.className} />
  );
}

export const InputImpl: Impl = ({ r, ctx, name }) => <ClInput r={r} ctx={ctx} name={name} />;

function ClCheck({ r, ctx, name, kind, children }: { r: Resolved; ctx: Ctx; name: string | undefined; kind: "checkbox" | "switch"; children: React.ReactNode }) {
  const initial = r.flags.has("checked") || r.values.checked === true ? "yes" : "no";
  const f = useField(ctx, name, initial, isDynamic(r, "checked"));
  const checked = f.value === "yes";
  const onChange = (v: boolean) => {
    f.set(v ? "yes" : "no");
    r.events.change?.(v);
  };
  const disabled = f.locked || r.flags.has("disabled");
  return (
    <label data-cl={kind === "switch" ? "Switch" : "Checkbox"} style={r.style} className={cn("flex w-fit items-center gap-2 text-body", disabled && "opacity-70", r.className)}>
      {kind === "switch" ? <Switch checked={checked} onCheckedChange={onChange} disabled={disabled} /> : <Checkbox checked={checked} onCheckedChange={(v) => onChange(v === true)} disabled={disabled} />}
      <span>{children}</span>
    </label>
  );
}

export const CheckboxImpl: Impl = ({ r, ctx, name, kids }) => (
  <ClCheck r={r} ctx={ctx} name={name} kind="checkbox">
    {kids()}
  </ClCheck>
);
export const SwitchImpl: Impl = ({ r, ctx, name, kids }) => (
  <ClCheck r={r} ctx={ctx} name={name} kind="switch">
    {kids()}
  </ClCheck>
);

function ClSlider({ r, ctx, name }: { r: Resolved; ctx: Ctx; name: string | undefined }) {
  const min = Number(r.values.min ?? 0);
  const max = Number(r.values.max ?? 100);
  const step = Number(r.values.step ?? 1);
  const initial = String(Number(r.values.value ?? min));
  const f = useField(ctx, name, initial, isDynamic(r, "value"));
  return (
    <div data-cl="Slider" style={r.style} className={cn("flex w-full items-center gap-3", r.className)}>
      <Slider
        min={min}
        max={max}
        step={step}
        value={[Number(f.value)]}
        disabled={f.locked || r.flags.has("disabled")}
        aria-label={label(name, "Slider")}
        onValueChange={([v]) => {
          f.set(String(v));
          r.events.change?.(v);
        }}
      />
      <span className="min-w-8 text-right text-body tabular-nums text-muted-foreground">{f.value}</span>
    </div>
  );
}
export const SliderImpl: Impl = ({ r, ctx, name }) => <ClSlider r={r} ctx={ctx} name={name} />;

const valueOf = (i: ItemInfo): string => (i.r.values.value !== undefined ? str(i.r.values.value) : i.text);

function ClSelect({ r, ctx, name, items }: { r: Resolved; ctx: Ctx; name: string | undefined; items: ItemInfo[] }) {
  const initial = str(r.values.value);
  const f = useField(ctx, name, initial, isDynamic(r, "value"));
  return (
    <Select
      value={f.value === "" ? undefined : f.value}
      disabled={f.locked || r.flags.has("disabled")}
      onValueChange={(v) => {
        f.set(v);
        r.events.change?.(v);
      }}
    >
      <SelectTrigger data-cl="Select" aria-label={label(name, "Select")} style={r.style} className={cn("min-w-28 max-w-full", r.className)}>
        <SelectValue placeholder={str(r.values.placeholder) || "Choose"} />
      </SelectTrigger>
      <SelectContent>
        {items.map((i) => (
          <SelectItem key={i.key} value={valueOf(i) || i.key}>
            {i.text || valueOf(i)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
export const SelectImpl: Impl = ({ r, ctx, name, items }) => <ClSelect r={r} ctx={ctx} name={name} items={items()} />;

function ClOptions({ r, ctx, name, items, mode }: { r: Resolved; ctx: Ctx; name: string | undefined; items: ItemInfo[]; mode: "radio" | "switch" | "check" }) {
  const initial = str(r.values.value);
  const f = useField(ctx, name, initial, isDynamic(r, "value"));
  const disabled = f.locked;
  if (mode === "radio") {
    return (
      <RadioGroup
        data-cl="Options"
        aria-label={label(name, "Options")}
        value={f.value}
        disabled={disabled}
        onValueChange={(v) => {
          f.set(v);
          r.events.change?.(v);
        }}
        style={r.style}
        className={r.className}
      >
        {items.map((i) => (
          <label key={i.key} className="flex items-center gap-2 text-body">
            <RadioGroupItem value={valueOf(i) || i.key} disabled={disabled || i.r.flags.has("disabled")} />
            <span>{i.content}</span>
          </label>
        ))}
      </RadioGroup>
    );
  }
  const common = { variant: "outline" as const, disabled, style: r.style, className: cn("flex-wrap", r.className), "aria-label": label(name, "Options"), "data-cl": "Options" };
  const toggles = items.map((i) => (
    <ToggleGroupItem key={i.key} value={valueOf(i) || i.key} disabled={i.r.flags.has("disabled")} className="data-[state=on]:border-primary data-[state=on]:bg-primary-soft data-[state=on]:text-primary-ink">
      {i.content}
    </ToggleGroupItem>
  ));
  if (mode === "switch") {
    return (
      <ToggleGroup
        type="single"
        value={f.value}
        onValueChange={(v) => {
          f.set(v);
          r.events.change?.(v);
        }}
        {...common}
      >
        {toggles}
      </ToggleGroup>
    );
  }
  const chosen = f.value === "" ? [] : f.value.split(", ");
  return (
    <ToggleGroup
      type="multiple"
      value={chosen}
      onValueChange={(v) => {
        f.set(v.join(", "));
        r.events.change?.(v);
      }}
      {...common}
    >
      {toggles}
    </ToggleGroup>
  );
}

export const OptionsImpl: Impl = ({ r, ctx, name, items }) => <ClOptions r={r} ctx={ctx} name={name} items={items()} mode={r.flags.has("check") ? "check" : r.flags.has("switch") ? "switch" : "radio"} />;

/** A date as `YYYY-MM-DD` from its local parts, never through UTC. */
export const dateText = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const parseDate = (s: string): Date | undefined => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : undefined;
};

function ClCalendar({ r, ctx, name }: { r: Resolved; ctx: Ctx; name: string | undefined }) {
  const f = useField(ctx, name, str(r.values.value), isDynamic(r, "value"));
  const [open, setOpen] = useState(false);
  const selected = parseDate(f.value);
  const pick = (d: Date | undefined) => {
    const text = d ? dateText(d) : "";
    f.set(text);
    r.events.change?.(text);
    setOpen(false);
  };
  const bounds = { disabled: [...(parseDate(str(r.values.min)) ? [{ before: parseDate(str(r.values.min))! }] : []), ...(parseDate(str(r.values.max)) ? [{ after: parseDate(str(r.values.max))! }] : [])] };
  if (r.flags.has("picker")) {
    return (
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button variant="outline" data-cl="Calendar" disabled={f.locked} aria-label={label(name, "Pick a date")} style={r.style} className={cn("w-full justify-start font-normal", !selected && "text-muted-foreground", r.className)}>
            <CalendarBlankIcon aria-hidden />
            {selected ? f.value : "Pick a date"}
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-auto p-0" align="start">
          <Calendar mode="single" required selected={selected} onSelect={(d) => pick(d)} defaultMonth={selected} {...bounds} />
        </PopoverContent>
      </Popover>
    );
  }
  return (
    <div data-cl="Calendar" style={r.style} className={cn("w-fit rounded-control border", r.className)}>
      <Calendar mode="single" required selected={selected} onSelect={(d) => !f.locked && pick(d)} defaultMonth={selected} {...bounds} />
    </div>
  );
}
export const CalendarImpl: Impl = ({ r, ctx, name }) => <ClCalendar r={r} ctx={ctx} name={name} />;

export const ButtonImpl: Impl = ({ r, ctx, kids }) => {
  const variant = r.flags.has("secondary") ? "secondary" : r.flags.has("ghost") ? "ghost" : r.flags.has("destructive") ? "destructive" : r.flags.has("outline") ? "outline" : "default";
  const size = r.flags.has("icon") ? (r.flags.has("sm") ? "icon-sm" : r.flags.has("lg") ? "icon-lg" : "icon") : r.flags.has("sm") ? "sm" : r.flags.has("lg") ? "lg" : "default";
  const submit = r.flags.has("submit");
  const e = events(r, true);
  return (
    <Button
      type="button"
      variant={variant}
      size={size}
      data-cl="Button"
      disabled={r.flags.has("disabled") || (submit && ctx.frozen !== undefined)}
      aria-label={str(r.values.label) || undefined}
      title={str(r.values.label) || undefined}
      {...e}
      onClick={() => {
        r.events.click?.();
        if (submit) ctx.submit();
      }}
      style={r.style}
      className={cn("self-start", r.className)}
    >
      {kids()}
    </Button>
  );
};

export { boxProps };
