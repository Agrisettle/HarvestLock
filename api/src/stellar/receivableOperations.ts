import { Address, Contract, nativeToScVal, xdr } from "@stellar/stellar-sdk";

export interface ReceivableFundingOperationsInput {
  contractId: string;
  tokenAddress: string;
  lenderAddress: string;
  cooperativeAddress: string;
  principalAmount: bigint;
  repaymentCap: bigint;
}

/** Payment and assignment are kept as adjacent Soroban operations in one transaction. */
export function createReceivableFundingOperations(
  input: ReceivableFundingOperationsInput,
): [xdr.Operation, xdr.Operation] {
  const transfer = new Contract(input.tokenAddress).call(
    "transfer",
    new Address(input.lenderAddress).toScVal(),
    new Address(input.cooperativeAddress).toScVal(),
    nativeToScVal(input.principalAmount, { type: "i128" }),
  );
  const assignment = new Contract(input.contractId).call(
    "assign_receivable",
    new Address(input.lenderAddress).toScVal(),
    nativeToScVal(input.repaymentCap, { type: "i128" }),
  );
  return [transfer, assignment];
}
