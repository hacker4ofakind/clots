import type { AskKind } from "../asks.js";
import { blockedLine } from "./common.js";

export interface PluginUpdatePayload {
  name: string;
  /** The version installed when it was asked. */
  from: string;
  version: string;
  /** The held copy's hash. */
  hash: string;
  /** The hook events and MCP server names it adds. */
  adds: { hooks: string[]; mcp: string[] };
}

export interface PluginUpdateKindDeps {
  /** Applies the held copy; undefined when there is none, or what it was held against has changed. */
  apply(name: string): Promise<{ from: string; to: string } | undefined>;
}

/** The line that says a plugin was updated. */
export const updatedLine = (name: string, from: string, to: string): string => `Updated ${name} from ${from} to ${to}.`;

/**
 * An imported plugin's newer version that adds hooks or MCP servers: held until the user says. Its copy carries neither, but a
 * version that does is worth a look. "Update" applies it; "Keep this version", or silence, keeps the installed one, and the
 * row in Settings offers it later.
 */
export function pluginUpdateKind(d: PluginUpdateKindDeps): AskKind<PluginUpdatePayload> {
  const question = (p: PluginUpdatePayload) => `${p.name} ${p.version} adds hooks or MCP servers. Update anyway? Its hooks stay off either way.`;
  return {
    kind: "plugin-update",
    answers: ["allow", "block"],
    view: (_clot, p) => ({
      heading: question(p),
      shortHeading: `Update ${p.name}?`,
      rows: [
        { label: "Plugin", value: p.name },
        { label: "Version", value: `${p.from} to ${p.version}` },
        ...(p.adds.hooks.length > 0 ? [{ label: "New hooks", value: p.adds.hooks.join(", ") }] : []),
        ...(p.adds.mcp.length > 0 ? [{ label: "New MCP servers", value: p.adds.mcp.join(", ") }] : []),
      ],
      labels: { allow: "Update", block: "Keep this version" },
    }),
    texts: {
      filed: "Put to the user.",
      already: "The user is already being asked about this update.",
      full: (open) => `${open} updates already wait for the user.`,
      notAsked: () => "The user could not be asked just now.",
    },

    async onAnswer(ask, answer, io) {
      const p = ask.payload;
      if (answer.action === "block") {
        await io.close("declined", null, `Kept ${p.name} ${p.from}. Settings, Skills and plugins can still update it.`);
        return;
      }
      if (answer.action !== "allow" || !io.setBusy()) return;
      const done = await d.apply(p.name);
      if (done) await io.close("approved", null, updatedLine(p.name, done.from, done.to));
      else await io.close("failed", null, `${p.name} was not updated: what was waiting has changed.`);
    },

    async onDeadline(ask, io) {
      await io.close("timed_out", null, `${blockedLine(ask)} ${ask.payload.name} stays at ${ask.payload.from}.`);
    },

    async interrupted(ask, io) {
      await io.close("failed", null, `Clots stopped while updating ${ask.payload.name}. Settings, Skills and plugins shows whether the update is still waiting.`);
    },
  };
}
