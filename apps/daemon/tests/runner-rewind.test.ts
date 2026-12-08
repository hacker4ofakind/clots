import { describe, expect, it, vi } from "vitest";
import { promptIdOf, planCut, RewindRefusedError } from "../src/agent/rewind.js";
import { SdkRunner, type SessionIo } from "../src/agent/runner.js";

const line = (e: Record<string, unknown>) => JSON.stringify(e);
const pushedId = promptIdOf("msg-pushed");
const startId = promptIdOf("msg-start");
const firstId = promptIdOf("msg-first");

/** A session as Claude Code writes it: metadata lines without a uuid between the entries, a turn-start prompt, a tool call and a pushed message. */
const transcript = [
  line({ type: "queue-operation" }),
  line({ type: "user", uuid: firstId, parentUuid: null, message: { content: "first" } }),
  line({ type: "assistant", uuid: "a1", parentUuid: firstId }),
  line({ type: "attachment", uuid: "t1", parentUuid: "a1", attachment: { type: "prompt_snapshot" } }),
  line({ type: "last-prompt" }),
  line({ type: "user", uuid: startId, parentUuid: "t1", message: { content: "second" } }),
  line({ type: "assistant", uuid: "a2", parentUuid: startId }),
  line({ type: "user", uuid: "r1", parentUuid: "a2", message: { content: [{ type: "tool_result" }] } }),
  line({ type: "attachment", uuid: "q1", parentUuid: "r1", attachment: { type: "queued_command", source_uuid: pushedId } }),
  line({ type: "assistant", uuid: "a3", parentUuid: "q1" }),
  "",
].join("\n");

describe("promptIdOf", () => {
  it("is stable for one id, differs between ids and is a valid UUID", () => {
    expect(promptIdOf("m1")).toBe(promptIdOf("m1"));
    expect(promptIdOf("m1")).not.toBe(promptIdOf("m2"));
    expect(promptIdOf("m1")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe("planCut", () => {
  it("cuts a turn-start prompt at its parent, counting the metadata lines before it", () => {
    expect(planCut(transcript, startId)).toEqual({ cut: true, keepLines: 4 });
  });

  it("cuts a message pushed into a running turn at the entry before it, a tool result", () => {
    expect(planCut(transcript, pushedId)).toEqual({ cut: true, keepLines: 8 });
  });

  it("keeps nothing when the prompt opened the session", () => {
    expect(planCut(transcript, firstId)).toEqual({ cut: true, keepLines: 0 });
  });

  it("has nothing to cut for a prompt the transcript does not hold", () => {
    expect(planCut(transcript, promptIdOf("never-read"))).toEqual({ cut: false });
  });

  it("refuses when the discarded part holds a queued message the daemon did not send", () => {
    const absorbed = transcript + line({ type: "attachment", uuid: "q2", parentUuid: "a3", attachment: { type: "queued_command" } }) + "\n";
    expect(() => planCut(absorbed, startId)).toThrow(RewindRefusedError);
  });

  it("does not look at what stays", () => {
    const early = line({ type: "attachment", uuid: "q0", parentUuid: null, attachment: { type: "queued_command" } }) + "\n" + transcript;
    expect(planCut(early, startId)).toEqual({ cut: true, keepLines: 5 });
  });
});

describe("SdkRunner.rewindSession", () => {
  const runner = (io: SessionIo) => new SdkRunner({ clot: "t", env: {}, sessionIo: io });

  it("cuts the transcript in place and answers with the same session", async () => {
    const io = { read: vi.fn(async () => transcript), truncate: vi.fn(async () => undefined) };
    expect(await runner(io).rewindSession("s1", startId)).toEqual({ sessionId: "s1", cut: true });
    expect(io.truncate).toHaveBeenCalledWith("clot-t", "s1", 4);
  });

  it("marks a session whose first prompt was rewound as empty", async () => {
    const io = { read: vi.fn(async () => transcript), truncate: vi.fn(async () => undefined) };
    expect(await runner(io).rewindSession("s1", firstId)).toEqual({ sessionId: "s1", cut: true, empty: true });
    expect(io.truncate).toHaveBeenCalledWith("clot-t", "s1", 0);
  });

  it("does not touch the transcript for an absent prompt, or when there is no transcript", async () => {
    const io = { read: vi.fn(async () => transcript), truncate: vi.fn(async () => undefined) };
    expect(await runner(io).rewindSession("s1", promptIdOf("x"))).toEqual({ sessionId: "s1", cut: false });
    const none = { read: vi.fn(async () => undefined), truncate: vi.fn(async () => undefined) };
    expect(await runner(none).rewindSession("s1", startId)).toEqual({ sessionId: "s1", cut: false });
    expect(io.truncate).not.toHaveBeenCalled();
    expect(none.truncate).not.toHaveBeenCalled();
  });

  it("surfaces a refusal as the typed error with nothing changed", async () => {
    const absorbed = transcript + line({ type: "attachment", uuid: "q2", parentUuid: "a3", attachment: { type: "queued_command" } }) + "\n";
    const io = { read: vi.fn(async () => absorbed), truncate: vi.fn(async () => undefined) };
    await expect(runner(io).rewindSession("s1", startId)).rejects.toBeInstanceOf(RewindRefusedError);
    expect(io.truncate).not.toHaveBeenCalled();
  });
});
