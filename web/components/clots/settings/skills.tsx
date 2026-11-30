"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { TrashIcon } from "@phosphor-icons/react";
import type { SkillView, SkillsResponse } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api-client";
import { clotLabel } from "@/lib/clots";
import { readableError } from "@/lib/readable-error";
import { useAppState } from "../app-state";
import { ConfirmDialog } from "../confirm-dialog";
import { PageHeader } from "../field-row";
import { ListCard, ListRow } from "../list-card";
import { Section } from "./section";

const pathOf = (s: SkillView) => (s.scope === "all" ? `/skills/all/${encodeURIComponent(s.name)}` : `/clots/${encodeURIComponent(s.clot ?? "")}/skills/${encodeURIComponent(s.name)}`);

/** The skills the user taught in the live view: every Clot's first, then each Clot's own. Delete removes it; a Clot's copy goes at its next turn. */
export function SkillSettings() {
  const { clots } = useAppState();
  const [skills, setSkills] = useState<SkillView[]>();
  const [failed, setFailed] = useState(false);
  const [target, setTarget] = useState<SkillView>();

  const load = useCallback(async () => {
    try {
      setSkills((await api<SkillsResponse>("/skills")).skills);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- a fetch on mount: the state is set after the await, not in the effect's own run
  useEffect(() => void load(), [load]);

  const remove = async (skill: SkillView) => {
    try {
      await api(pathOf(skill), { method: "DELETE" });
      toast(`Deleted the skill ${skill.name}.`);
    } catch (e) {
      toast(readableError(e, "That skill could not be deleted."));
    }
    await load();
  };

  const groups: { title: string; skills: SkillView[] }[] = [
    { title: "Every Clot", skills: (skills ?? []).filter((s) => s.scope === "all") },
    ...clots.map((c) => ({ title: clotLabel(c), skills: (skills ?? []).filter((s) => s.scope === "clot" && s.clot === c.name) })),
  ].filter((g) => g.skills.length > 0);

  return (
    <>
      <PageHeader title="Taught skills" />
      {failed ? (
        <p role="alert" className="text-body text-primary-ink">
          The skills could not be loaded. Reload the page to try again.
        </p>
      ) : null}
      {skills !== undefined && groups.length === 0 ? <p className="text-body text-muted-foreground">Nothing has been taught yet. Press Teach in a Clot&apos;s browser, do a task once, and save what it learns.</p> : null}
      {groups.map((group) => (
        <Section key={group.title} title={group.title}>
          <ListCard>
            {group.skills.map((s) => (
              <ListRow key={`${s.scope}:${s.clot ?? ""}:${s.name}`} className="gap-3.5 py-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-mono text-code">{s.name}</p>
                  {s.description ? <p className="text-label font-normal text-muted-foreground">{s.description}</p> : null}
                </div>
                <Button variant="ghost" size="icon" aria-label={`Delete ${s.name}`} onClick={() => setTarget(s)}>
                  <TrashIcon />
                </Button>
              </ListRow>
            ))}
          </ListCard>
        </Section>
      ))}
      <ConfirmDialog
        open={target !== undefined}
        onOpenChange={(open) => !open && setTarget(undefined)}
        title={`Delete ${target?.name ?? "this skill"}?`}
        description={target?.scope === "all" ? "Every Clot loses it from its next turn." : `${target?.clot ?? "The Clot"} loses it from its next turn.`}
        confirmLabel="Delete"
        onConfirm={() => {
          const skill = target;
          setTarget(undefined);
          if (skill) void remove(skill);
        }}
      />
    </>
  );
}
