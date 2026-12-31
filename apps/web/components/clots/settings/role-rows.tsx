"use client";

import type { ModelsPage, RoleChoicesView } from "@clots/ui-api-schemas";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { FieldRow } from "../field-row";

export const ROLES = [
  { role: "main", label: "Main chat", help: "The chat you talk to" },
  { role: "everyday", label: "Everyday worker", help: "Most work" },
  { role: "light", label: "Light worker", help: "Known edits that need no planning" },
  { role: "hard", label: "Hard worker", help: "The hardest and broadest work" },
] as const;

const EFFORT_NAMES: Record<string, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high" };

/** What one plan's main chats and workers run on: a model and an effort for each kind of work. */
export function RoleRows({ plan, page, value, errors, onChange }: { plan: "claude" | "chatgpt"; page: ModelsPage; value: RoleChoicesView; errors: Record<string, string>; onChange: (next: RoleChoicesView) => void }) {
  return (
    <div>
      {ROLES.map(({ role, label, help }) => {
        const { model, effort } = value[role];
        const id = `${plan}-${role}`;
        return (
          <FieldRow key={role} label={label} help={help} htmlFor={id} error={errors[`${plan}.${role}.model`] ?? errors[`${plan}.${role}.effort`]}>
            <div className="flex gap-2">
              <Select value={model} onValueChange={(next) => onChange({ ...value, [role]: { model: next, effort } })}>
                <SelectTrigger id={id} aria-label={`${label}, model`} className="w-43">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {page.catalog
                    .filter((one) => one.plan === plan && (role !== "main" || one.main))
                    .map((one) => (
                      <SelectItem key={one.id} value={one.id}>
                        {one.name}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
              <Select value={effort} onValueChange={(next) => onChange({ ...value, [role]: { model, effort: next } })}>
                <SelectTrigger aria-label={`${label}, effort`} className="w-28">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {page.efforts.map((one) => (
                    <SelectItem key={one} value={one}>
                      {EFFORT_NAMES[one] ?? one}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </FieldRow>
        );
      })}
    </div>
  );
}
