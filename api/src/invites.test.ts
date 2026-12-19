import { describe, expect, it, vi } from "vitest";
import { InviteError, InviteStore } from "./invites.js";

describe("InviteStore", () => {
  it("supports end-to-end invite -> onboarding -> accepted draft and enforces single-use", async () => {
    const sendSms = vi.fn().mockResolvedValue(undefined);
    const store = new InviteStore({ sendSms });

    const created = await store.createInvite({
      draftId: "draft-123",
      buyerAddress: "GBUYER123",
      phoneNumber: "+254700000001",
      baseUrl: "https://coop.harvestlock.org",
    });

    expect(created.smsSent).toBe(true);
    expect(sendSms).toHaveBeenCalledTimes(1);
    expect(created.inviteUrl).toContain(`?invite=${created.token}`);

    // Cooperative opens link and pre-fills draft
    const fetched = store.getInvite(created.token);
    expect(fetched.draftId).toBe("draft-123");
    expect(fetched.buyerAddress).toBe("GBUYER123");

    // Cooperative completes onboarding and accepts draft
    const accepted = store.acceptInvite(created.token, "GCOOP456");
    expect(accepted.draftId).toBe("draft-123");
    expect(accepted.cooperativeAddress).toBe("GCOOP456");

    // Single-use: subsequent get or accept fails
    expect(() => store.getInvite(created.token)).toThrow(InviteError);
    expect(() => store.acceptInvite(created.token, "GCOOP789")).toThrow("already been used");
  });

  it("rejects expired invites", async () => {
    const store = new InviteStore();
    const created = await store.createInvite({
      draftId: "draft-exp",
      buyerAddress: "GBUYER123",
      ttlMs: 1_000,
    });

    const future = Date.now() + 2_000;
    expect(() => store.getInvite(created.token, future)).toThrow("expired");
  });
});
