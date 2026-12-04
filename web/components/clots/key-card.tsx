"use client";

import { useId, useState, type ReactNode } from "react";
import type { OnboardingKeyName, OnboardingKeyResult } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { api } from "@/lib/api-client";
import { readableError } from "@/lib/readable-error";
import { isStepDone } from "@/lib/use-onboarding";

export type SavedKey = Extract<OnboardingKeyResult, { ok: true }>;

const LABELS: Record<OnboardingKeyName, string> = { CLOT_GITHUB_TOKEN: "GitHub token", COMPOSIO_API_KEY: "Composio API key" };

/**
 * A password field for one of the setup chat's keys. The value goes to the onboarding key route and nowhere else: it is never shown
 * again, put in the chat or kept by the page once saved. `children` sit in the same row, after Save.
 */
export function KeyCard({ name, onSaved, onStale, children }: { name: OnboardingKeyName; onSaved: (result: SavedKey) => void; /** The card was no longer waiting for a key. */ onStale?: () => void; children?: ReactNode }) {
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const id = useId();

  const save = async () => {
    if (value.trim() === "" || saving) return;
    setSaving(true);
    setError(undefined);
    try {
      const result = await api<SavedKey>(`/onboarding/keys/${name}`, { method: "PUT", body: { value } });
      setValue("");
      onSaved(result);
    } catch (e) {
      if (isStepDone(e)) onStale?.();
      setError(readableError(e, "The key could not be saved. Try again."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-label text-foreground-soft">
        {LABELS[name]}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          id={id}
          type="password"
          value={value}
          autoComplete="off"
          spellCheck={false}
          disabled={saving}
          onChange={(e) => {
            setValue(e.target.value);
            setError(undefined);
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            void save();
          }}
          aria-invalid={error !== undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          className="w-72 min-w-0 flex-1 font-mono text-code md:text-code"
        />
        <Button type="button" disabled={saving || value.trim() === ""} onClick={() => void save()}>
          {saving ? <Spinner /> : null}
          Save
        </Button>
        {children}
      </div>
      {error ? (
        <p id={`${id}-error`} role="alert" className="text-label font-normal text-primary-ink">
          {error}
        </p>
      ) : null}
    </div>
  );
}
