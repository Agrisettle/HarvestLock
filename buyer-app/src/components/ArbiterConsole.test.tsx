import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArbiterConsole } from "./ArbiterConsole";
import { PublicRulings } from "./PublicRulings";
import * as arbiterApi from "../arbiter";
import * as api from "../api";
import * as wallet from "../wallet";

vi.mock("./EvidenceTimeline", () => ({
  EvidenceTimeline: () => <div data-testid="evidence-timeline" />,
}));

const ARBITER = "GARBITER111111111111111111111111111111111111111111111111";
const CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ArbiterConsole (issue #580)", () => {
  it("loads assigned disputes after signing a queue session, declares no conflict, and submits a ruling", async () => {
    vi.spyOn(wallet, "signMessage").mockResolvedValue("sig-hex");
    vi.spyOn(wallet, "signTransactionXdr").mockResolvedValue("signed-xdr");
    vi.spyOn(api, "submitTx").mockResolvedValue({ status: "SUCCESS", hash: "a".repeat(64) });
    vi.spyOn(api, "waitForTransaction").mockResolvedValue({ status: "SUCCESS", hash: "a".repeat(64) } as never);
    vi.spyOn(arbiterApi, "listArbiterDisputes").mockResolvedValue({
      arbiter: ARBITER,
      disputes: [
        {
          contractId: CONTRACT,
          buyer: "GBUYER",
          cooperative: "GCOOP",
          warehouseOperator: "GWH",
          disputeDeadline: "1800086400",
          reason: "Quantity",
          escalated: true,
          arbitration: null,
          fee: null,
          actions: {
            rule: { method: "arbiter_rule", outcomes: ["Resume", "SplitFunds", "SettleAsAttested"], opensAfter: 1700000000, open: true },
            accept: null,
            ruleSplit: null,
          },
          declaration: {
            id: "decl-1",
            arbiter: ARBITER,
            hasConflict: false,
            statement: "I know none of the parties.",
            signedMessage: "msg",
            signature: "sig",
            createdAt: "2026-12-19T00:00:00Z",
          },
          rulings: [],
        },
      ],
    });
    const ruleSpy = vi.spyOn(arbiterApi, "submitArbiterRuling").mockResolvedValue({
      ruling: {
        id: "rul-1",
        arbiter: ARBITER,
        declarationId: "decl-1",
        method: "arbiter_rule",
        outcome: "SplitFunds",
        cooperativeBps: 6000,
        text: "Weighbridge shows 60% delivered.",
        textSha256: "b".repeat(64),
        signedMessage: "msg",
        signature: "sig",
        createdAt: "2026-12-19T00:00:00Z",
        txHash: null,
        executedAt: null,
      },
      xdr: "unsigned-xdr",
    });
    const execSpy = vi.spyOn(arbiterApi, "recordRulingExecution").mockResolvedValue({} as never);

    render(<ArbiterConsole walletAddress={ARBITER} />);
    await userEvent.click(screen.getByRole("button", { name: /load assigned disputes/i }));
    expect(await screen.findByText("Reason: Quantity")).toBeInTheDocument();

    await userEvent.selectOptions(screen.getByLabelText(/outcome/i), "SplitFunds");
    const pct = screen.getByLabelText(/cooperative share/i);
    await userEvent.clear(pct);
    await userEvent.type(pct, "60");
    await userEvent.type(screen.getByLabelText(/ruling reasons/i), "Weighbridge shows 60% delivered.");
    await userEvent.click(screen.getByRole("button", { name: /sign & submit ruling/i }));

    await waitFor(() => expect(ruleSpy).toHaveBeenCalledWith(CONTRACT, expect.objectContaining({ outcome: "SplitFunds", cooperativeBps: 6000 })));
    await waitFor(() => expect(execSpy).toHaveBeenCalledWith(CONTRACT, "rul-1", "a".repeat(64)));
  });
});

describe("PublicRulings (issue #580)", () => {
  it("renders executed rulings on the commitment detail page", async () => {
    vi.spyOn(arbiterApi, "getPublicRulings").mockResolvedValue({
      contractId: CONTRACT,
      rulings: [
        {
          id: "rul-1",
          arbiter: ARBITER,
          declarationId: "decl-1",
          method: "arbiter_rule",
          outcome: "SplitFunds",
          cooperativeBps: 6000,
          text: "The weighbridge ticket and warehouse log agree on 60%.",
          textSha256: "b".repeat(64),
          signedMessage: "msg",
          signature: "sig",
          createdAt: "2026-12-19T00:00:00Z",
          txHash: "c".repeat(64),
          executedAt: "2026-12-19T00:01:00Z",
          declaration: {
            id: "decl-1",
            arbiter: ARBITER,
            hasConflict: false,
            statement: "No conflict.",
            signedMessage: "dmsg",
            signature: "dsig",
            createdAt: "2026-12-19T00:00:00Z",
          },
        },
      ],
    });

    render(<PublicRulings contractId={CONTRACT} />);
    await userEvent.click(screen.getByRole("button", { name: /view arbiter rulings/i }));
    expect(await screen.findByText(/The weighbridge ticket and warehouse log agree on 60%/)).toBeInTheDocument();
    expect(screen.getByText(/60\.00% cooperative/)).toBeInTheDocument();
  });
});
