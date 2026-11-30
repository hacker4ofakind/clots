"use client";

import { Button } from "@/components/ui/button";

export function OfflineRetry() {
  return (
    <Button size="lg" asChild>
      {/* A full load, not a client navigation: the page is offline, so the router has nothing to fetch. */}
      <a href="/waiting">Retry</a>
    </Button>
  );
}
