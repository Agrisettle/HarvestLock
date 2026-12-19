import { randomUUID } from "node:crypto";

export interface CoopInvite {
  token: string;
  draftId: string;
  buyerAddress: string;
  phoneNumber?: string;
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
  cooperativeAddress: string | null;
}

export interface CreateInviteInput {
  draftId: string;
  buyerAddress: string;
  phoneNumber?: string;
  ttlMs?: number;
  baseUrl?: string;
}

export interface CreateInviteResult {
  token: string;
  inviteUrl: string;
  expiresAt: number;
  smsSent: boolean;
}

export type SmsSender = (phoneNumber: string, message: string) => Promise<void>;

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export class InviteError extends Error {
  readonly code: "NOT_FOUND" | "EXPIRED" | "ALREADY_USED";

  constructor(code: "NOT_FOUND" | "EXPIRED" | "ALREADY_USED", message: string) {
    super(message);
    this.code = code;
  }
}

export class InviteStore {
  private readonly invites = new Map<string, CoopInvite>();
  private readonly sendSms?: SmsSender;

  constructor(opts: { sendSms?: SmsSender } = {}) {
    this.sendSms = opts.sendSms;
  }

  async createInvite(input: CreateInviteInput): Promise<CreateInviteResult> {
    const token = randomUUID();
    const now = Date.now();
    const expiresAt = now + (input.ttlMs ?? DEFAULT_TTL_MS);
    const baseUrl = input.baseUrl ?? process.env.COOP_PWA_URL ?? "https://coop.harvestlock.org";
    const inviteUrl = `${baseUrl.replace(/\/$/, "")}/?invite=${token}`;

    const invite: CoopInvite = {
      token,
      draftId: input.draftId,
      buyerAddress: input.buyerAddress,
      phoneNumber: input.phoneNumber,
      createdAt: now,
      expiresAt,
      usedAt: null,
      cooperativeAddress: null,
    };
    this.invites.set(token, invite);

    let smsSent = false;
    if (input.phoneNumber && this.sendSms) {
      await this.sendSms(
        input.phoneNumber,
        `You have been invited to join HarvestLock commitment ${input.draftId}. Open: ${inviteUrl}`,
      );
      smsSent = true;
    }

    return { token, inviteUrl, expiresAt, smsSent };
  }

  getInvite(token: string, now = Date.now()): CoopInvite {
    const invite = this.invites.get(token);
    if (!invite) {
      throw new InviteError("NOT_FOUND", "Invite not found");
    }
    if (invite.usedAt !== null) {
      throw new InviteError("ALREADY_USED", "Invite has already been used");
    }
    if (now >= invite.expiresAt) {
      throw new InviteError("EXPIRED", "Invite has expired");
    }
    return invite;
  }

  acceptInvite(
    token: string,
    cooperativeAddress: string,
    now = Date.now(),
  ): { draftId: string; cooperativeAddress: string; acceptedAt: number } {
    const invite = this.getInvite(token, now);
    invite.usedAt = now;
    invite.cooperativeAddress = cooperativeAddress;
    return {
      draftId: invite.draftId,
      cooperativeAddress,
      acceptedAt: now,
    };
  }
}

export const inviteStore = new InviteStore();
