/**
 * Shared multi-wallet adapter layer (issues #584, #585).
 * Supports Freighter, xBull, Lobstr, Albedo, Hana, and Ledger via a
 * Stellar Wallets Kit-compatible adapter registry, remembers the last
 * selected wallet in localStorage, and checks network passphrase match.
 */
export const NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";
export const LAST_WALLET_STORAGE_KEY = "harvestlock.wallet.selected";

export type WalletId = "freighter" | "xbull" | "lobstr" | "albedo" | "hana" | "ledger";

export interface WalletMetadata {
  id: WalletId;
  name: string;
  supportsAuthEntry: boolean;
}

export const SUPPORTED_WALLETS: readonly WalletMetadata[] = [
  { id: "freighter", name: "Freighter", supportsAuthEntry: true },
  { id: "xbull", name: "xBull", supportsAuthEntry: true },
  { id: "lobstr", name: "LOBSTR", supportsAuthEntry: false },
  { id: "albedo", name: "Albedo", supportsAuthEntry: false },
  { id: "hana", name: "Hana", supportsAuthEntry: true },
  { id: "ledger", name: "Ledger", supportsAuthEntry: true },
];

export interface FreighterError {
  message: string;
}

export interface FreighterLike {
  isConnected(): Promise<{ isConnected?: boolean; error?: FreighterError }>;
  requestAccess(): Promise<{ address: string; error?: FreighterError }>;
  signTransaction(
    xdr: string,
    opts: { address: string; networkPassphrase: string },
  ): Promise<{ signedTxXdr: string; error?: FreighterError }>;
  signAuthEntry(
    entryXdr: string,
    opts: { address: string; networkPassphrase: string },
  ): Promise<{ signedAuthEntry?: string; error?: FreighterError }>;
  signMessage(
    message: string,
    opts: { address: string; networkPassphrase: string },
  ): Promise<{ signedMessage?: string | Uint8Array; error?: FreighterError }>;
}

export interface WalletAdapter {
  id: WalletId;
  isAvailable(): Promise<boolean>;
  getNetworkPassphrase?(): Promise<string | null>;
  connect(): Promise<string>;
  signTransaction(xdr: string, address: string, networkPassphrase: string): Promise<string>;
  signAuthEntry?(entryXdr: string, address: string, networkPassphrase: string): Promise<string>;
  signMessage?(message: string, address: string, networkPassphrase: string): Promise<string>;
}

function throwIfError(error: FreighterError | undefined): void {
  if (error) {
    throw new Error(typeof error.message === "string" ? error.message : JSON.stringify(error));
  }
}

const NO_EXTENSION_MESSAGE = "No response from Freighter — is the extension installed and unlocked?";
const SIGNING_TIMEOUT_MESSAGE =
  "Freighter didn't respond to the signing request in time — check the extension popup before retrying";

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message = NO_EXTENSION_MESSAGE): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    }),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]);
}

export function assertNetworkMatch(actualPassphrase: string | null | undefined, expected = NETWORK_PASSPHRASE): void {
  if (actualPassphrase && actualPassphrase !== expected) {
    throw new Error(`Wallet network mismatch: expected "${expected}", got "${actualPassphrase}". Switch your wallet to Testnet.`);
  }
}

function injectedKitAdapter(id: WalletId, globalKey: string): WalletAdapter {
  const getProvider = (): Partial<WalletAdapter> | undefined =>
    (globalThis as unknown as Record<string, Partial<WalletAdapter> | undefined>)[globalKey];
  return {
    id,
    async isAvailable() {
      return Boolean(getProvider());
    },
    async getNetworkPassphrase() {
      return (await getProvider()?.getNetworkPassphrase?.()) ?? null;
    },
    async connect() {
      const p = getProvider();
      if (!p?.connect) throw new Error(`${id} wallet is not available in this browser`);
      return p.connect();
    },
    async signTransaction(xdr, address, networkPassphrase) {
      const p = getProvider();
      if (!p?.signTransaction) throw new Error(`${id} wallet is not available in this browser`);
      return p.signTransaction(xdr, address, networkPassphrase);
    },
    async signAuthEntry(entryXdr, address, networkPassphrase) {
      const p = getProvider();
      if (!p?.signAuthEntry) throw new Error(`${id} does not support Soroban auth entry signing`);
      return p.signAuthEntry(entryXdr, address, networkPassphrase);
    },
    async signMessage(message, address, networkPassphrase) {
      const p = getProvider();
      if (!p?.signMessage) throw new Error(`${id} does not support SEP-53 message signing`);
      return p.signMessage(message, address, networkPassphrase);
    },
  };
}

export function createWalletRuntime(freighterApi: FreighterLike) {
  const freighterAdapter: WalletAdapter = {
    id: "freighter",
    async isAvailable() {
      try {
        const result = await withTimeout(freighterApi.isConnected(), 3000);
        return result.isConnected === true && !result.error;
      } catch {
        return false;
      }
    },
    async connect() {
      const result = await withTimeout(freighterApi.requestAccess(), 10_000);
      throwIfError(result.error);
      return result.address;
    },
    async signTransaction(xdr, address, networkPassphrase) {
      const result = await withTimeout(
        freighterApi.signTransaction(xdr, { address, networkPassphrase }),
        60_000,
        SIGNING_TIMEOUT_MESSAGE,
      );
      throwIfError(result.error);
      return result.signedTxXdr;
    },
    async signAuthEntry(entryXdr, address, networkPassphrase) {
      const result = await withTimeout(
        freighterApi.signAuthEntry(entryXdr, { address, networkPassphrase }),
        60_000,
        SIGNING_TIMEOUT_MESSAGE,
      );
      throwIfError(result.error);
      if (!result.signedAuthEntry) throw new Error("Freighter returned no signed auth entry");
      return result.signedAuthEntry;
    },
    async signMessage(message, address, networkPassphrase) {
      const result = await withTimeout(
        freighterApi.signMessage(message, { address, networkPassphrase }),
        60_000,
        SIGNING_TIMEOUT_MESSAGE,
      );
      throwIfError(result.error);
      const signed = result.signedMessage;
      if (!signed) throw new Error("Freighter returned no signature");
      if (typeof signed === "string") return signed;
      let binary = "";
      for (const byte of signed as Uint8Array) binary += String.fromCharCode(byte);
      return btoa(binary);
    },
  };

  const adapters = new Map<WalletId, WalletAdapter>([
    ["freighter", freighterAdapter],
    ["xbull", injectedKitAdapter("xbull", "xBullSDK")],
    ["lobstr", injectedKitAdapter("lobstr", "lobstrSignerExtension")],
    ["albedo", injectedKitAdapter("albedo", "albedo")],
    ["hana", injectedKitAdapter("hana", "hanaWallet")],
    ["ledger", injectedKitAdapter("ledger", "ledgerStellarKit")],
  ]);

  function registerWalletAdapter(adapter: WalletAdapter): void {
    adapters.set(adapter.id, adapter);
  }

  function getSelectedWalletId(): WalletId {
    try {
      const raw = localStorage.getItem(LAST_WALLET_STORAGE_KEY) as WalletId | null;
      if (raw && adapters.has(raw)) return raw;
    } catch {
      /* ignore storage errors */
    }
    return "freighter";
  }

  function selectWallet(id: WalletId): void {
    if (!adapters.has(id)) throw new Error(`Unsupported wallet: ${id}`);
    try {
      localStorage.setItem(LAST_WALLET_STORAGE_KEY, id);
    } catch {
      /* ignore storage errors */
    }
  }

  function activeAdapter(walletId?: WalletId): WalletAdapter {
    const id = walletId ?? getSelectedWalletId();
    return adapters.get(id) ?? freighterAdapter;
  }

  async function isFreighterAvailable(): Promise<boolean> {
    return freighterAdapter.isAvailable();
  }

  async function connectWallet(walletId?: WalletId): Promise<string> {
    const adapter = activeAdapter(walletId);
    if (walletId) selectWallet(walletId);
    const net = await adapter.getNetworkPassphrase?.();
    assertNetworkMatch(net);
    return adapter.connect();
  }

  async function signTransactionXdr(xdr: string, address: string, walletId?: WalletId): Promise<string> {
    const adapter = activeAdapter(walletId);
    const net = await adapter.getNetworkPassphrase?.();
    assertNetworkMatch(net);
    return adapter.signTransaction(xdr, address, NETWORK_PASSPHRASE);
  }

  async function signAuthEntry(entryXdr: string, address: string, walletId?: WalletId): Promise<string> {
    const adapter = activeAdapter(walletId);
    if (!adapter.signAuthEntry) {
      throw new Error(`${adapter.id} does not support Soroban auth entry signing`);
    }
    const net = await adapter.getNetworkPassphrase?.();
    assertNetworkMatch(net);
    return adapter.signAuthEntry(entryXdr, address, NETWORK_PASSPHRASE);
  }

  async function signMessage(message: string, address: string, walletId?: WalletId): Promise<string> {
    const adapter = activeAdapter(walletId);
    if (!adapter.signMessage) {
      throw new Error(`${adapter.id} does not support SEP-53 message signing`);
    }
    const net = await adapter.getNetworkPassphrase?.();
    assertNetworkMatch(net);
    return adapter.signMessage(message, address, NETWORK_PASSPHRASE);
  }

  return {
    registerWalletAdapter,
    getSelectedWalletId,
    selectWallet,
    isFreighterAvailable,
    connectWallet,
    signTransactionXdr,
    signAuthEntry,
    signMessage,
  };
}
