import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  configureApiSession,
  startSession,
  signOutSession,
  getSessionState,
  subscribeSession,
  getCommitment,
  SessionExpiredError,
  type SessionState,
} from "./api";

/**
 * Issue #508: shared session module behavior through this app's api.ts.
 * Covers silent refresh, single 401 retry, expiry state, and sign-out token
 * clearing. The same suite runs in all three frontends.
 */

const json = (body: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 401 ? "Unauthorized" : "OK",
    headers: new Headers(),
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  }) as Response;

function stubFetch(...responses: Response[]) {
  const mock = vi.fn<typeof fetch>();
  for (const response of responses) mock.mockResolvedValueOnce(response);
  vi.stubGlobal("fetch", mock);
  return mock;
}

const signChallenge = vi.fn(async () => "SIGNATURE");

beforeEach(() => {
  signChallenge.mockClear();
  configureApiSession({ signChallenge });
});

afterEach(async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ ok: true })));
  await signOutSession().catch(() => {});
  vi.unstubAllGlobals();
});

describe("frontend session module (#508)", () => {
  it("refreshes once on 401 and retries the original request with the new token", async () => {
    const mock = stubFetch(
      json({ challenge: "CHALLENGE", nonce: "NONCE" }),
      json({ accessToken: "old-access", refreshToken: "old-refresh", expiresAt: "2030-01-01T00:00:00Z" }),
      json({ message: "expired" }, 401),
      json({ accessToken: "new-access", refreshToken: "new-refresh", expiresAt: "2030-01-01T01:00:00Z" }),
      json({ status: "Draft" }),
    );

    const tokens = await startSession("GBUYER");
    expect(tokens.accessToken).toBe("old-access");
    expect(signChallenge).toHaveBeenCalledWith("CHALLENGE", "GBUYER");

    await expect(getCommitment("CABC")).resolves.toEqual({ status: "Draft" });
    expect(mock).toHaveBeenCalledTimes(5);

    const firstApiCall = mock.mock.calls[2]!;
    expect(String(firstApiCall[0])).toContain("/commitments/CABC");
    expect(new Headers(firstApiCall[1]?.headers).get("authorization")).toBe("Bearer old-access");

    const refreshCall = mock.mock.calls[3]!;
    expect(String(refreshCall[0])).toContain("/auth/refresh");
    expect(String(refreshCall[1]?.body)).toContain("old-refresh");

    const retryCall = mock.mock.calls[4]!;
    expect(String(retryCall[0])).toContain("/commitments/CABC");
    expect(new Headers(retryCall[1]?.headers).get("authorization")).toBe("Bearer new-access");
  });

  it("moves to the expired state when refresh fails and throws SessionExpiredError without transport retries", async () => {
    const mock = stubFetch(
      json({ challenge: "CHALLENGE", nonce: "NONCE" }),
      json({ accessToken: "old-access", refreshToken: "old-refresh", expiresAt: "2030-01-01T00:00:00Z" }),
      json({ message: "expired" }, 401),
      json({ message: "refresh rejected" }, 401),
    );
    const states: SessionState[] = [];
    const unsubscribe = subscribeSession((state) => states.push(state));

    await startSession("GBUYER");
    await expect(getCommitment("CABC")).rejects.toBeInstanceOf(SessionExpiredError);
    expect(mock).toHaveBeenCalledTimes(4);
    expect(getSessionState().status).toBe("expired");
    expect(states.at(-1)?.status).toBe("expired");
    unsubscribe();
  });

  it("retries at most once: a second 401 expires the session", async () => {
    const mock = stubFetch(
      json({ challenge: "CHALLENGE", nonce: "NONCE" }),
      json({ accessToken: "old-access", refreshToken: "old-refresh", expiresAt: "2030-01-01T00:00:00Z" }),
      json({ message: "expired" }, 401),
      json({ accessToken: "new-access", refreshToken: "new-refresh", expiresAt: "2030-01-01T01:00:00Z" }),
      json({ message: "still unauthorized" }, 401),
    );

    await startSession("GBUYER");
    await expect(getCommitment("CABC")).rejects.toBeInstanceOf(SessionExpiredError);
    expect(mock).toHaveBeenCalledTimes(5);
    expect(getSessionState().status).toBe("expired");
  });

  it("sign-out clears tokens, calls the identity cleanup hook, and stops sending Authorization", async () => {
    const clearOfflineActions = vi.fn();
    configureApiSession({ signChallenge, clearOfflineActions });
    stubFetch(
      json({ challenge: "CHALLENGE", nonce: "NONCE" }),
      json({ accessToken: "old-access", refreshToken: "old-refresh", expiresAt: "2030-01-01T00:00:00Z" }),
      json({ ok: true }),
      json({ status: "Draft" }),
    );

    await startSession("GBUYER");
    await signOutSession();

    expect(clearOfflineActions).toHaveBeenCalledWith("GBUYER");
    expect(getSessionState()).toMatchObject({ status: "anonymous", address: null });
    expect(getSessionState().expiresAt).toBeNull();

    await getCommitment("CABC");
    const lastCall = mockedFetch().mock.calls.at(-1)!;
    expect(new Headers(lastCall[1]?.headers).get("authorization")).toBeNull();
  });
});

function mockedFetch() {
  return vi.mocked(fetch);
}
