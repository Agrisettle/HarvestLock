import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { IDBFactory } from "fake-indexeddb";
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
import { enqueueRedemption, listQueuedRedemptions } from "./offlineRedemptionQueue";

/** Issue #508: shared session module behavior through warehouse-app's api.ts. */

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
  indexedDB = new IDBFactory();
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

    const tokens = await startSession("GWH");
    expect(tokens.accessToken).toBe("old-access");
    expect(signChallenge).toHaveBeenCalledWith("CHALLENGE", "GWH");

    await expect(getCommitment("CABC")).resolves.toEqual({ status: "Draft" });
    expect(mock).toHaveBeenCalledTimes(5);
    const firstApiCall = mock.mock.calls[2]!;
    expect(new Headers(firstApiCall[1]?.headers).get("authorization")).toBe("Bearer old-access");
    const retryCall = mock.mock.calls[4]!;
    expect(new Headers(retryCall[1]?.headers).get("authorization")).toBe("Bearer new-access");
  });

  it("moves to the expired state when refresh fails and throws SessionExpiredError", async () => {
    const mock = stubFetch(
      json({ challenge: "CHALLENGE", nonce: "NONCE" }),
      json({ accessToken: "old-access", refreshToken: "old-refresh", expiresAt: "2030-01-01T00:00:00Z" }),
      json({ message: "expired" }, 401),
      json({ message: "refresh rejected" }, 401),
    );
    const states: SessionState[] = [];
    const unsubscribe = subscribeSession((state) => states.push(state));

    await startSession("GWH");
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

    await startSession("GWH");
    await expect(getCommitment("CABC")).rejects.toBeInstanceOf(SessionExpiredError);
    expect(mock).toHaveBeenCalledTimes(5);
  });

  it("sign-out clears tokens and queued offline redemptions tied to the identity", async () => {
    stubFetch(
      json({ challenge: "CHALLENGE", nonce: "NONCE" }),
      json({ accessToken: "old-access", refreshToken: "old-refresh", expiresAt: "2030-01-01T00:00:00Z" }),
      json({ ok: true }),
    );

    await startSession("GWH");
    await enqueueRedemption("supplier-1", "CODE-123", "Maize", "device-1");
    const queued = await listQueuedRedemptions();
    expect(queued).toHaveLength(1);
    expect(queued[0]?.identity).toBe("GWH");

    await signOutSession();

    expect(await listQueuedRedemptions()).toHaveLength(0);
    expect(getSessionState()).toMatchObject({ status: "anonymous", address: null });
  });
});
