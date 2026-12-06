// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AskSnapshot } from "@clots/ui-api-schemas";
import { ChoiceForm, toggled } from "@/components/clots/choice-form";

afterEach(cleanup);

const snapshot = (questions: NonNullable<AskSnapshot["view"]["questions"]>): AskSnapshot => ({
  id: 1,
  clot: "Nadia",
  kind: "choice",
  summary: "Choice",
  view: { heading: questions[0]!.question, shortHeading: questions[0]!.question, rows: [], questions, pickLabel: "Nadia's pick" },
  deadline: Date.now() + 10 * 60_000,
  timer: "calm",
  state: "open",
  openedAt: Date.now(),
  outsider: false,
});

const runner = { question: "Which runner?", multiSelect: false, picks: [0], options: [{ punchline: "Vitest.", description: "Already set up." }, { punchline: "Jest." }, { punchline: "Ask first." }] };
const checks = { question: "Which checks?", multiSelect: true, picks: [0, 1], options: [{ punchline: "Unit." }, { punchline: "Types." }, { punchline: "E2e." }] };

describe("toggled", () => {
  it("holds the one option clicked in a radio question", () => {
    expect(toggled(runner, [0], 2)).toEqual([2]);
  });
  it("adds or drops the option clicked in a checkbox question, in order", () => {
    expect(toggled(checks, [0, 1], 1)).toEqual([0]);
    expect(toggled(checks, [2], 0)).toEqual([0, 2]);
  });
});

describe("the choice form", () => {
  it("starts with the Clot's picks selected and labelled, and says it auto-picks", () => {
    render(<ChoiceForm snapshot={snapshot([runner])} off={false} working={false} send={() => undefined} />);
    expect((screen.getByRole("radio", { name: /Vitest/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole("radio", { name: /Vitest/ }).closest("label")?.textContent).toContain("(Nadia's pick)");
    expect(screen.getByRole("radio", { name: /Jest/ }).closest("label")?.textContent).not.toContain("pick)");
    expect(document.body.textContent).toContain("Auto-picks in");
    expect(screen.queryByLabelText("Previous question")).toBeNull();
  });

  it("sends the option picked when Ok is pressed on the only question", () => {
    const send = vi.fn();
    render(<ChoiceForm snapshot={snapshot([runner])} off={false} working={false} send={send} />);
    fireEvent.click(screen.getByRole("radio", { name: /Jest/ }));
    fireEvent.click(screen.getByRole("button", { name: "Ok" }));
    expect(send).toHaveBeenCalledWith({ action: "pick", picks: [[1]] });
  });

  it("with several questions, Ok moves on, the arrows move back, and the last Ok sends every answer", async () => {
    const send = vi.fn();
    const { container } = render(<ChoiceForm snapshot={snapshot([runner, checks])} off={false} working={false} send={send} />);
    expect(container.querySelector("[data-choice-nav]")?.textContent).toContain("1/2");
    fireEvent.click(screen.getByRole("radio", { name: /Ask first/ }));
    fireEvent.click(screen.getByRole("button", { name: "Ok" }));
    expect(send).not.toHaveBeenCalled();
    expect(container.querySelector("[data-choice-nav]")?.textContent).toContain("2/2");
    // The next question comes in once the last one has slid out.
    fireEvent.click(await screen.findByRole("checkbox", { name: /Types/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /E2e/ }));
    fireEvent.click(screen.getByLabelText("Previous question"));
    await waitFor(() => expect((screen.getByRole("radio", { name: /Ask first/ }) as HTMLInputElement).checked).toBe(true));
    fireEvent.click(screen.getByLabelText("Next question"));
    await screen.findByRole("checkbox", { name: /Types/ });
    fireEvent.click(screen.getByRole("button", { name: "Ok" }));
    expect(send).toHaveBeenCalledWith({ action: "pick", picks: [[2], [0, 2]] });
  });

  it("sends nothing while it is off", () => {
    const send = vi.fn();
    render(<ChoiceForm snapshot={snapshot([runner])} off={true} working={false} send={send} />);
    fireEvent.click(screen.getByRole("button", { name: "Ok" }));
    expect(send).not.toHaveBeenCalled();
  });
});
