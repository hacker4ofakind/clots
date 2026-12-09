"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import Image from "next/image";
import { DownloadSimpleIcon, FileCsvIcon, FileIcon, FileImageIcon, FilePdfIcon, FileTextIcon, FileVideoIcon, FileZipIcon, WarningIcon, type IconProps } from "@phosphor-icons/react";
import type { ComponentType } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { Ctx, Impl, Resolved } from "../ctx";
import { ClapboardLinkCard } from "@/components/clots/clapboard-link";
import { ClCode } from "./code";
import { boxProps, str } from "./shared";

/** Charts and tables are the heaviest parts: they load when a widget first shows one. */
const ClChart = dynamic(() => import("./chart").then((m) => m.ClChart), { ssr: false, loading: () => <Skeleton className="h-56 w-full" /> });
const ClTable = dynamic(() => import("./table").then((m) => m.ClTable), { ssr: false, loading: () => <Skeleton className="h-32 w-full" /> });

const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);
const names = (v: unknown): string[] | undefined => (typeof v === "string" ? v.split("+").filter(Boolean) : Array.isArray(v) ? v.map(String) : undefined);

export const CodeImpl: Impl = ({ r, text }) => <ClCode code={text} lang={str(r.values.lang)} diff={r.flags.has("diff")} className={r.className} />;

export const ChartImpl: Impl = ({ r }) => {
  const variant = (["bar", "area", "pie", "radar"] as const).find((v) => r.flags.has(v)) ?? "line";
  const y = names(r.values.y) ?? [];
  return (
    <div data-cl="Chart" {...boxProps(r)} className={cn("w-full", r.className)}>
      <ClChart variant={variant} data={list(r.values.data)} x={str(r.values.x)} y={y} />
    </div>
  );
};

export const TableImpl: Impl = ({ r, surface }) => (
  <div {...boxProps(r)} className={cn("w-full", r.className)}>
    <ClTable data={list(r.values.data)} columns={names(r.values.columns)} radius={surface().radius} />
  </div>
);

/**
 * Where an `Image` is loaded from: a web address goes through the daemon's image proxy; a picture of a Clapboard is served from the
 * Clot's own `~/clapboards/assets/`; any other container path is the copy made when the turn ended, shown inline.
 */
export function imageUrl(src: string, clot: string | undefined, files: Ctx["files"]): string | undefined {
  if (/^https:\/\//i.test(src)) return `/api/d/img?url=${encodeURIComponent(src)}`;
  const asset = /^(?:~\/clapboards\/)?assets\/([A-Za-z0-9._-]+)$/.exec(src)?.[1];
  if (asset) return clot ? `/api/d/clapboards/${encodeURIComponent(clot)}/assets/${encodeURIComponent(asset)}` : undefined;
  const file = /^(~\/|\/)/.test(src) ? files[src] : undefined;
  return file ? `/api/d/files/${encodeURIComponent(file.id)}?inline=1` : undefined;
}

function ClImage({ r, alt, radius, clot, files }: { r: Resolved; alt: string; radius: string; clot: string | undefined; files: Ctx["files"] }) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const url = imageUrl(str(r.values.src), clot, files);
  if (failed || url === undefined) {
    return (
      <span data-cl="Image" className="inline-flex items-center gap-1.5 rounded-sm border border-dashed border-input px-2 py-1 text-caption text-muted-foreground">
        <WarningIcon size={14} aria-hidden />
        {alt || "Image not available"}
      </span>
    );
  }
  return (
    <span data-cl="Image" className={cn("relative inline-block max-w-full overflow-hidden align-top md:max-w-lg", r.className)} style={{ borderRadius: radius, ...r.style }}>
      {loaded ? null : <Skeleton className="absolute inset-0" />}
      <Image src={url} alt={alt} width={800} height={600} unoptimized onLoad={() => setLoaded(true)} onError={() => setFailed(true)} style={{ width: "100%", height: "auto", maxWidth: "100%" }} />
    </span>
  );
}
export const ImageImpl: Impl = ({ r, text, surface, ctx }) => <ClImage r={r} alt={text} radius={surface().radius} clot={ctx.clot} files={ctx.files} />;

// Files -----------------------------------------------------------------------------------------

const TYPES: Record<string, { label: string; icon: ComponentType<IconProps> }> = {
  csv: { label: "CSV", icon: FileCsvIcon },
  pdf: { label: "PDF", icon: FilePdfIcon },
  zip: { label: "ZIP archive", icon: FileZipIcon },
  gz: { label: "Archive", icon: FileZipIcon },
  tar: { label: "Archive", icon: FileZipIcon },
  png: { label: "PNG image", icon: FileImageIcon },
  jpg: { label: "JPEG image", icon: FileImageIcon },
  jpeg: { label: "JPEG image", icon: FileImageIcon },
  gif: { label: "GIF image", icon: FileImageIcon },
  webp: { label: "WebP image", icon: FileImageIcon },
  mp4: { label: "MP4 video", icon: FileVideoIcon },
  webm: { label: "WebM video", icon: FileVideoIcon },
  txt: { label: "Text file", icon: FileTextIcon },
  md: { label: "Markdown file", icon: FileTextIcon },
  json: { label: "JSON file", icon: FileTextIcon },
  sql: { label: "SQL file", icon: FileIcon },
};

export function fileType(name: string): { label: string; icon: ComponentType<IconProps> } {
  const ext = /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";
  return TYPES[ext] ?? { label: ext ? `${ext.toUpperCase()} file` : "File", icon: FileIcon };
}

export const sizeText = (bytes: number): string => (bytes < 1000 ? `${bytes} B` : bytes < 1_000_000 ? `${(bytes / 1000).toFixed(bytes < 10_000 ? 1 : 0)} KB` : bytes < 1_000_000_000 ? `${(bytes / 1_000_000).toFixed(bytes < 10_000_000 ? 1 : 0)} MB` : `${(bytes / 1_000_000_000).toFixed(1)} GB`);

export interface FileRow {
  key: string;
  path: string;
  label: string;
  ref: Ctx["files"][string] | undefined;
}

/** One card for one or several files: a row each, divided by lines, a tap anywhere on a row downloads it. */
export function FileCard({ rows, radius, className }: { rows: FileRow[]; radius: string; className?: string }) {
  const gone = rows.every((r) => r.ref === undefined);
  return (
    <div data-cl="File" className={cn("flex max-w-[420px] flex-col overflow-hidden border bg-card", gone && "border-dashed bg-transparent", className)} style={{ borderRadius: radius }}>
      {rows.map((row) => {
        const name = row.ref?.name ?? row.path.split("/").pop() ?? row.path;
        const type = fileType(name);
        const Icon = row.ref ? type.icon : WarningIcon;
        const body = (
          <>
            <span className="grid size-10 shrink-0 place-items-center rounded-tile-sm bg-muted text-foreground-soft group-hover/file:bg-secondary">
              <Icon size={24} aria-hidden />
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className={cn("truncate text-ui", row.ref ? "font-semibold" : "font-medium")}>{row.ref ? row.label || name : "This file couldn't be attached"}</span>
              <span className="truncate text-caption font-normal text-muted-foreground">{row.ref ? `${row.label ? `${name}, ` : `${type.label}, `}${sizeText(row.ref.size)}` : row.path}</span>
            </span>
            {row.ref ? <DownloadSimpleIcon size={20} aria-hidden className="shrink-0 text-muted-foreground group-hover/file:text-foreground" /> : null}
          </>
        );
        const cls = "group/file flex items-center gap-3 py-2.5 pr-3 pl-2.5 text-inherit no-underline [&+&]:border-t";
        return row.ref ? (
          <a key={row.key} href={`/api/d/files/${encodeURIComponent(row.ref.id)}`} download={name} aria-label={`Download ${row.label || name}`} className={cn(cls, "hover:bg-muted")}>
            {body}
          </a>
        ) : (
          <div key={row.key} className={cls}>
            {body}
          </div>
        );
      })}
    </div>
  );
}

export const FileImpl: Impl = ({ r, ctx, text, surface }) => {
  const path = str(r.values.path);
  return <FileCard rows={[{ key: "0", path, label: text, ref: ctx.files[path] }]} radius={surface().radius} className={r.className} />;
};

export const ClapboardLinkImpl: Impl = ({ r, ctx }) => <ClapboardLinkCard clot={str(r.values.clot) || ctx.clot} slug={str(r.values.to)} onOpen={(clot, slug) => ctx.openClapboard?.(clot, slug)} />;
