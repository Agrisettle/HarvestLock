import freighterApi from "@stellar/freighter-api";
import { createWalletRuntime, type FreighterLike } from "../../packages/wallet/src/index";

export * from "../../packages/wallet/src/index";
export * from "./sharedProfiles";

export const {
  registerWalletAdapter,
  getSelectedWalletId,
  selectWallet,
  isFreighterAvailable,
  connectWallet,
  signTransactionXdr,
  signAuthEntry,
  signMessage,
} = createWalletRuntime(freighterApi as unknown as FreighterLike);
