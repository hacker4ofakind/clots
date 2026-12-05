"use client";

import type { ComponentType } from "react";
import { setupCardSchema, type MessageView, type SetupCardName } from "@clots/ui-api-schemas";
import { cn } from "@/lib/utils";
import { Markdown } from "../markdown";
import { AddressSetup } from "./address";
import { ComposioSetup } from "./composio";
import { Outcome, Withdrawn, type CardProps } from "./frame";
import { GithubKeySetup } from "./github-key";
import { ImportSetup } from "./import";
import { InboxSetup } from "./inbox";
import { ProjectSetup } from "./project";
import { ProjectBuildSetup } from "./project-build";
import { SignInSetup } from "./sign-in";

const CARDS: { [K in SetupCardName]: ComponentType<CardProps<K>> } = {
  "sign-in": SignInSetup,
  "github-key": GithubKeySetup,
  address: AddressSetup,
  project: ProjectSetup,
  "project-build": ProjectBuildSetup,
  composio: ComposioSetup,
  import: ImportSetup,
  inbox: InboxSetup,
};

/**
 * A `setup` message of the setup chat: its words, then its card while it is live, how it ended once answered, or that it was
 * replaced. The build card stays what it is when it is done: its steps, all ticked.
 */
export function SetupCard({ message }: { message: MessageView }) {
  const parsed = setupCardSchema.safeParse(message.data);
  if (!parsed.success) return <Markdown text={message.text} />;
  const data = parsed.data;
  const Card = CARDS[data.card] as ComponentType<CardProps>;
  // Two cards say their words themselves: the build card's are about a build that may since have ended, and the Composio card drops
  // its words once the key is saved and a restart is awaited.
  const saysItsOwn = (data.card === "project-build" && data.state !== "withdrawn") || (data.card === "composio" && data.state === "live");
  return (
    <div data-setup-message={message.id} data-card={data.card} data-state={data.state} className={cn("flex flex-col gap-3", data.state === "withdrawn" && "opacity-55")}>
      {saysItsOwn ? null : <Markdown text={message.text} />}
      {data.state === "withdrawn" ? <Withdrawn skipped={data.skipped} /> : data.state === "live" || data.card === "project-build" ? <Card messageId={message.id} data={data} text={message.text} /> : <Outcome text={data.outcome ?? "Skipped"} />}
    </div>
  );
}
