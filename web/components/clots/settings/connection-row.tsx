import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { ListRow } from "../list-card";

/**
 * One row of an Integrations list: an icon, what it is, where it is used (or a key's last characters), and the icon buttons
 * for it (children). Inboxes, tools and keys all look like this.
 */
export function ConnectionRow({ icon, label, mono, meta, children, ...props }: { icon: ReactNode; label: ReactNode; mono?: boolean; meta?: ReactNode; children?: ReactNode } & Omit<React.ComponentProps<"li">, "children" | "className">) {
  return (
    <ListRow className="py-2 pr-2 pl-3.5" {...props}>
      {icon}
      <span className={cn("min-w-0 flex-1 truncate", mono ? "font-mono text-code" : "text-body")}>{label}</span>
      {/* A key's meta is a few characters, so its name gets the rest of the row. */}
      {meta ? <span className={cn("shrink-0", mono ? "w-22 font-mono text-caption text-muted-foreground" : "w-42.5 text-label font-normal text-muted-foreground")}>{meta}</span> : null}
      {children}
    </ListRow>
  );
}
