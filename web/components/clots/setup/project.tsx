"use client";

import { useRef, useState } from "react";
import type { ClotIcon } from "@clots/ui-api-schemas";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { readableError } from "@/lib/readable-error";
import { checkClot, ClotFields, type ClotCheck } from "../clot-fields";
import { DEFAULT_ICON } from "../new-clot-state";
import { AnswerError, type CardProps } from "./frame";
import { useSetupAnswer } from "./use-setup-answer";

/** New Clot's name, icon and repository, for the project Clot. What the daemon would refuse is said beside the field. */
export function ProjectSetup({ messageId }: CardProps<"project">) {
  const { send, retry, pending, error } = useSetupAnswer(messageId);
  const [name, setName] = useState("");
  const [repo, setRepo] = useState("");
  const [icon, setIcon] = useState<ClotIcon>(DEFAULT_ICON);
  const [errors, setErrors] = useState<ClotCheck["errors"]>({});
  const [invite, setInvite] = useState<ClotCheck["invite"]>();
  const [warning, setWarning] = useState<string>();
  const [checking, setChecking] = useState(false);
  // What is in the fields now, so an answer about something else is dropped.
  const typed = useRef("");

  const ready = name.trim() !== "" && repo !== "";
  const busy = checking || pending !== undefined;

  /** The warning shows as soon as there is something to check, before "Create" is pressed. */
  const look = async () => {
    if (!ready) return;
    const asked = `${name}\n${repo}`;
    typed.current = asked;
    const found = await checkClot(name, repo).catch(() => undefined);
    if (typed.current === asked) setWarning(found?.warning);
  };

  const create = async () => {
    if (!ready || busy) return;
    setChecking(true);
    setErrors({});
    try {
      const found = await checkClot(name, repo);
      setInvite(found.invite);
      setWarning(found.warning);
      if (!found.ok) return setErrors(found.errors);
    } catch (e) {
      return setErrors({ repo: readableError(e, "That could not be checked. Try again.") });
    } finally {
      setChecking(false);
    }
    const sent = await send({ step: "project", name: name.trim(), repo, icon });
    if (!sent.ok && sent.errors) setErrors(sent.errors);
  };

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void create();
      }}
    >
      <ClotFields
        id="setup-clot"
        name={name}
        onName={(next) => {
          setName(next);
          setErrors((x) => ({ ...x, name: undefined }));
        }}
        icon={icon}
        onIcon={setIcon}
        repo={repo}
        onRepo={(next) => {
          typed.current = "";
          setRepo(next);
          setErrors((x) => ({ ...x, repo: undefined }));
          setInvite(undefined);
          setWarning(undefined);
        }}
        onLeave={() => void look()}
        errors={errors}
        warning={warning}
      />
      <Button type="submit" className="w-fit" disabled={!ready || busy}>
        {busy ? <Spinner /> : null}
        {invite ? "Check again" : "Create"}
      </Button>
      <AnswerError error={error} onRetry={retry} />
    </form>
  );
}
