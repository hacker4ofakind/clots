// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Note } from "@/components/clots/chat-parts";

afterEach(cleanup);

describe("Note", () => {
  it("draws its `- ` lines as one bulleted list, between the lines around them", () => {
    const text = "Imported from Claude Code.\n- Plugins: pro-skills\n- Skills: tidy\nSend /close in a Clot's chat to use them now";
    const { container } = render(<Note message={{ id: 1, text, data: null } as never} />);
    expect([...container.querySelectorAll("ul > li")].map((li) => li.textContent)).toEqual(["Plugins: pro-skills", "Skills: tidy"]);
    expect([...container.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["Imported from Claude Code.", "Send /close in a Clot's chat to use them now"]);
  });
});
