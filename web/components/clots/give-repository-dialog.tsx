"use client";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/** The step before a Clot with no repository is given one in Edit: it is permanent and it replaces the Clot's session. */
export function GiveRepositoryDialog({ name, open, onOpenChange, onContinue }: { name: string; open: boolean; onOpenChange: (open: boolean) => void; onContinue: () => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Give {name} a repository?</DialogTitle>
          <DialogDescription asChild>
            <ul className="flex list-disc flex-col gap-1.5 pl-5">
              <li>It can&apos;t be removed later.</li>
              <li>{name} starts a new session from a recap, and its files are copied over. The old workspace is kept.</li>
            </ul>
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button data-primary onClick={onContinue}>
            Continue
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
