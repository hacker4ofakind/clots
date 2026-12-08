import { describe, expect, it } from "vitest";
import type { MessageView } from "@clots/ui-api-schemas";
import { stampedIds, type Item } from "@/components/clots/chat-items";

const item = (id: string, kind: "clot" | "user", text: string, createdAt: number, extra: Partial<Item> = {}): Item => ({ message: { id, kind, text, createdAt } as MessageView, ...extra });

describe("stampedIds", () => {
  it("stamps the last message of a group with the text of the whole group, widget fences as written", () => {
    const fence = "```claritee\n<Text>hi</Text>\n```";
    const stamped = stampedIds([item("u", "user", "q", 0), item("a", "clot", "one", 1000), item("b", "clot", fence, 2000)]);
    expect([...stamped.keys()]).toEqual(["b"]);
    expect(stamped.get("b")).toBe(`one\n\n${fence}`);
  });

  it("starts a new group after a user message and leaves out one still streaming", () => {
    const stamped = stampedIds([item("a", "clot", "one", 0), item("u", "user", "q", 1000), item("b", "clot", "two", 2000), item("c", "clot", "three", 3000, { streaming: true })]);
    expect(stamped.get("a")).toBe("one");
    expect(stamped.has("c")).toBe(false);
  });
});
