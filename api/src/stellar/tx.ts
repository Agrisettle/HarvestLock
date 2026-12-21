import {
  Address,
  Contract,
  FeeBumpTransaction,
  Asset,
  Operation,
  TransactionBuilder,
  BASE_FEE,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { server, networkPassphrase } from "./rpc.js";
import { withRetry } from "./retry.js";
import { contractErrorFromSimulation } from "../errors.js";
import { withSpan } from "../telemetry.js";

/**
 * Every write in this API follows the same shape: build an unsigned
 * transaction server-side, hand it to the frontend for the *party's own*
 * wallet to sign (buyer/cooperative/warehouse — see lib.rs's require_auth
 * calls, one per party per method), then submit the signed envelope back
 * here. The API never holds a buyer/cooperative/warehouse private key —
 * only the deployer key in deploy.ts, which pays contract-creation fees
 * and is not a party to any commitment. This is deliberate, not an
 * oversight: PRD §4.6 rules out surfacing seed phrases to cooperative
 * users, and the same principle applies to every party, not just farmers.
 */

type InvokeOptions = {
  contractId: string;
  method: string;
  args?: xdr.ScVal[];
  sourcePublicKey: string;
};

/** Traced as `stellar.simulate` (issue #587): account load, simulation and assembly. */
export function buildInvokeTransaction(opts: InvokeOptions): Promise<string> {
  return withSpan("stellar.simulate", { "stellar.contract": opts.contractId, "stellar.method": opts.method }, () => buildInvoke(opts));
}

async function buildInvoke(opts: InvokeOptions): Promise<string> {
  // Retried — see client.ts's simulateRead for why (real, observed
  // transient RPC failures, not speculative hardening).
  const account = await withRetry(() => server.getAccount(opts.sourcePublicKey));
  const contract = new Contract(opts.contractId);

  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase })
    .addOperation(contract.call(opts.method, ...(opts.args ?? [])))
    .setTimeout(60)
    .build();

  const sim = await withRetry(() => server.simulateTransaction(tx));
  if (rpc.Api.isSimulationError(sim)) {
    // An ordinary state-machine rejection is a 409 with the contract's own
    // code/name; only diagnostics with no contract code stay a 5xx.
    throw (
      contractErrorFromSimulation(opts.method, sim.error) ??
      new Error(`simulation failed for ${opts.method}: ${sim.error}`)
    );
  }

  const assembled = rpc.assembleTransaction(tx, sim).build();
  return assembled.toXDR();
}

export async function buildPaymentTransaction(opts: {
  sourcePublicKey: string;
  destinationPublicKey: string;
  amount: string;
}): Promise<string> {
  const account = await withRetry(() => server.getAccount(opts.sourcePublicKey));
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase })
    .addOperation(
      Operation.payment({
        destination: opts.destinationPublicKey,
        asset: Asset.native(),
        amount: opts.amount,
      }),
    )
    .setTimeout(60)
    .build();
  return tx.toXDR();
}

export interface SubmitResult {
  /**
   * PENDING is not an error: the network accepted the transaction but it
   * hadn't been included within this call's poll window. The caller gets
   * the hash back so it can ask GET /transactions/:hash later instead of
   * being told (wrongly) that a real, funds-moving action failed.
   */
  status: "SUCCESS" | "FAILED" | "PENDING";
  hash: string;
  returnValue?: unknown;
}

/**
 * Traced as `stellar.submit` (issue #587), with the send and the
 * confirmation poll as child spans, so a slow submit shows which of the
 * two took the time.
 */
export function submitSignedTransaction(signedXdr: string): Promise<SubmitResult> {
  return withSpan("stellar.submit", {}, async (span) => {
    const result = await submit(signedXdr);
    span.setAttributes({ "stellar.tx.hash": result.hash, "stellar.tx.status": result.status });
    return result;
  });
}

async function submit(signedXdr: string): Promise<SubmitResult> {
  const tx = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
  const sendResult = await server.sendTransaction(tx);

  if (sendResult.status === "ERROR") {
    throw new Error(`transaction rejected at submission: ${JSON.stringify(sendResult.errorResult)}`);
  }

  const hash = sendResult.hash;

  // Soroban RPC's getTransaction is eventually-consistent after send —
  // poll until it leaves NOT_FOUND, same pattern stellar-cli itself uses.
  // A transient throw mid-poll (a bare `fetch failed` hit this exact call
  // while building cancel()'s test coverage) is treated the same as
  // NOT_FOUND — keep polling within the same timeout — rather than
  // aborting the whole wait over one blip.
  const polled = await withSpan("stellar.poll", { "stellar.tx.hash": hash }, async (span) => {
    const started = Date.now();
    const timeoutMs = 30_000;
    let attempts = 0;
    for (;;) {
      attempts++;
      span.setAttribute("stellar.poll.attempts", attempts);
      try {
        const r = await server.getTransaction(hash);
        if (r.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) return r;
      } catch {
        // fall through to the timeout check / sleep below and retry
      }
      if (Date.now() - started > timeoutMs) return null;
      await new Promise((r) => setTimeout(r, 1500));
    }
  });
  if (polled === null) {
    // The transaction was already accepted; only its confirmation is
    // slow. Returning PENDING (rather than throwing) is what lets the
    // route answer 202 and persist the hash for later polling — see
    // db/pendingSubmissions.ts and GET /transactions/:hash.
    return { status: "PENDING", hash };
  }
  const result = polled;

  if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
    return { status: "SUCCESS", hash, returnValue: result.returnValue };
  }
  throw new Error(`transaction ${hash} failed: ${JSON.stringify(result)}`);
}

/**
 * The status-only read behind GET /transactions/:hash. Kept here beside
 * the submission poll rather than in server.ts so the RPC vocabulary
 * (NOT_FOUND/SUCCESS/FAILED) stays in one module. A transient RPC error
 * is reported as PENDING, not a 5xx: the caller's next poll can retry,
 * and a hash that was accepted on-chain shouldn't look like an API
 * outage just because one getTransaction call blipped.
 */
export async function getTransactionStatus(hash: string): Promise<"PENDING" | "SUCCESS" | "FAILED"> {
  let result: rpc.Api.GetTransactionResponse;
  try {
    result = await server.getTransaction(hash);
  } catch {
    return "PENDING";
  }
  if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) return "SUCCESS";
  if (result.status === rpc.Api.GetTransactionStatus.NOT_FOUND) return "PENDING";
  return "FAILED";
}

export interface ContractInvocation {
  status: "SUCCESS" | "FAILED" | "NOT_FOUND";
  /** Set for a successful single contract call: what it called, and with what. */
  call?: { contractId: string; functionName: string; args: unknown[] };
}

/**
 * Reads back what a confirmed transaction invoked, so a record kept off
 * chain (an arbiter's ruling text, issue #580) can be tied to the exact
 * call that carried it out. Fee-bumped envelopes are unwrapped.
 */
export async function getContractInvocation(hash: string): Promise<ContractInvocation> {
  const result = await server.getTransaction(hash);
  if (result.status === rpc.Api.GetTransactionStatus.NOT_FOUND) return { status: "NOT_FOUND" };
  if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) return { status: "FAILED" };
  const parsed = TransactionBuilder.fromXDR(result.envelopeXdr, networkPassphrase);
  const tx = parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;
  const op = tx.operations.length === 1 ? tx.operations[0] : undefined;
  if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") {
    return { status: "SUCCESS" };
  }
  const call = op.func.invokeContract;
  return {
    status: "SUCCESS",
    call: {
      contractId: Address.fromScAddress(call.contractAddress).toString(),
      functionName: call.functionName.toString(),
      args: call.args.map((a) => scValToNative(a)),
    },
  };
}
