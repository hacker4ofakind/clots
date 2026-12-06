// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handoffLabel, Note } from "@/components/clots/chat-parts";

vi.mock("@/components/clots/app-state", () => ({
  useAppState: () => ({
    clots: [
      { name: "Chief of Staff", repository: null, icon: undefined },
      { name: "Truecast", repository: "octo/truecast", icon: { phosphor: "Broadcast", color: "red" } },
    ],
  }),
}));

afterEach(cleanup);

const note = (side: "to" | "from", text = "Draft the launch post.\n\n- Use the new logo") => ({ id: "m1", clot: side === "to" ? "Chief of Staff" : "Truecast", kind: "note", text, data: { handoff: { from: "Chief of Staff", to: "Truecast", side } } }) as never;

describe("a hand-over note", () => {
  it("says who got the work, in the giver's chat, and opens that Clot's chat", () => {
    const { container } = render(<Note message={note("to")} />);
    expect(container.querySelector("[data-handoff]")?.getAttribute("data-handoff")).toBe("to");
    const link = screen.getByRole("link");
    expect(link.textContent).toBe("Handed work off to Truecast");
    expect(link.getAttribute("href")).toBe("/c/Truecast");
  });

  it("says who gave the work, in the receiver's chat, and opens the giver's chat", () => {
    render(<Note message={note("from")} />);
    const link = screen.getByRole("link");
    expect(link.textContent).toBe("Chief of Staff gave a task");
    expect(link.getAttribute("href")).toBe("/c/Chief%20of%20Staff");
  });

  it("keeps what was sent folded until the caret is pressed, and folds it again", async () => {
    render(<Note message={note("to")} />);
    expect(screen.queryByText("Draft the launch post.")).toBeNull();
    const caret = screen.getByRole("button", { name: "Show what was sent" });
    expect(caret.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(caret);
    expect(await screen.findByText("Draft the launch post.")).toBeTruthy();
    expect(screen.getByText("Use the new logo")).toBeTruthy();
    const open = screen.getByRole("button", { name: "Hide what was sent" });
    expect(open.getAttribute("aria-expanded")).toBe("true");
    // The caret only folds: it does not leave the chat.
    expect(screen.getByRole("link").getAttribute("href")).toBe("/c/Truecast");
  });

  it("words a report the other way round in each chat, with the same note", () => {
    const report = (side: "to" | "from") => ({ id: "m3", clot: side === "to" ? "Truecast" : "Chief of Staff", kind: "note", text: "Done: pull request #3.", data: { handoff: { from: "Truecast", to: "Chief of Staff", side, kind: "report" } } }) as never;
    const { container, unmount } = render(<Note message={report("from")} />);
    expect(screen.getByRole("link").textContent).toBe("Truecast replied");
    expect(screen.getByRole("link").getAttribute("href")).toBe("/c/Truecast");
    expect(container.querySelector("[data-handoff]")?.getAttribute("data-handoff")).toBe("from");
    unmount();
    render(<Note message={report("to")} />);
    expect(screen.getByRole("link").textContent).toBe("Forwarded the report to Chief of Staff");
    expect(screen.getByRole("link").getAttribute("href")).toBe("/c/Chief%20of%20Staff");
    // In the chat of the Clot that wrote the report, its text is the message above: nothing to unfold.
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByText("Done: pull request #3.")).toBeNull();
  });

  it("folds the report in the giver's chat, where it is not shown otherwise", () => {
    render(<Note message={{ id: "m5", clot: "Chief of Staff", kind: "note", text: "Done: pull request #3.", data: { handoff: { from: "Truecast", to: "Chief of Staff", side: "from", kind: "report" } } } as never} />);
    fireEvent.click(screen.getByRole("button", { name: "Show what was sent" }));
    expect(screen.getByText("Done: pull request #3.")).toBeTruthy();
  });

  it("says task for a note stored before reports existed", () => {
    expect(handoffLabel({ from: "A", to: "B", side: "to", kind: "task" })).toBe("Handed work off to B");
    const { container } = render(<Note message={{ id: "m4", kind: "note", text: "Old.", data: { handoff: { from: "Chief of Staff", to: "Truecast", side: "to" } } } as never} />);
    expect(container.textContent).toContain("Handed work off to Truecast");
  });

  it("is plain text, with no link, for a Clot that has been deleted", () => {
    render(<Note message={{ ...(note("to") as object), data: { handoff: { from: "Chief of Staff", to: "Gone", side: "to" } } } as never} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("Handed work off to Gone")).toBeTruthy();
  });

  it("leaves an ordinary note, or one with odd data, as the info note it was", () => {
    const { container } = render(<Note message={{ id: "m2", kind: "note", text: "Stopped.", data: { handoff: { nonsense: true } } } as never} />);
    expect(container.querySelector("[data-handoff]")).toBeNull();
    expect(container.textContent).toBe("Stopped.");
  });
});
