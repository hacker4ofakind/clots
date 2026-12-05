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

  it("keeps a code span whole when it holds an address", () => {
    const { container } = render(<Note message={{ id: 1, text: "Run `curl https://example.org/x` first.", data: null } as never} />);
    expect(container.querySelector("code")?.textContent).toBe("curl https://example.org/x");
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toBe("Run curl https://example.org/x first.");
  });

  it("draws an https address as a link that shows all of it", () => {
    const url = "https://linear.app/oauth/authorize?client_id=a&state=b.c";
    const { container } = render(<Note message={{ id: 1, text: `Sign in to linear (see \`docs\`): ${url}. Not http://plain.example.`, data: null } as never} />);
    const links = [...container.querySelectorAll("a")];
    expect(links.map((a) => [a.getAttribute("href"), a.textContent])).toEqual([[url, url]]);
    expect(links[0]!.getAttribute("rel")).toContain("noopener");
    expect(container.textContent).toContain(`${url}. Not http://plain.example.`);
  });
});
