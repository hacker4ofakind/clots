"use client";

import type { ReactNode } from "react";
import { GithubLogoIcon } from "@phosphor-icons/react";
import type { ClotIcon as ClotIconValue } from "@clots/ui-api-schemas";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api-client";
import { IconPicker } from "./icon-picker";

/** A field's label in the label type style (the shadcn label's own size and weight would win without the marks). */
export function FieldLabel({ htmlFor, children }: { htmlFor?: string; children: string }) {
  return (
    <Label htmlFor={htmlFor} className="text-label! leading-normal! font-semibold! text-foreground-soft">
      {children}
    </Label>
  );
}

/** What the daemon says of a name and a repository before a Clot is made. */
export interface ClotCheck {
  ok: boolean;
  errors: { name?: string; repo?: string };
  /** The Clots' GitHub account cannot reach the repository: once it is invited, checking again can pass. */
  invite?: { login?: string };
  /** Something to know that does not stop the Clot from being made. */
  warning?: string;
}

export const checkClot = (name: string, repo: string): Promise<ClotCheck> => api<ClotCheck>("/clots/validate", { method: "POST", body: { name, repo } });

/**
 * A Clot's icon, name and repository, with what the daemon says of each beside it: New Clot's form, and the setup chat's project
 * card. `id` keeps the fields' IDs apart where both could be on a page; `onLeave` is told when the name or repository loses focus.
 */
export function ClotFields({
  id = "clot",
  name,
  onName,
  nameDisabled,
  icon,
  onIcon,
  repo,
  onRepo,
  onLeave,
  errors,
  warning,
  repoHelp,
  repoNote,
  repoDescribedBy = [],
}: {
  id?: string;
  name: string;
  onName: (name: string) => void;
  nameDisabled?: boolean;
  icon: ClotIconValue;
  onIcon: (icon: ClotIconValue) => void;
  repo: string;
  onRepo: (repo: string) => void;
  onLeave?: () => void;
  errors: { name?: string; repo?: string };
  warning?: string;
  /** What the repository field is for, under it; its ID is `<id>-repo-help`. */
  repoHelp?: ReactNode;
  /** What a change of the repository would do, after any error. */
  repoNote?: ReactNode;
  repoDescribedBy?: string[];
}) {
  const nameError = `${id}-name-error`;
  const repoError = `${id}-repo-error`;
  const repoWarning = `${id}-repo-warning`;
  const described = [errors.repo ? repoError : "", warning ? repoWarning : "", repoHelp ? `${id}-repo-help` : "", ...repoDescribedBy].filter(Boolean).join(" ");
  return (
    <>
      <div className="flex flex-col gap-2">
        <FieldLabel>Icon</FieldLabel>
        <IconPicker value={icon} onChange={onIcon} />
      </div>
      <div className="flex max-w-130 flex-col gap-2">
        <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
        <Input id={`${id}-name`} value={name} disabled={nameDisabled} onChange={(e) => onName(e.target.value)} onBlur={onLeave} autoComplete="off" aria-invalid={errors.name !== undefined} aria-describedby={errors.name ? nameError : undefined} />
        {errors.name ? (
          <p id={nameError} role="alert" className="text-caption text-primary-ink">
            {errors.name}
          </p>
        ) : null}
      </div>
      <div className="flex max-w-130 flex-col gap-2">
        <FieldLabel htmlFor={`${id}-repo`}>GitHub repository</FieldLabel>
        <InputGroup aria-invalid={errors.repo !== undefined}>
          <InputGroupAddon>
            <GithubLogoIcon />
          </InputGroupAddon>
          <InputGroupInput id={`${id}-repo`} value={repo} placeholder="owner/name" onChange={(e) => onRepo(e.target.value.trim())} onBlur={onLeave} autoComplete="off" autoCapitalize="none" spellCheck={false} aria-invalid={errors.repo !== undefined} aria-describedby={described || undefined} />
        </InputGroup>
        {repoHelp ? (
          <p id={`${id}-repo-help`} className="text-caption text-muted-foreground">
            {repoHelp}
          </p>
        ) : null}
        {errors.repo ? (
          <p id={repoError} role="alert" className="text-caption text-primary-ink">
            {errors.repo}
          </p>
        ) : null}
        {warning ? (
          <p id={repoWarning} role="status" className="text-caption text-calling-ink">
            {warning}
          </p>
        ) : null}
        {repoNote}
      </div>
    </>
  );
}
