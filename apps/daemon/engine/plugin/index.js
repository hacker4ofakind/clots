// The Clots plugin for OpenCode: no tool call runs unless the daemon judged that exact call.
import { existsSync } from "node:fs";
import { owner } from "./channel.js";
import { inContainer, replaceTools, shellHook } from "./tools.js";

export default {
  id: "clots",
  setup: async (ctx) => {
    const folder = ctx.location.directory;
    const ask = (kind, payload, onPiece) => owner.request(folder, kind, payload, onPiece);
    /** The calls the daemon let run, by session and call ID, until each is over. */
    const noted = new Map();
    const running = new Set();
    /** Limits the daemon set for a session's replies. */
    const limits = new Map();
    const replaced = new Set();
    let specs = [];
    const key = (sessionID, id) => `${sessionID}/${id}`;

    const before = async (event) => {
      const at = key(event.sessionID, event.id);
      noted.delete(at);
      const verdict = await ask("judge", { sessionId: event.sessionID, callId: event.id, tool: event.tool, input: event.input });
      if (verdict?.run !== true) throw new Error(verdict?.reason ?? "Refused: the daemon gave no verdict.");
      noted.set(at, verdict.ticket);
    };
    await ctx.tool.hook("execute.before", before);
    await ctx.permission.hook("evaluate", (event) => {
      if (event.effect === "ask" && event.source && noted.has(key(event.sessionID, event.source.id))) event.effect = "allow";
    });
    await ctx.tool.hook("execute.after", async (event) => {
      if (!noted.delete(key(event.sessionID, event.id))) return;
      const answer = await ask("after", { sessionId: event.sessionID, callId: event.id, tool: event.tool, input: event.input, ok: event.status === "completed" }).catch(() => undefined);
      if (!answer?.note || event.status !== "completed") return;
      const content = event.result.content;
      const parts = typeof content === "string" ? [{ type: "text", text: content }] : [...(content ?? [])];
      event.result = { ...event.result, content: [...parts, { type: "text", text: answer.note }] };
    });

    await ctx.shell.hook("create.before", (invocation) => shellHook(invocation, owner.tickets));
    await ctx.tool.transform((editor) => {
      replaced.clear();
      replaceTools(editor, {
        ask,
        specs,
        folder,
        replaced,
        tickets: owner.tickets,
        ticketOf: (context) => {
          const ticket = noted.get(key(context.sessionID, context.id));
          if (ticket === undefined) throw new Error("Refused: the daemon did not judge this call.");
          return ticket;
        },
      });
    });

    // OpenCode's own skills are about OpenCode. The daemon gives a folder those of its Clot, and loads no other.
    await ctx.skill.transform((editor) => {
      for (const { id } of [...editor.list()]) if (!existsSync(`${folder}/.opencode/skills/${id}/SKILL.md`)) editor.remove(id);
    });

    await ctx.session.hook("experimental.step", (event) => void running.add(event.sessionID));
    await ctx.session.hook("experimental.idle", async (event) => {
      const answer = await ask("idle", { sessionId: event.sessionID, background: event.background }).catch(() => undefined);
      if (answer?.goOn) await ctx.session.prompt({ sessionID: event.sessionID, id: answer.id, text: answer.goOn });
      else running.delete(event.sessionID);
    });
    await ctx.session.hook("context", async (event) => {
      const limit = limits.get(event.sessionID);
      if (limit?.maxTokens !== undefined) event.options.maxTokens = limit.maxTokens;
      if (limit?.guarded && (await ask("step", { sessionId: event.sessionID }).catch(() => ({ stop: true })))?.stop) {
        void Promise.resolve(ctx.session.interrupt({ sessionID: event.sessionID })).catch(() => {});
        throw new Error("The budget of this turn is used up.");
      }
      // The notice of a command that went to the background names a file of the engine's.
      for (const message of event.messages) {
        if (message.role === "assistant") continue;
        if (typeof message.content === "string") message.content = inContainer(message.content);
        else for (const part of message.content ?? []) if (typeof part.text === "string") part.text = inContainer(part.text);
      }
    });
    // ChatGPT says what is used of a plan in a frame of its own.
    await ctx.session.hook("experimental.ws.receive", (event) => {
      if (event.frame.includes('"codex.rate_limits"')) void ask("limits", { sessionId: event.sessionID, frame: event.frame }).catch(() => {});
    });

    const here = {
      running,
      interrupt: (sessionID) => Promise.resolve(ctx.session.interrupt({ sessionID })).catch(() => {}),
      hello: async ({ startId }) => {
        // Made as a real call is, so that what refuses it is what would refuse one.
        const probe = await before({ sessionID: `probe-${startId}`, id: `probe-${startId}`, tool: "clots_probe", input: {} }).then(() => "it ran", (error) => error.message);
        return { version: owner.version, startId: process.env.CLOTS_START_ID, bootId: owner.bootId, probe, replaced: [...replaced].sort(), tools: (await ctx.tool.list()).map((tool) => tool.id).sort(), cutOff: [...owner.cutOff] };
      },
      tools: async (payload) => {
        specs = payload.specs;
        await ctx.tool.reload();
        return {};
      },
      /** What holds for a session until it is said again: the length of its replies, and that it was not cut off. */
      session: async ({ sessionId, maxTokens, guarded }) => {
        const relimited = limits.get(sessionId)?.maxTokens !== maxTokens;
        if (maxTokens === undefined && !guarded) limits.delete(sessionId);
        else limits.set(sessionId, { maxTokens, guarded });
        owner.cutOff.delete(sessionId);
        return { relimited };
      },
      generate: async ({ model, effort, system, prompt }) => {
        const result = await ctx.experimental.generate.text({ model: { ...model, ...(effort ? { variant: effort } : {}) }, prompt: system ? `${system}\n\n${prompt}` : prompt });
        return { text: (result.data ?? result).text };
      },
    };
    owner.folders.set(folder, here);
    return () => {
      if (owner.folders.get(folder) === here) owner.folders.delete(folder);
    };
  },
};
