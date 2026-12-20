/**
 * Passkey smart wallet for buyers without a browser extension (issue #586).
 * Shares the sponsored WebAuthn smart-account provisioning flow with
 * coop-pwa/src/passkey.ts and adds organisation policy checks (daily limit
 * and approver co-signature for large locks) plus WebAuthn transaction signing.
 */

const sponsor = import.meta.env.VITE_PASSKEY_SPONSOR as string | undefined;
const storageKey = "harvestlock.buyer.passkey.testnet";

export interface OrganizationPolicy {
  dailyLimitStroops: string;
  largeLockThresholdStroops: string;
  approverAddress: string | null;
}

export interface StoredPasskeyAccount {
  credentialId: string;
  address: string;
  policy?: OrganizationPolicy;
}

export function savedAccount(): StoredPasskeyAccount | null {
  try {
    const entry = JSON.parse(localStorage.getItem(storageKey) ?? "null") as Partial<StoredPasskeyAccount> | null;
    if (typeof entry?.credentialId === "string" && typeof entry?.address === "string" && /^C[A-Z2-7]{55}$/.test(entry.address)) {
      return {
        credentialId: entry.credentialId,
        address: entry.address,
        policy: entry.policy,
      };
    }
  } catch {
    /* Storage is optional for the wallet fallback. */
  }
  return null;
}

export function savedAddress(): string | null {
  return savedAccount()?.address ?? null;
}

export function clearSavedAccount(): void {
  try {
    localStorage.removeItem(storageKey);
  } catch {
    /* ignore */
  }
}

export async function available(): Promise<boolean> {
  return Boolean(
    sponsor &&
      window.isSecureContext &&
      window.PublicKeyCredential &&
      typeof PublicKeyCredential.parseCreationOptionsFromJSON === "function" &&
      (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()),
  );
}

async function post<T = Record<string, unknown>>(path: string, body: unknown): Promise<T> {
  const url = new URL(path, sponsor);
  if (url.protocol !== "https:" && url.hostname !== "localhost") {
    throw new Error("Sponsor requires HTTPS");
  }
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    credentials: "omit",
  });
  if (!response.ok) {
    throw new Error("Passkey sponsor unavailable. Try connecting a wallet.");
  }
  return (await response.json()) as T;
}

export async function provision(policy?: OrganizationPolicy): Promise<StoredPasskeyAccount> {
  const { options, challengeId } = await post<{
    options: PublicKeyCredentialCreationOptionsJSON;
    challengeId: string;
  }>("/register/options", { network: "testnet" });

  const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options);
  publicKey.authenticatorSelection = {
    authenticatorAttachment: "platform",
    userVerification: "required",
    residentKey: "required",
  };
  const credential = await navigator.credentials.create({ publicKey });
  if (!(credential instanceof PublicKeyCredential)) {
    throw new Error("Registration cancelled");
  }

  const { address, network, funded, transactionHash } = await post<{
    address: string;
    network: string;
    funded: boolean;
    transactionHash: string;
  }>("/register/deploy", {
    challengeId,
    credential: credential.toJSON(),
    network: "testnet",
    ...(policy ? { policy } : {}),
  });

  if (
    network !== "testnet" ||
    funded !== true ||
    !/^C[A-Z2-7]{55}$/.test(address) ||
    !/^[a-f0-9]{64}$/.test(transactionHash)
  ) {
    throw new Error("Sponsor did not confirm a funded testnet account");
  }

  const account: StoredPasskeyAccount = { credentialId: credential.id, address, policy };
  localStorage.setItem(storageKey, JSON.stringify(account));
  return account;
}

export type PolicyCheckResult =
  | { allowed: true; requiresApprover: boolean }
  | { allowed: false; reason: string };

/**
 * Evaluates organisation policy before signing a lock transaction:
 * - Blocks if `spentTodayStroops + amountStroops > dailyLimitStroops`
 * - Flags `requiresApprover` if `amountStroops >= largeLockThresholdStroops` and an approver is configured
 */
export function checkLockPolicy(
  amountStroops: string,
  spentTodayStroops: string,
  policy?: OrganizationPolicy,
): PolicyCheckResult {
  if (!policy) return { allowed: true, requiresApprover: false };
  const amount = BigInt(amountStroops);
  const spent = BigInt(spentTodayStroops);
  const dailyLimit = BigInt(policy.dailyLimitStroops);
  if (dailyLimit > 0n && spent + amount > dailyLimit) {
    return {
      allowed: false,
      reason: `Lock exceeds daily organisation limit (${policy.dailyLimitStroops} stroops).`,
    };
  }
  const threshold = BigInt(policy.largeLockThresholdStroops);
  const requiresApprover = Boolean(policy.approverAddress && threshold > 0n && amount >= threshold);
  return { allowed: true, requiresApprover };
}

/**
 * Signs a Soroban transaction XDR using the stored passkey credential via
 * WebAuthn assertion and the passkey sponsor's `/sign` endpoint.
 */
export async function signTransactionWithPasskey(
  xdr: string,
  address: string,
  approverCoSignature?: string,
): Promise<string> {
  const account = savedAccount();
  if (!account || account.address !== address) {
    throw new Error("No passkey smart wallet found for this address.");
  }

  const { options, challengeId } = await post<{
    options: PublicKeyCredentialRequestOptionsJSON;
    challengeId: string;
  }>("/sign/options", { address, xdr, network: "testnet" });

  const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options);
  const assertion = await navigator.credentials.get({ publicKey });
  if (!(assertion instanceof PublicKeyCredential)) {
    throw new Error("Passkey signing cancelled");
  }

  const { signedTxXdr } = await post<{ signedTxXdr: string }>("/sign/submit", {
    challengeId,
    address,
    xdr,
    assertion: assertion.toJSON(),
    ...(approverCoSignature ? { approverCoSignature } : {}),
  });

  if (typeof signedTxXdr !== "string" || !signedTxXdr) {
    throw new Error("Passkey sponsor did not return a signed transaction");
  }
  return signedTxXdr;
}
