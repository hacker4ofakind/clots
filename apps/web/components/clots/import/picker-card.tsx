"use client";

import { useState, useSyncExternalStore } from "react";
import { CheckIcon, CopyIcon, FolderOpenIcon } from "@phosphor-icons/react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { NOT_CLAUDE_FOLDER, NotClaudeFolder, scan, type DirHandle, type Manifest } from "@/lib/import/scan";

declare global {
  interface Window {
    showDirectoryPicker?: (options?: { id?: string; mode?: "read" | "readwrite" }) => Promise<DirHandle>;
  }
}

const UNSUPPORTED = "Open Clots on a computer in Chrome or Edge to import.";

type Platform = "windows" | "mac" | "linux";

interface Browser {
  supported: boolean;
  platform: Platform;
}

// Read once: what the browser can do and what it runs on do not change while the page is open.
let browser: Browser | undefined;
function readBrowser(): Browser {
  browser ??= {
    // A phone's browser has no folder picker, so this covers phones too.
    supported: typeof window.showDirectoryPicker === "function",
    platform: /Windows/i.test(navigator.userAgent) ? "windows" : /Mac OS X|Macintosh/i.test(navigator.userAgent) ? "mac" : "linux",
  };
  return browser;
}

const noChanges = () => () => undefined;

/** The folder's place, with a button copying it as the folder picker's address field takes it. Both stand in the picker's row. */
function FolderPlace({ path }: { path: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(path);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast("Could not copy. Select the text and copy it by hand.");
    }
  };
  return (
    <>
      <code className="flex h-9 items-center rounded-control border bg-card px-3 font-mono text-code">{path}</code>
      <Button type="button" variant="outline" size="icon" aria-label={copied ? "Copied" : "Copy the folder's path"} onClick={() => void copy()}>
        {copied ? <CheckIcon /> : <CopyIcon />}
      </Button>
    </>
  );
}

/**
 * Picking the `.claude` folder: where it is, how to see hidden folders, and the button that opens the browser's picker. The
 * folder is scanned here and only the manifest is passed on; the folder's handle is not kept.
 */
export function PickerCard({ onScanned, onSkip, disabled, skipping }: { onScanned: (manifest: Manifest) => void; onSkip?: () => void; disabled?: boolean; /** The skip is on its way. */ skipping?: boolean }) {
  const info = useSyncExternalStore(noChanges, readBrowser, () => undefined);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string>();

  const pick = async () => {
    setError(undefined);
    let handle: DirHandle;
    try {
      handle = await window.showDirectoryPicker!({ id: "claude-home", mode: "read" });
    } catch (e) {
      // A cancelled picker stays here with nothing to say.
      if ((e as { name?: string }).name !== "AbortError") setError("The folder could not be opened. Try again.");
      return;
    }
    setScanning(true);
    try {
      onScanned(await scan(handle));
    } catch (e) {
      setError(e instanceof NotClaudeFolder ? NOT_CLAUDE_FOLDER : "The folder could not be read. Try again.");
    } finally {
      setScanning(false);
    }
  };

  if (info === undefined) return null;
  return (
    <div className="flex flex-col items-start gap-3">
      <p className="text-body">{info.supported ? "Copy this path, press 'Choose folder', and paste the path. Your browser will ask to let this site view those files." : UNSUPPORTED}</p>
      <div className="flex flex-wrap items-center gap-2 empty:hidden">
        {info.supported ? <FolderPlace path={info.platform === "windows" ? "%USERPROFILE%\\.claude" : "~/.claude"} /> : null}
        {info.supported ? (
          <div aria-live="polite">
            {scanning ? (
              <p className="flex h-9 items-center gap-2 text-body text-muted-foreground">
                <Spinner /> Reading the folder
              </p>
            ) : (
              <Button type="button" disabled={disabled} onClick={() => void pick()}>
                <FolderOpenIcon /> {error ? "Pick again" : "Choose folder"}
              </Button>
            )}
          </div>
        ) : null}
        {onSkip && !scanning ? (
          // Where there is no picker it stands alone, outlined, so its edge lines up with the words above.
          <Button type="button" variant={info.supported ? "ghost" : "outline"} disabled={skipping} onClick={onSkip}>
            {skipping ? <Spinner /> : null}
            Skip
          </Button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-body text-primary-ink">
          {error}
        </p>
      ) : null}
      {info.supported ? (
        <>
          {info.platform === "mac" ? <p className="text-label font-normal text-muted-foreground">Press Cmd+Shift+. to show hidden folders.</p> : null}
          {info.platform === "linux" ? <p className="text-label font-normal text-muted-foreground">Press Ctrl+H to show hidden folders.</p> : null}
          <p className="text-label font-normal text-muted-foreground">Linked files and folders don&apos;t show up here.</p>
        </>
      ) : null}
    </div>
  );
}
