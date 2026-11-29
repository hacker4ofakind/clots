"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Kbd } from "@/components/ui/kbd";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { spacing } from "../attrs";
import type { Impl } from "../ctx";
import { boxProps, events, str } from "./shared";

const HEADING = {
  inline: { H1: "text-section", H2: "text-chat font-semibold", H3: "text-body font-semibold" },
  clapboard: { H1: "text-title", H2: "text-section", H3: "text-chat font-semibold" },
} as const;

const heading =
  (tag: "H1" | "H2" | "H3"): Impl =>
  ({ r, ctx, kids }) => {
    const Tag = tag === "H1" ? "h1" : tag === "H2" ? "h2" : "h3";
    return (
      <Tag data-cl={tag} {...events(r)} {...boxProps(r)} className={cn("text-foreground", HEADING[ctx.mode][tag], r.className)}>
        {kids()}
      </Tag>
    );
  };

export const H1 = heading("H1");
export const H2 = heading("H2");
export const H3 = heading("H3");

export const Desc: Impl = ({ r, kids }) => (
  <p data-cl="Desc" {...events(r)} {...boxProps(r)} className={cn("text-body text-muted-foreground", r.className)}>
    {kids()}
  </p>
);

export const Text: Impl = ({ r, kids }) => (
  <p data-cl="Text" {...events(r)} {...boxProps(r)} className={cn("text-body", r.className)}>
    {kids()}
  </p>
);

export const KbdImpl: Impl = ({ r, kids }) => (
  <Kbd {...boxProps(r)} className={r.className}>
    {kids()}
  </Kbd>
);

export const BadgeImpl: Impl = ({ r, kids }) => {
  const variant = r.flags.has("secondary") ? "secondary" : r.flags.has("destructive") ? "destructive" : r.flags.has("outline") ? "outline" : "default";
  return (
    <Badge data-cl="Badge" variant={variant} {...events(r)} style={r.style} className={cn("self-start", r.className)}>
      {kids()}
    </Badge>
  );
};

export const Stat: Impl = ({ r, kids }) => (
  <div data-cl="Stat" {...events(r)} {...boxProps(r)} className={cn("flex flex-col gap-0.5", r.className)}>
    <div className="text-section font-bold tabular-nums">{kids()}</div>
    {r.values.label !== undefined ? <div className="text-caption text-muted-foreground">{str(r.values.label)}</div> : null}
    {r.values.delta !== undefined ? <div className="text-caption font-semibold text-foreground-soft">{str(r.values.delta)}</div> : null}
  </div>
);

export const AlertImpl: Impl = ({ r, kids, surface }) => {
  const { radius, child } = surface(4);
  return (
    <Alert variant={r.flags.has("destructive") ? "destructive" : "default"} {...events(r)} style={{ borderRadius: radius, ...r.style }} className={r.className}>
      {r.values.title !== undefined ? <AlertTitle>{str(r.values.title)}</AlertTitle> : null}
      <AlertDescription>{kids(child)}</AlertDescription>
    </Alert>
  );
};

export const LabelImpl: Impl = ({ r, kids }) => (
  <Label {...events(r, true)} {...boxProps(r)} className={r.className}>
    {kids()}
  </Label>
);

export const CardImpl: Impl = ({ r, kids, surface }) => {
  if (r.flags.has("flat")) {
    return (
      <div data-cl="Card" data-flat="" {...events(r)} {...boxProps(r)} className={cn("flex flex-col gap-3 text-body", r.className)}>
        {kids()}
      </div>
    );
  }
  const { radius, child } = surface(4);
  return (
    <Card size="flush" data-cl="Card" {...events(r)} style={{ padding: spacing(4), borderRadius: radius, ...r.style }} className={cn("gap-3", r.className)}>
      {kids(child)}
    </Card>
  );
};

export const ProgressImpl: Impl = ({ r }) => (
  <Progress value={Math.max(0, Math.min(100, Number(r.values.value) || 0))} aria-label="Progress" {...boxProps(r)} className={r.className} />
);

export const ListImpl: Impl = ({ r, items }) => {
  const Tag = r.flags.has("ordered") ? "ol" : "ul";
  return (
    <Tag data-cl="List" {...boxProps(r)} className={cn("flex flex-col gap-1 pl-5 text-body", r.flags.has("ordered") ? "list-decimal" : "list-disc", r.className)}>
      {items().map((i) => (
        <li key={i.key} {...events(i.r)} {...boxProps(i.r)}>
          {i.content}
        </li>
      ))}
    </Tag>
  );
};

export const AccordionImpl: Impl = ({ r, items, surface }) => {
  const list = items();
  return (
    <Accordion type="single" collapsible data-cl="Accordion" style={{ borderRadius: surface().radius, ...r.style }} className={cn("w-full", r.className)}>
      {list.map((i) => (
        <AccordionItem key={i.key} value={i.key}>
          <AccordionTrigger>{str(i.r.values.title) || i.text}</AccordionTrigger>
          <AccordionContent>{i.content}</AccordionContent>
        </AccordionItem>
      ))}
    </Accordion>
  );
};

type TabEntry = { key: string; title: string; content: ReactNode };

/** Tabs whose active pill slides to the chosen tab and whose content fades in (both off under reduced motion). */
function ClTabs({ tabs, initial, style, className }: { tabs: TabEntry[]; initial: string; style: CSSProperties | undefined; className: string | undefined }) {
  const [value, setValue] = useState(initial);
  const listRef = useRef<HTMLDivElement>(null);
  const [pill, setPill] = useState<{ x: number; w: number } | null>(null);
  const [slides, setSlides] = useState(false);
  const measure = useCallback(() => {
    const active = listRef.current?.querySelector<HTMLElement>('[data-state="active"]');
    if (active) setPill({ x: active.offsetLeft, w: active.offsetWidth });
  }, []);
  useLayoutEffect(measure, [measure, value, tabs.length]);
  useEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => observer.disconnect();
  }, [measure]);
  // The first placement must not slide in from the left edge: turn the transition on after it.
  useEffect(() => {
    if (pill && !slides) {
      const id = requestAnimationFrame(() => setSlides(true));
      return () => cancelAnimationFrame(id);
    }
  }, [pill, slides]);
  return (
    <Tabs value={value} onValueChange={setValue} data-cl="Tabs" style={style} className={cn("w-full", className)}>
      <TabsList ref={listRef} className="relative">
        {pill ? (
          <span
            aria-hidden
            data-cl-pill
            className={cn("pointer-events-none absolute top-[3px] bottom-[3px] left-0 rounded-md bg-background shadow-sm motion-reduce:transition-none", slides && "transition-[transform,width] duration-200 ease-out")}
            style={{ width: pill.w, transform: `translateX(${pill.x}px)` }}
          />
        ) : null}
        {tabs.map((t) => (
          <TabsTrigger key={t.key} value={t.title} className="z-10 text-foreground-soft transition-colors data-[state=active]:bg-transparent data-[state=active]:text-foreground data-[state=active]:shadow-none dark:data-[state=active]:border-transparent dark:data-[state=active]:bg-transparent">
            {t.title}
          </TabsTrigger>
        ))}
      </TabsList>
      {tabs.map((t) => (
        <TabsContent key={t.key} value={t.title} className="flex flex-col gap-3 duration-200 data-[state=active]:animate-in data-[state=active]:fade-in-0 motion-reduce:animate-none">
          {t.content}
        </TabsContent>
      ))}
    </Tabs>
  );
}

export const TabsImpl: Impl = ({ r, items }) => {
  const list = items();
  const titleOf = (i: (typeof list)[number]) => str(i.r.values.title) || i.text;
  const initial = r.values.value !== undefined ? str(r.values.value) : list[0] ? titleOf(list[0]) : "";
  return <ClTabs tabs={list.map((i) => ({ key: i.key, title: titleOf(i), content: i.content }))} initial={initial} style={r.style} className={r.className} />;
};

/** A bare `Item` outside any list (a component's body that a list uses). */
export const ItemImpl: Impl = ({ r, kids }) => (
  <div data-cl="Item" {...boxProps(r)} className={r.className}>
    {kids()}
  </div>
);
