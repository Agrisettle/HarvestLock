/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_BUILD_SHA?: string;
  readonly VITE_API_URL?: string;
  /** Mainnet API base URL, for the impact stats' mainnet column (#577). Unset until mainnet launches. */
  readonly VITE_MAINNET_API_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
