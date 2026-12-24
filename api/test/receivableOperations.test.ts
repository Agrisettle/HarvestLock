import { describe, expect, it } from "vitest";
import { scValToNative, StrKey } from "@stellar/stellar-sdk";
import { createReceivableFundingOperations } from "../src/stellar/receivableOperations.js";

function contractCall(operation: ReturnType<typeof createReceivableFundingOperations>[number]) {
  if (operation.body.type !== "invokeHostFunction") throw new Error("expected Soroban host function");
  const hostFunction = operation.body.invokeHostFunctionOp.hostFunction;
  if (hostFunction.type !== "hostFunctionTypeInvokeContract") throw new Error("expected contract invocation");
  return hostFunction.invokeContract;
}

describe("atomic receivable funding operations", () => {
  it("places the lender payment and receivable assignment in one ordered Soroban transaction", () => {
    const lender = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1));
    const cooperative = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2));
    const token = StrKey.encodeContract(Buffer.alloc(32, 3));
    const escrow = StrKey.encodeContract(Buffer.alloc(32, 4));
    const [transfer, assignment] = createReceivableFundingOperations({
      tokenAddress: token,
      contractId: escrow,
      lenderAddress: lender,
      cooperativeAddress: cooperative,
      principalAmount: 12_345n,
      repaymentCap: 13_580n,
    });

    const transferCall = contractCall(transfer);
    const assignmentCall = contractCall(assignment);
    expect(transferCall.functionName.toString()).toBe("transfer");
    expect(assignmentCall.functionName.toString()).toBe("assign_receivable");
    expect(transferCall.args.map((arg) => scValToNative(arg))).toEqual([lender, cooperative, 12_345n]);
    expect(assignmentCall.args.map((arg) => scValToNative(arg))).toEqual([lender, 13_580n]);
  });
});
