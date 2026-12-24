import { BASE_FEE, FeeBumpTransaction, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { contractErrorFromSimulation } from "../errors.js";
import { withRetry } from "./retry.js";
import { server, networkPassphrase } from "./rpc.js";
import {
  authEntryAddress,
  finalizeMultiOperationProposal,
  setAuthEntryExpiration,
  type PendingAuthEntry,
} from "./multiParty.js";
import { createReceivableFundingOperations } from "./receivableOperations.js";

export interface ReceivableFundingOperation {
  functionXdr: string;
  entries: PendingAuthEntry[];
}

export interface ReceivableFundingProposal {
  operations: ReceivableFundingOperation[];
  sorobanDataXdr: string;
  cooperativeAuthEntryXdr: string;
}

const VALID_LEDGERS_AHEAD = 17_280;

export async function buildReceivableFundingProposal(input: {
  contractId: string;
  tokenAddress: string;
  lenderAddress: string;
  cooperativeAddress: string;
  principalAmount: bigint;
  repaymentCap: bigint;
}): Promise<ReceivableFundingProposal> {
  const account = await withRetry(() => server.getAccount(input.lenderAddress));
  const [transfer, assignment] = createReceivableFundingOperations(input);
  const txBuilder = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase });
  const tx = txBuilder.addOperation(transfer).addOperation(assignment).setTimeout(60).build();

  const simulation = await withRetry(() => server.simulateTransaction(tx));
  if (rpc.Api.isSimulationError(simulation)) {
    throw (
      contractErrorFromSimulation("assign_receivable", simulation.error) ??
      new Error(`simulation failed for atomic receivable funding: ${simulation.error}`)
    );
  }
  if (!rpc.Api.isSimulationSuccess(simulation)) {
    throw new Error("atomic receivable funding simulation did not succeed");
  }

  const assembled = rpc.assembleTransaction(tx, simulation).build();
  const latestLedger = await withRetry(() => server.getLatestLedger());
  const validUntilLedgerSeq = latestLedger.sequence + VALID_LEDGERS_AHEAD;
  const operations = assembled.operations.map((operation) => {
    if (operation.type !== "invokeHostFunction") {
      throw new Error(`expected a Soroban host function, got ${operation.type}`);
    }
    return {
      functionXdr: operation.func.toXDR("base64"),
      entries: (operation.auth ?? []).map((rawEntry) => {
        const entry = setAuthEntryExpiration(rawEntry, validUntilLedgerSeq);
        return {
          address: authEntryAddress(entry),
          entryXdr: entry.toXDR("base64"),
          signedEntryXdr: null,
        };
      }),
    };
  });
  if (operations.length !== 2) throw new Error("expected payment and assignment operations");

  const cooperativeEntries = operations.flatMap((operation) => operation.entries).filter(
    (entry) => entry.address === input.cooperativeAddress,
  );
  if (cooperativeEntries.length !== 1) {
    throw new Error(`expected one cooperative authorization entry, got ${cooperativeEntries.length}`);
  }
  const otherPartyEntries = operations.flatMap((operation) => operation.entries).filter(
    (entry) => entry.address !== null && entry.address !== input.cooperativeAddress,
  );
  if (otherPartyEntries.length > 0) {
    throw new Error("unexpected non-cooperative authorization entry in receivable funding transaction");
  }

  return {
    operations,
    sorobanDataXdr: simulation.transactionData.build().toXDR("base64"),
    cooperativeAuthEntryXdr: cooperativeEntries[0]!.entryXdr,
  };
}

export function finalizeReceivableFunding(input: {
  lenderAddress: string;
  operations: ReceivableFundingOperation[];
  sorobanDataXdr: string;
}): Promise<string> {
  return finalizeMultiOperationProposal({
    sourcePublicKey: input.lenderAddress,
    operations: input.operations,
    sorobanDataXdr: input.sorobanDataXdr,
  });
}

export function validateReceivableFundingEnvelope(input: {
  signedXdr: string;
  lenderAddress: string;
  cooperativeAddress: string;
  expectedFunctionXdrs: string[];
  signedCooperativeAuthEntryXdr: string;
}): void {
  const transaction = TransactionBuilder.fromXDR(input.signedXdr, networkPassphrase);
  if (transaction instanceof FeeBumpTransaction) throw new Error("fee-bump envelopes are not supported for receivable funding");
  if (transaction.source !== input.lenderAddress) throw new Error("funding transaction source must be the offer's lender");
  if (transaction.operations.length !== input.expectedFunctionXdrs.length) {
    throw new Error("funding transaction has an unexpected number of operations");
  }
  transaction.operations.forEach((operation, index) => {
    if (operation.type !== "invokeHostFunction") throw new Error("funding transaction contains a non-Soroban operation");
    if (operation.func.toXDR("base64") !== input.expectedFunctionXdrs[index]) {
      throw new Error("funding transaction does not match the accepted offer");
    }
  });

  const authEntries = transaction.operations.flatMap((operation) =>
    operation.type === "invokeHostFunction" ? operation.auth ?? [] : [],
  );
  const signedCooperative = authEntries.find(
    (entry) => entry.toXDR("base64") === input.signedCooperativeAuthEntryXdr,
  );
  if (!signedCooperative || authEntryAddress(signedCooperative) !== input.cooperativeAddress) {
    throw new Error("funding transaction is missing the cooperative authorization");
  }
}
