import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IntakeForm } from "./IntakeForm";
import { expectNoA11yViolations } from "../a11y";

describe("IntakeForm (#533)", () => {
  it("queues 50 per-bag weights as one intake payload", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<IntakeForm onSubmit={onSubmit} />);

    await user.type(screen.getByLabelText("Crop"), "Maize");
    await user.clear(screen.getByLabelText("Grade index"));
    await user.type(screen.getByLabelText("Grade index"), "1");
    await user.type(screen.getByLabelText("Moisture (%)"), "13.5");
    const weights = Array.from({ length: 50 }, () => "50").join("\n");
    await user.click(screen.getByLabelText(/Bag weights/));
    await user.paste(weights);

    expect(screen.getByText(/50 bags/)).toBeInTheDocument();
    expect(screen.getByText(/2500\.00 kg/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Queue intake" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const payload = onSubmit.mock.calls[0]![0];
    expect(payload.idempotencyKey).toMatch(/^intake-/);
    expect(payload.crop).toBe("Maize");
    expect(payload.gradeIndex).toBe(1);
    expect(payload.moisturePct).toBe(13.5);
    expect(payload.bagWeightsKg).toHaveLength(50);
    expect(payload.bagWeightsKg.every((w: number) => w === 50)).toBe(true);
  });

  it("supports batch weight entry and validates moisture", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<IntakeForm onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText("Crop"), "Rice");
    await user.type(screen.getByLabelText("Moisture (%)"), "120");
    await user.selectOptions(screen.getByLabelText("Weighing mode"), "batch");
    await user.type(screen.getByLabelText("Batch weight (kg)"), "500");
    await user.clear(screen.getByLabelText("Bag count"));
    await user.type(screen.getByLabelText("Bag count"), "10");
    await user.click(screen.getByRole("button", { name: "Queue intake" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Moisture/);
    expect(onSubmit).not.toHaveBeenCalled();

    await user.clear(screen.getByLabelText("Moisture (%)"));
    await user.type(screen.getByLabelText("Moisture (%)"), "12");
    await user.click(screen.getByRole("button", { name: "Queue intake" }));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ crop: "Rice", batchWeightKg: 500, bagCount: 10, moisturePct: 12 }),
    );
  });

  it("passes accessibility checks", async () => {
    const { container } = render(<IntakeForm onSubmit={vi.fn()} />);
    await expectNoA11yViolations(container);
  });
});
