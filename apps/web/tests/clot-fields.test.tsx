// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/clots/icon-picker", () => ({ IconPicker: () => <button type="button">Pick an icon</button> }));

import { ClotFields } from "@/components/clots/clot-fields";

const base = { name: "Test", onName: () => undefined, icon: { phosphor: "Sliders", color: "red" }, onIcon: () => undefined, repo: "o/chess", onRepo: () => undefined, errors: {} };
afterEach(cleanup);

describe("ClotFields", () => {
  it("shows the server's errors beside their fields, with the invitation's words", () => {
    render(<ClotFields {...base} errors={{ name: "There is a Clot named Test already.", repo: "clots-dot-dev cannot reach o/chess. Invite clots-dot-dev as a collaborator on the repository. Then press Check again." }} />);
    const [name, repo] = screen.getAllByRole("alert");
    expect(name!.textContent).toBe("There is a Clot named Test already.");
    expect(repo!.textContent).toContain("Invite clots-dot-dev as a collaborator");
    expect(screen.getByLabelText("Name").getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByLabelText("Name").getAttribute("aria-describedby")).toBe(name!.id);
    expect(screen.getByLabelText("GitHub repository").getAttribute("aria-describedby")).toBe(repo!.id);
  });

  it("shows a warning under the repository without marking it wrong", () => {
    render(<ClotFields {...base} id="setup-clot" warning="This token is for me, who owns this repository." />);
    expect(screen.getByRole("status").textContent).toBe("This token is for me, who owns this repository.");
    expect(screen.getByLabelText("GitHub repository").getAttribute("aria-invalid")).toBe("false");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("trims what is typed as the repository, keeps help and notes, and tells when a field is left", () => {
    const onRepo = vi.fn();
    const onLeave = vi.fn();
    render(<ClotFields {...base} onRepo={onRepo} onLeave={onLeave} repoHelp="Optional." repoNote={<p>It will move.</p>} nameDisabled />);
    fireEvent.change(screen.getByLabelText("GitHub repository"), { target: { value: " o/other " } });
    expect(onRepo).toHaveBeenCalledWith("o/other");
    fireEvent.blur(screen.getByLabelText("GitHub repository"));
    expect(onLeave).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Optional.").id).toBe("clot-repo-help");
    expect(screen.getByText("It will move.")).toBeTruthy();
    expect((screen.getByLabelText("Name") as HTMLInputElement).disabled).toBe(true);
  });
});
