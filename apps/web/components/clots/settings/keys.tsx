"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { GITHUB_NEW_TOKEN_URL, type KeyRow, type OnboardingKeyName } from "@clots/ui-api-schemas";
import { EyeIcon, EyeSlashIcon, KeyIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { api } from "@/lib/api-client";
import { readableError } from "@/lib/readable-error";
import { useLoad } from "@/lib/use-load";
import { useAppState } from "../app-state";
import { ConfirmDialog } from "../confirm-dialog";
import { ListCard } from "../list-card";
import { LoadFailed } from "../load-failed";
import { ComposioRestart, type RestartWait } from "../setup/composio-restart";
import { ConnectionRow } from "./connection-row";
import { Section } from "./section";
import { KeysSkeleton } from "./settings-skeletons";

/** The daemon's own keys cannot be changed from here: the buttons say so. */
const OWN_KEY = "This key is the daemon's own. Change it in the .env file.";
const ACCOUNT_KEPT = "Clots needs this key: it can be replaced, not removed.";

/** The account keys, which are listed whether or not they are set: what to paste, shown in the dialog that adds or replaces one. */
const ACCOUNT_HELP: Record<OnboardingKeyName, ReactNode> = {
  CLOT_GITHUB_TOKEN: (
    <>
      A{" "}
      <a href={GITHUB_NEW_TOKEN_URL} target="_blank" rel="noreferrer" className="underline underline-offset-3">
        classic token
      </a>{" "}
      of a GitHub account of the Clots&rsquo; own, with the repo and workflow scopes. It is checked before it is saved.
    </>
  ),
  COMPOSIO_API_KEY: "The API key that connects services through Composio. It is checked before it is saved, and takes effect when Clots restarts.",
};

const helpOf = (key: KeyRow): ReactNode | undefined => (key.account ? ACCOUNT_HELP[key.name as OnboardingKeyName] : undefined);

const waitOf = (key: KeyRow | undefined): RestartWait => ({ restart: key?.restart, project: key?.waitingFor });

/**
 * The keys in .env: their names and last four characters, each with Replace and Remove. A value is only ever sent, never shown. The
 * account keys come first, set or not, and are added or replaced but never removed. The list loads again when `version` changes (a
 * tool was added or removed, which writes or drops its key) and when the daemon says its configuration changed.
 */
export function Keys({ version }: { version?: unknown }) {
  const { subscribe } = useAppState();
  // Undefined until the daemon has said which there are.
  const { data: keys, status, failure, retrying, retry, reload, poll } = useLoad(() => api<KeyRow[]>("/keys"), { reloadOn: version });
  // `help`: what to paste, for an account key's own row; its name is not asked for.
  const [editing, setEditing] = useState<{ name: string; replace: boolean; help?: ReactNode }>();
  const [removing, setRemoving] = useState<string>();
  const [value, setValue] = useState("");
  const [show, setShow] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => subscribe((event) => event.type === "config.changed" && void reload()), [subscribe, reload]);

  // While a restart is awaited the list is asked for again; a call that fails is only the daemon being down for it.
  const pollRestart = useCallback(async () => {
    // Ordered with the other reads: a poll that began before a delete cannot put the deleted row back.
    const next = await poll();
    return waitOf(next.find((k) => k.restart !== undefined));
  }, [poll]);
  const awaited = keys?.find((k) => k.restart !== undefined);

  const open = (next: NonNullable<typeof editing>) => (setEditing(next), setValue(""), setShow(false), setError(undefined));
  const save = async () => {
    if (!editing || saving) return;
    // Add never replaces: a name that is already set goes through its row's Replace (an account key that is not set yet is still added, and a key Clots itself uses is left to the daemon's own refusal).
    if (!editing.replace && keys?.some((k) => k.name === editing.name && !k.protected && !(k.account === true && k.last4 === ""))) {
      setError(`${editing.name} is already set. Use Replace on its row.`);
      return;
    }
    setError(undefined);
    setSaving(true);
    try {
      await api(`/keys/${encodeURIComponent(editing.name)}`, { method: "PUT", body: { value } });
      toast(`Saved ${editing.name}`);
      setEditing(undefined);
      // The person's own write: a list that cannot be refreshed after it says so.
      await reload({ loud: true });
    } catch (e) {
      setError(readableError(e, "That key could not be saved."));
    } finally {
      setSaving(false);
    }
  };
  const remove = async (name: string) => {
    try {
      await api(`/keys/${encodeURIComponent(name)}`, { method: "DELETE" });
      toast(`Removed ${name}`);
      await reload({ loud: true });
    } catch (e) {
      toast(readableError(e, "That key could not be removed."));
    }
  };

  return (
    <>
      {status === "loading" ? (
        <KeysSkeleton />
      ) : (
        <Section
          title="Keys"
          action={
            <Button variant="ghost" size="sm" disabled={keys === undefined} onClick={() => open({ name: "", replace: false })}>
              <PlusIcon /> Add key
            </Button>
          }
        >
          {keys === undefined ? (
            <LoadFailed message={failure ?? "Couldn't load this page."} retrying={retrying} onRetry={() => void retry()} />
          ) : keys.length > 0 ? (
            <ListCard>
              {keys.map((key) => {
                const help = helpOf(key);
                const unset = key.account === true && key.last4 === "";
                const locked = key.protected ? OWN_KEY : undefined;
                return (
                  <ConnectionRow
                    key={key.name}
                    data-key={key.name}
                    icon={<KeyIcon size={20} aria-hidden />}
                    label={
                      <span className="block truncate" title={key.name}>
                        {key.name}
                      </span>
                    }
                    mono
                    meta={unset ? <span className="font-sans">Not set</span> : `•••• ${key.last4}`}
                  >
                    <Button variant="ghost" size="icon-sm" aria-label={`${unset ? "Add" : "Replace"} ${key.name}`} title={locked} disabled={key.protected} onClick={() => open({ name: key.name, replace: !unset, help })}>
                      {unset ? <PlusIcon /> : <PencilSimpleIcon />}
                    </Button>
                    <Button variant="ghost" size="icon-sm" aria-label={`Remove ${key.name}`} title={help ? ACCOUNT_KEPT : locked} disabled={key.protected || key.account} onClick={() => setRemoving(key.name)}>
                      <TrashIcon />
                    </Button>
                  </ConnectionRow>
                );
              })}
            </ListCard>
          ) : (
            <p className="text-body text-muted-foreground">No key is stored.</p>
          )}
          {awaited ? <ComposioRestart waiting={waitOf(awaited)} poll={pollRestart} /> : null}
        </Section>
      )}
      <Dialog open={editing !== undefined} onOpenChange={(next) => !next && setEditing(undefined)}>
        <DialogContent className="max-w-md">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
            className="contents"
          >
            <DialogHeader>
              <DialogTitle>{editing?.replace ? `Replace ${editing.name}` : editing?.help ? `Add ${editing.name}` : "Add a key"}</DialogTitle>
              {editing?.help ? <DialogDescription>{editing.help}</DialogDescription> : null}
            </DialogHeader>
            {editing?.help ? null : (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="key-name" className="text-label text-foreground-soft">
                  Name
                </Label>
                <Input id="key-name" placeholder="NAME_OF_KEY" value={editing?.name ?? ""} disabled={editing?.replace} onChange={(e) => editing && setEditing({ ...editing, name: e.target.value.toUpperCase() })} className="font-mono text-code md:text-code" autoComplete="off" />
              </div>
            )}
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="key-value" className="text-label text-foreground-soft">
                Value
              </Label>
              <InputGroup>
                <InputGroupInput id="key-value" type={show ? "text" : "password"} value={value} disabled={saving} onChange={(e) => setValue(e.target.value)} className="font-mono text-code md:text-code" autoComplete="off" spellCheck={false} />
                <InputGroupAddon align="inline-end">
                  <InputGroupButton size="icon-xs" aria-label={show ? "Hide the value" : "Show the value"} onClick={() => setShow(!show)}>
                    {show ? <EyeSlashIcon /> : <EyeIcon />}
                  </InputGroupButton>
                </InputGroupAddon>
              </InputGroup>
            </div>
            {error ? (
              <p role="alert" className="text-body text-primary-ink">
                {error}
              </p>
            ) : null}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setEditing(undefined)}>
                Cancel
              </Button>
              <Button type="submit" disabled={(editing?.name ?? "") === "" || value === "" || saving}>
                {saving ? <Spinner /> : null}
                Save
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <ConfirmDialog open={removing !== undefined} onOpenChange={(next) => !next && setRemoving(undefined)} title={`Remove ${removing ?? ""}?`} description="Anything that uses this key stops working until you add it again." confirmLabel="Remove" onConfirm={() => removing && void remove(removing)} />
    </>
  );
}
