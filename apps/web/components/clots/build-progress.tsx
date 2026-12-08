"use client";

import { CheckCircleIcon, CircleIcon, WarningIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { readableBuildFailure } from "@/lib/readable-error";
import { CodeBlock } from "./code-block";
import type { Build } from "./new-clot-state";

const ORDER = ["cloning", "building", "starting", "done"] as const;
const LABEL = { cloning: "Cloning the repository", building: "Building the container", starting: "Starting" } as const;
/** A Clot with no repository that is given its first one: its files are copied beside the clone, and its session is replaced by one that starts from a recap. */
const ADOPT_LABEL = { cloning: "Cloning the repository and copying its files", building: "Writing a recap for the new session", starting: "Starting on the new workspace" } as const;

/**
 * Where the daemon is in making a Clot, or in moving it to another repository (which clones into a fresh workspace first): each step
 * done, under way or waiting. `clones` is false for a create with no repository, which has no cloning step to show; a move always clones. `adopting`
 * is a move of a Clot that had no repository, which copies its files and rolls its session over as well. A failure shows what the daemon said, with Try again.
 */
export function BuildProgress({ name, build, moving, adopting = false, clones, failedHeading, onRetry, retrying = false, onStartOver }: { name: string; build: Build | undefined; moving: boolean; adopting?: boolean; clones: boolean; failedHeading?: string; onRetry: () => void; retrying?: boolean; /** Absent: there is no way back from here, only trying again. */ onStartOver?: () => void }) {
  const label = adopting ? ADOPT_LABEL : LABEL;
  if (build?.step === "failed") {
    return (
      <div className="flex flex-col gap-4" role="alert">
        <p className="flex items-center gap-2 text-body text-primary-ink">
          <WarningIcon aria-hidden /> {failedHeading ?? (moving ? `${name} could not be moved to the new repository.` : `${name} could not be created.`)}
        </p>
        {/* A failure kept only in memory is lost with a restart: then there is nothing to say of it. */}
        {build.log === undefined ? null : (
          <>
            <p className="text-body text-muted-foreground">{readableBuildFailure(build.log)}</p>
            <CodeBlock>{build.log}</CodeBlock>
          </>
        )}
        <div className="flex gap-2">
          {onStartOver ? (
            <Button variant="outline" onClick={onStartOver}>
              {moving ? "Back to Clots" : "Start over"}
            </Button>
          ) : null}
          <Button disabled={retrying} onClick={onRetry}>
            {retrying ? <Spinner /> : null}
            Try again
          </Button>
        </div>
      </div>
    );
  }
  const at = ORDER.indexOf(build?.step ?? "cloning");
  return (
    <div className="flex flex-col gap-4" aria-live="polite">
      <ul className="flex flex-col gap-2.5">
        {(clones ? (["cloning", "building", "starting"] as const) : (["building", "starting"] as const)).map((s) => {
          const index = ORDER.indexOf(s);
          const state = index < at ? "done" : index === at ? "now" : "next";
          return (
            <li key={s} className="flex items-center gap-2.5 text-body" data-build-step={s} data-state={state}>
              {state === "done" ? <CheckCircleIcon size={20} weight="fill" className="text-highlight-ink" aria-label="Done" /> : state === "now" ? <Spinner className="size-5" aria-label="Under way" /> : <CircleIcon size={20} className="text-muted-foreground" aria-label="Waiting" />}
              <span className={state === "next" ? "text-muted-foreground" : state === "done" ? "text-muted-foreground" : "font-medium"}>{label[s]}</span>
            </li>
          );
        })}
      </ul>
      {moving ? (
        <p className="max-w-130 text-label font-normal text-muted-foreground">
          {adopting
            ? `${name} is moved onto a fresh workspace with the repository cloned in it, and its files from the old workspace are copied beside the clone. It gets a new session that starts from a recap of the old one. The old workspace is kept, and ${name} stays on it if this fails.`
            : `${name} is cloned from the new repository into a fresh workspace. The old workspace is kept, and ${name} stays on it if this fails.`}
        </p>
      ) : null}
    </div>
  );
}
