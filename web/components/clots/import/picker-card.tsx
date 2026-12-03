"use client";

import { useState, useSyncExternalStore } from "react";
import { FolderOpenIcon } from "@phosphor-icons/react";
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

/**
 * Picking the `.claude` folder: where it is, how to see hidden folders, and the button that opens the browser's picker. The
 * folder is scanned here and only the manifest is passed on; the folder's handle is not kept.
 */
export function PickerCard({ onScanned, onSkip }: { onScanned: (manifest: Manifest) => void; onSkip?: () => void }) {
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
      {info.supported ? (
        <>
          <p className="text-body">
            Pick your Claude Code folder: <code className="font-mono text-code">{info.platform === "windows" ? "C:\\Users\\<you>\\.claude" : "~/.claude"}</code>. The browser then asks to let this site view its files.
          </p>
          {info.platform === "mac" ? <p className="text-label font-normal text-muted-foreground">Press Cmd+Shift+. to show hidden folders.</p> : null}
          {info.platform === "linux" ? <p className="text-label font-normal text-muted-foreground">Press Ctrl+H to show hidden folders.</p> : null}
        </>
      ) : (
        <p className="text-body">{UNSUPPORTED}</p>
      )}
      {error ? (
        <p role="alert" className="text-body text-primary-ink">
          {error}
        </p>
      ) : null}
      <div className="flex items-center gap-2" aria-live="polite">
        {scanning ? (
          <p className="flex items-center gap-2 text-body text-muted-foreground">
            <Spinner /> Reading the folder
          </p>
        ) : info.supported ? (
          <Button type="button" onClick={() => void pick()}>
            <FolderOpenIcon /> {error ? "Pick again" : "Choose folder"}
          </Button>
        ) : null}
        {onSkip && !scanning ? (
          <Button type="button" variant="ghost" onClick={onSkip}>
            Skip
          </Button>
        ) : null}
      </div>
    </div>
  );
}
