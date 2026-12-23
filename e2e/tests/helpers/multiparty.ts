import { authorizeEntry, inspectAuthEntry, xdr, type Keypair } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE } from "./env";

/**
 * Test-only local signer for a staged Soroban auth entry, mirroring what the
 * injected Freighter stub does through the browser. Keeps the lifecycle suite
 * independent of the page when a scenario only needs to advance chain state.
 */
export async function signEntryForTest(entryXdr: string, signer: Keypair): Promise<string> {
  const entry = xdr.SorobanAuthorizationEntry.fromXDR(entryXdr, "base64");
  const info = inspectAuthEntry(entry);
  if (info.signatureExpirationLedger === null) {
    throw new Error("entry has no address credentials to sign (source_account entries never need signing)");
  }
  const latest = info.signatureExpirationLedger;
  const signed = await authorizeEntry(entry, signer, latest, NETWORK_PASSPHRASE);
  return signed.toXDR("base64");
}
