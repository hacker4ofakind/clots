import { describe, expect, it } from "vitest";
import { discussionOf, type Discussion } from "@clots/ui-api-schemas";
import { discussionLabel } from "@/components/clots/chat-parts";
import { discussionDraftKey, readPicked, writePicked } from "@/components/clots/discussion";
import { readDraft, writeDraft, type DraftStore } from "@/lib/draft";

const about: Discussion = { proposal: 3, revision: 2, title: "Use gh for GitHub", status: "sent" };

describe("a message about a memory card", () => {
  it("says what became of it, and only a queued one says the card is unchanged", () => {
    expect(discussionLabel(about)).toBe("Discussing “Use gh for GitHub”");
    expect(discussionLabel({ ...about, status: "discussing" })).toBe("Discussing “Use gh for GitHub”");
    expect(discussionLabel({ ...about, status: "revised" })).toBe("Revised “Use gh for GitHub”");
    expect(discussionLabel({ ...about, status: "answered" })).toBe("Discussed “Use gh for GitHub”");
    expect(discussionLabel({ ...about, status: "queued" })).toBe("Queued for next session — card unchanged");
  });

  it("is read from a user message alone, and nothing half written", () => {
    expect(discussionOf({ kind: "user", data: { discuss: about } })).toEqual(about);
    expect(discussionOf({ kind: "clot", data: { discuss: about } })).toBeUndefined();
    expect(discussionOf({ kind: "user", data: { discuss: { proposal: 3 } } })).toBeUndefined();
    expect(discussionOf({ kind: "user", data: null })).toBeUndefined();
  });

  it("keeps its unsent text apart from the chat's draft, per card and revision", () => {
    const kept = new Map<string, string>();
    const store: DraftStore = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v), removeItem: (k) => void kept.delete(k) };
    writeDraft("home", "my message", store);
    writeDraft(discussionDraftKey("home", about), "about it", store);
    expect(readDraft("home", store)).toBe("my message");
    expect(readDraft(discussionDraftKey("home", about), store)).toBe("about it");
    expect(readDraft(discussionDraftKey("home", { ...about, revision: 3 }), store)).toBe("");
  });
});

describe("the card that was being discussed", () => {
  it("is kept for a reload, read back whole, and forgotten when the user leaves the discussion", () => {
    const data = new Map<string, string>();
    const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) };
    const picked = { proposal: 3, revision: 2, title: "Use gh for GitHub", window: 1000 };
    writePicked("home", picked, store);
    expect(readPicked("home", store)).toEqual(picked);
    expect(readPicked("other", store)).toBeUndefined();
    writePicked("home", undefined, store);
    expect(readPicked("home", store)).toBeUndefined();
    data.set("discussing:home", "not json");
    expect(readPicked("home", store)).toBeUndefined();
  });
});
