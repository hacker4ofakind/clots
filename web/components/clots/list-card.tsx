import type { ComponentProps, ReactNode } from "react";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/** A card whose rows are divided by hairlines: Manage Clots and the Integrations lists. */
export function ListCard({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <Card size="flush" className={cn("gap-0 py-0", className)}>
      <ul className="flex flex-col">{children}</ul>
    </Card>
  );
}

/** Stands where a ListCard's rows will be while they are on their way: an empty list's words would be untrue until then. */
export function RowSkeletons() {
  return (
    <div role="status" aria-label="Loading">
      <ListCard>
        {[0, 1].map((i) => (
          <ListRow key={i} className="py-3">
            <div className="flex flex-1 flex-col gap-1.5">
              <Skeleton className="h-4 w-40 bg-muted-strong" />
              <Skeleton className="h-3.5 w-72 max-w-full bg-muted-strong" />
            </div>
          </ListRow>
        ))}
      </ListCard>
    </div>
  );
}

/** One row of a ListCard. */
export function ListRow({ className, ...props }: ComponentProps<"li">) {
  return <li className={cn("flex items-center gap-3 px-4 py-3 not-first:border-t", className)} {...props} />;
}
