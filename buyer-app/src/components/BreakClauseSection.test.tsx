import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BreakClauseSection } from "./BreakClauseSection";
import * as api from "../api";

vi.mock("../api", () => ({ getBreakClause: vi.fn(), exitBreakClause: vi.fn() }));

const terms = { available: true, penaltyBps: 500, base: "1000000000", penalty: "50000000" };

beforeEach(() => {
  vi.mocked(api.getBreakClause).mockReset();
  vi.mocked(api.exitBreakClause).mockReset();
});

describe("BreakClauseSection", () => {
  it("shows nothing when the clause is not available", async () => {
    vi.mocked(api.getBreakClause).mockResolvedValue({ terms: { ...terms, available: false } });
    const { container } = render(<BreakClauseSection contractId="C1" walletAddress="G1" onExited={() => {}} />);
    await waitFor(() => expect(api.getBreakClause).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the exact penalty and requires a typed reason before exit", async () => {
    vi.mocked(api.getBreakClause).mockResolvedValue({ terms });
    vi.mocked(api.exitBreakClause).mockResolvedValue({ status: "exited" });
    const onExited = vi.fn();
    render(<BreakClauseSection contractId="C1" walletAddress="G1" onExited={onExited} />);
    expect(await screen.findByTestId("break-penalty")).toHaveTextContent("5.00");
    await userEvent.click(screen.getByRole("button", { name: /exit this commitment early/i }));
    const confirm = screen.getByRole("button", { name: /confirm exit/i });
    expect(confirm).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/reason for exit/i), "Delivery terms changed by buyer");
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);
    await waitFor(() => expect(onExited).toHaveBeenCalled());
    expect(api.exitBreakClause).toHaveBeenCalledWith("C1", { party: "G1", reason: "Delivery terms changed by buyer" });
  });

  it("disables exit when the quoted penalty differs from the calculation", async () => {
    vi.mocked(api.getBreakClause).mockResolvedValue({ terms: { ...terms, penalty: "1" } });
    render(<BreakClauseSection contractId="C1" walletAddress="G1" onExited={() => {}} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/does not match/i);
    expect(screen.getByRole("button", { name: /exit this commitment early/i })).toBeDisabled();
  });
});
