// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoadFailed } from "@/components/clots/load-failed";

afterEach(cleanup);

describe("LoadFailed", () => {
  it("shows the message and a Retry button that calls onRetry once", () => {
    const onRetry = vi.fn();
    render(<LoadFailed message="Couldn't load this page." retrying={false} onRetry={onRetry} />);
    expect(screen.getByText("Couldn't load this page.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("reads Retrying… and does nothing when clicked while retrying", () => {
    const onRetry = vi.fn();
    render(<LoadFailed message="x" retrying onRetry={onRetry} />);
    const button = screen.getByRole("button", { name: "Retrying…" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("is an alert, with a button that never submits a form around it", () => {
    render(
      <form onSubmit={(e) => (e.preventDefault(), (document.body.dataset.submitted = "yes"))}>
        <LoadFailed message="x" retrying={false} onRetry={() => undefined} />
      </form>,
    );
    expect(screen.getByRole("alert")).toBeTruthy();
    const button = screen.getByRole("button", { name: "Retry" });
    expect(button.getAttribute("type")).toBe("button");
    fireEvent.click(button);
    expect(document.body.dataset.submitted).toBeUndefined();
  });
});
