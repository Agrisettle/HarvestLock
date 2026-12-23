/**
 * Shared session module for buyer-app, coop-pwa and warehouse-app (issue #508).
 *
 * One implementation, not three hand-rolled copies:
 * - starts a session by signing the API's challenge with the connected wallet
 *   (SEP-53 signMessage, via the caller-supplied signer)
 * - keeps the access + refresh tokens in memory only (never localStorage or
 *   sessionStorage, so an XSS or shared handset cannot read a long-lived token)
 * - attaches `Authorization: Bearer <accessToken>` to requests once signed in
 * - on a 401, refreshes once (single-flight) and retries the request once
 * - on refresh failure, moves to the `expired` state, throws SessionExpiredError
 *   and lets the app keep its unsent form state and offer a sign-in button
 * - on sign-out, clears tokens, revokes the server session best-effort and
 *   calls onSignOut(identity) so the app can clear offline queues tied to that
 *   identity
 */

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  refreshExpiresAt?: string;
}

export type SessionStatus = "anonymous" | "authenticated" | "expired";

export interface SessionState {
  status: SessionStatus;
  address: string | null;
  expiresAt: string | null;
}

export class SessionExpiredError extends Error {
  /** Tells packages/core's withRetry to stop instead of retrying a dead session. */
  readonly noRetry = true;
  constructor(message = "Your session expired. Sign in again to continue. Your unsaved form values are kept.") {
    super(message);
    this.name = "SessionExpiredError";
  }
}

export function isSessionExpiredError(err: unknown): err is SessionExpiredError {
  return err instanceof SessionExpiredError || (err instanceof Error && err.name === "SessionExpiredError");
}

export interface SessionClientOptions {
  apiUrl: string;
  signChallenge: (challenge: string, address: string) => Promise<string>;
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  onStateChange?: (state: SessionState) => void;
  onSignOut?: (identity: string | null) => Promise<void> | void;
}

function withAuthHeader(init: RequestInit | undefined, token: string): RequestInit {
  const headers = new Headers(init?.headers ?? undefined);
  headers.set("authorization", `Bearer ${token}`);
  return { ...init, headers };
}

async function readText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

export function createSessionClient(options: SessionClientOptions) {
  const baseUrl = options.apiUrl.replace(/\/+$/, "");
  const rawFetch = options.fetchImpl ?? fetch;
  // Preserve the one-argument fetch(url) call shape when there is no init,
  // so existing callers and tests that assert on the exact fetch call stay
  // unchanged while signed-out apps behave exactly as before.
  const doFetch = (input: string | URL | Request, init?: RequestInit) =>
    init === undefined ? rawFetch(input) : rawFetch(input, init);

  let tokens: SessionTokens | null = null;
  let address: string | null = null;
  let status: SessionStatus = "anonymous";
  let refreshInFlight: Promise<boolean> | null = null;
  const listeners = new Set<(state: SessionState) => void>();

  function snapshot(): SessionState {
    return { status, address, expiresAt: tokens?.expiresAt ?? null };
  }

  function emit(): void {
    const state = snapshot();
    for (const listener of listeners) listener(state);
    options.onStateChange?.(state);
  }

  async function postJson(path: string, body: unknown, headers?: HeadersInit): Promise<Response> {
    const merged = new Headers(headers);
    if (!merged.has("content-type")) merged.set("content-type", "application/json");
    return doFetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: merged,
      body: JSON.stringify(body),
    });
  }

  async function authenticate(nextAddress: string): Promise<SessionTokens> {
    const challengeRes = await postJson("/auth/challenge", { publicKey: nextAddress });
    if (!challengeRes.ok) {
      const text = await readText(challengeRes);
      throw new Error(`session challenge -> ${challengeRes.status}: ${text}`);
    }
    const challengeBody = (await challengeRes.json()) as { challenge?: string; nonce?: string };
    if (typeof challengeBody.challenge !== "string" || typeof challengeBody.nonce !== "string") {
      throw new Error("session challenge response is missing challenge/nonce");
    }
    const signature = await options.signChallenge(challengeBody.challenge, nextAddress);
    const verifyRes = await postJson("/auth/verify", {
      publicKey: nextAddress,
      nonce: challengeBody.nonce,
      signature,
    });
    if (!verifyRes.ok) {
      const text = await readText(verifyRes);
      throw new Error(`session verify -> ${verifyRes.status}: ${text}`);
    }
    const body = (await verifyRes.json()) as Partial<SessionTokens>;
    if (typeof body.accessToken !== "string" || typeof body.refreshToken !== "string" || typeof body.expiresAt !== "string") {
      throw new Error("session verify response did not include tokens");
    }
    tokens = {
      accessToken: body.accessToken,
      refreshToken: body.refreshToken,
      expiresAt: body.expiresAt,
      refreshExpiresAt: body.refreshExpiresAt,
    };
    address = nextAddress;
    status = "authenticated";
    emit();
    return tokens;
  }

  function expire(): void {
    tokens = null;
    status = "expired";
    emit();
  }

  async function refresh(): Promise<boolean> {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
      if (!tokens?.refreshToken) return false;
      try {
        const res = await postJson("/auth/refresh", { refreshToken: tokens.refreshToken });
        if (!res.ok) {
          expire();
          return false;
        }
        const body = (await res.json()) as Partial<SessionTokens>;
        if (typeof body.accessToken !== "string" || typeof body.expiresAt !== "string") {
          expire();
          return false;
        }
        tokens = {
          accessToken: body.accessToken,
          refreshToken: typeof body.refreshToken === "string" ? body.refreshToken : tokens.refreshToken,
          expiresAt: body.expiresAt,
          refreshExpiresAt: body.refreshExpiresAt ?? tokens.refreshExpiresAt,
        };
        status = "authenticated";
        emit();
        return true;
      } catch {
        expire();
        return false;
      }
    })().finally(() => {
      refreshInFlight = null;
    });
    return refreshInFlight;
  }

  /**
   * Fetches with the current access token when signed in, and retries once
   * after a 401 by refreshing. With no session it behaves exactly like plain
   * fetch, so existing unauthenticated flows are unchanged.
   */
  async function authorizedFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    if (!tokens) return doFetch(input, init);
    const first = await doFetch(input, withAuthHeader(init, tokens.accessToken));
    if (first.status !== 401) return first;

    const refreshed = await refresh();
    if (!refreshed || !tokens) {
      expire();
      throw new SessionExpiredError();
    }
    const retried = await doFetch(input, withAuthHeader(init, tokens.accessToken));
    if (retried.status === 401) {
      expire();
      throw new SessionExpiredError();
    }
    return retried;
  }

  async function signOut(): Promise<void> {
    const identity = address;
    const current = tokens;
    tokens = null;
    address = null;
    status = "anonymous";
    emit();
    if (current) {
      try {
        await postJson("/auth/logout", { refreshToken: current.refreshToken }, {
          authorization: `Bearer ${current.accessToken}`,
        });
      } catch {
        // The local tokens/queues are already cleared; a logout network
        // failure must not keep the user signed in on this device.
      }
    }
    try {
      await options.onSignOut?.(identity);
    } catch {
      // Queue cleanup is best-effort; never leave the UI stuck signed in.
    }
  }

  return {
    authenticate,
    refresh,
    authorizedFetch,
    signOut,
    expire,
    getState: snapshot,
    getTokens: () => tokens,
    subscribe(listener: (state: SessionState) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export type SessionClient = ReturnType<typeof createSessionClient>;
