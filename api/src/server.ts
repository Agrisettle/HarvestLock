import Fastify, { type FastifyBaseLogger } from "fastify";
import cors from "@fastify/cors";
import { bucket, identity, budget, WindowStore, onExceeded } from "./limits.js";
import { registerSponsor } from "./stellar/coopSponsor.js";
import { registerPayoutRoutes } from "./payouts/routes.js";
import { registerSdpWebhookRoutes } from "./payouts/webhooks.js";
import { createSettlementBatch, settledPayoutAmount } from "./payouts/payouts.js";
import { installAudit } from "./audit.js";
import rateLimit from "@fastify/rate-limit";
import { STATUS_CODES } from "node:http";
import { getBuildInfo } from "./buildInfo.js";
import { registerAdminRoutes } from "./admin/routes.js";
import { StrKey, Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import {
  clearReadCache,
  getAllocation,
  getCommitment,
  getAvailableActionsRaw,
  getOracleConfig,
  getOracleRate,
  type Commitment,
} from "./stellar/client.js";
import { assertDeployerBalance, deployContractInstance, initializeArgs } from "./stellar/deploy.js";
import { buildInvokeTransaction, buildPaymentTransaction, submitSignedTransaction, getTransactionStatus } from "./stellar/tx.js";
import { upsertCommitment, listCommitments, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from "./db/commitments.js";
import { pool } from "./db/pool.js";
import { resolveAvailableActions } from "./availableActions.js";
import { buildIcs, deadlineEvents } from "./calendar.js";
import { createFeed, findActiveFeed, revokeFeed, syncFeedEvents, FeedLimitError } from "./db/calendarFeeds.js";
import {
  createDraft,
  deleteDraft,
  getDraft,
  sanitizeDraft,
  updateDraft,
  DraftValidationError,
} from "./db/commitmentDrafts.js";
import { HttpError, BadRequestError, NotFoundError, ForbiddenError, ConfigurationError, ContractError } from "./errors.js";
import { applyReputationConsequences, getStanding } from "./reputation.js";
import {
  notifyCommitmentObserved,
  getNotificationSummary,
  smsLocaleFromEnv,
  ussdShortCodeFromEnv,
  queueAllocationRecordedMessages,
  deliverPendingMessages,
  type NotificationConfig,
} from "./notifications.js";
import { smsProviderFromEnv, type SmsProvider } from "./sms/provider.js";
import { registerSmsWebhookRoutes } from "./sms/webhooks.js";
import { whatsAppProviderFromEnv, type WhatsAppProvider } from "./whatsapp/provider.js";
import { registerUssdRoutes } from "./ussd/session.js";
import {
  webPushSenderFromEnv,
  dispatchPushEvent,
  pushEventsForStatus,
  vapidPublicKeyFromEnv,
  validateSubscriptionInput,
  normalizePreferences,
  PushValidationError,
  type PushSender,
} from "./push.js";
import {
  dbPushStore,
  upsertPushSubscription,
  deletePushSubscription,
  getPushPreferences,
  upsertPushPreferences,
} from "./db/pushSubscriptions.js";
import {
  acceptOverDeliveryOffer,
  declineOverDeliveryOffer,
  validateCreateOfferInput,
  OverDeliveryOfferError,
} from "./overDelivery.js";
import {
  createOverDeliveryOffer,
  getOverDeliveryOffer,
  getOverDeliveryOfferById,
  updateOverDeliveryOfferStatus,
} from "./db/overDeliveryOffers.js";
import {
  checkVerifiedBuyersKybStatus,
  kybConfigFromEnv,
  createKybChallenge,
  verifyBuyerWithAnchor,
  getBuyerKybNotifications,
  getBuyerVerification,
  handleSep12Webhook,
  requireKybVerified,
  defaultKybDeps,
  type KybConfig,
  type KybDeps,
} from "./kyb.js";
import {
  formatWithholdingReportCsv,
  generateWithholdingReport,
  recordWithholdingPayment,
  type RecordWithholdingInput,
} from "./withholdingTax.js";
import {
  bookDeliverySlot,
  getWarehouseCalendar,
  setWarehouseCapacity,
} from "./warehouseBookings.js";
import {
  getLotRegradeHistory,
  getRegradeNotifications,
  regradeLot,
} from "./lotRegrades.js";
import { networkPassphrase, rpcPool } from "./stellar/rpc.js";
import {
  createExposureLimit,
  listExposureLimits,
  deleteExposureLimit,
  checkExposure,
  recordExposureCommitment,
} from "./exposureLimits.js";
import { InviteError, inviteStore } from "./invites.js";
import {
  computeImpactStats,
  createStatsCache,
  readChainStates,
  statsNetwork,
  PAYOUT_DURATIONS_SQL,
  STATS_COMMITMENTS_SQL,
  type ImpactStats,
  type StatsCommitmentRow,
} from "./stats.js";
import { mediationRoutes } from "./mediationRoutes.js";
import { evidenceRoutes } from "./evidenceRoutes.js";
import { monitoringRoutes } from "./monitoringRoutes.js";
import { lotRoutes } from "./lotRoutes.js";
import { supplierRoutes } from "./supplierRoutes.js";
import { voucherRoutes } from "./voucherRoutes.js";
import { bindLotForDelivery, getLot, mirrorLotChainEvent, type LotChainEventType } from "./lots.js";
import { assertWithinCooperativeCapacity, getCooperativeCapacityStatus, setCooperativeCapacity } from "./db/capacity.js";
import { getEventIndexerHealth } from "./eventIndexer.js";
import { recordInitializeEvent } from "./eventProjection.js";
import { createObjectStore, type ObjectStore } from "./objectStore.js";
import { arbiterRoutes } from "./arbiterRoutes.js";
import { appealsRoutes } from "./appealsRoutes.js";
import { profileRoutes } from "./profileRoutes.js";
import { registerMemberAuthRoutes as memberAuthRoutes } from "./memberAuthRoutes.js";
import { registerSessionAuthRoutes as sessionAuthRoutes } from "./sessionAuthRoutes.js";
import { agreementRoutes, type AgreementRouteOptions } from "./agreement/routes.js";
import { jobRoutes } from "./jobs/routes.js";
import { recordObservedEvent, closeEventNotifier } from "./events/store.js";
import { drainEventHooks, registerEventHooks } from "./events/hooks.js";
import { registerStreamRoutes } from "./events/stream.js";
import { registerWebhookRoutes } from "./webhooks/routes.js";
import { registerDeadlineContactRoutes } from "./deadlineRoutes.js";
import { registerReceivablesRoutes } from "./receivablesRoutes.js";
import { registerFeatureFlagRoutes } from "./featureFlagRoutes.js";
import { postgresFeatureFlagStore } from "./db/featureFlags.js";

import { buildMultiPartyProposal, finalizeMultiPartyProposal } from "./stellar/multiParty.js";
import { recoveryRoutes, processRecoveryTimeLocks } from "./recoveryRoutes.js";
import { currentTraceIds } from "./telemetry.js";
import {
  getRungSettings,
  upsertRungSettings,
  recordRung2Consent,
  type TransparencyRung,
} from "./db/transparencyRungs.js";
import { parseCsvImport } from "./csvImport.js";
import { generateSeasonStatement, formatStatementText } from "./statements.js";
import {
  createProposal,
  findActiveProposal,
  getProposalById,
  signProposalEntry,
  markReady,
  markCompleted,
  type PendingMultisigProposal,
} from "./db/pendingMultisigProposals.js";
import {
  createPendingSubmission,
  getPendingSubmission,
  claimPendingSubmissionSuccess,
  markPendingSubmissionFailed,
} from "./db/pendingSubmissions.js";
import {
  stageAllocationMembers,
  recordAllocationMembers,
  getAllocationMembers,
  eraseAllocationMember,
  type StagedAllocationMember,
} from "./db/allocationMembers.js";
import {
  upsertElection,
  getElection,
  createSupplier,
  issueVouchers,
  redeemVoucher,
  listSupplierRedemptions,
  createSupplierPayment,
  confirmSupplierPayment,
  issueReleasedTranche,
} from "./db/vouchers.js";

/**
 * Every route below takes a contract ID at some point. Before this
 * existed, a malformed one (wrong length, bad checksum, a G... account
 * address instead of a C... contract one) reached the Stellar SDK, which
 * throws a plain Error with no status code — Fastify's default handling
 * of that is a 500, which is wrong: it's the caller's bad input, not a
 * server fault. Checked with StrKey.isValidContract, not a regex, since
 * that's the network's own validation, not a guess at its format.
 */
/** Masks bearer tokens in request paths before they reach the logs. */
export function redactSecretPaths(url: string): string {
  return url
    .replace(/(\/calendar\/)[^/?#]+/, "$1[redacted]")
    .replace(/(\/calendar-feeds\/)[^/?#]+/, "$1[redacted]");
}

function requireValidContractId(contractId: string): void {
  if (!StrKey.isValidContract(contractId)) {
    throw new BadRequestError(`not a valid contract ID: ${contractId}`);
  }
}

/**
 * The same discipline for every public key a request carries (party
 * addresses, transaction source accounts): a malformed one used to reach
 * the SDK's Keypair/Address decoding, which throws a plain Error with no
 * status code — an opaque 500 for what is unambiguously bad client
 * input, exactly like the contract-ID case above. StrKey's own validator
 * again, not a regex, and it also handles missing/non-string values
 * (isValid returns false rather than throwing), so `undefined` and `42`
 * fail here as a 400 instead of crashing further down. `fieldName` names
 * the offending field in the message, since routes can carry more than
 * one address.
 */
function requireValidPublicKey(publicKey: string, fieldName: string): void {
  if (!StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new BadRequestError(`${fieldName} is not a valid public key: ${publicKey}`);
  }
}

/**
 * Same discipline again, this time for row IDs: `pending_multisig_proposals.id`
 * is a Postgres UUID column, so a proposalId that isn't a UUID makes the
 * driver throw `invalid input syntax for type uuid` with no status code —
 * an opaque 500 for what is plainly bad client input (issue #202). Format
 * checked here (the schema's own declared shape) rather than letting the
 * query fail, so the caller gets a message naming the field.
 */
function requireValidUuid(value: string, fieldName: string): void {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new BadRequestError(`${fieldName} must be a UUID, got ${value}`);
  }
}

/**
 * Stellar transaction hashes are SHA-256 digests rendered as 64 hex
 * characters. Checked before any Postgres/RPC lookup so a typo'd or
 * truncated hash is a clear 400 rather than a driver/RPC error with no
 * status code.
 */
function requireValidTransactionHash(hash: string): void {
  if (typeof hash !== "string" || !/^[0-9a-f]{64}$/i.test(hash)) {
    throw new BadRequestError(`hash must be 64 hexadecimal characters, got ${hash}`);
  }
}

interface SubmitSideEffects {
  refreshContractId?: string;
  completeProposalId?: string;
  allocationContractId?: string;
  allocationMembers?: StagedAllocationMember[];
  supplierPaymentId?: string;
  voucherRedemptionIds?: string[];
  lotId?: string;
  lotChainEventType?: LotChainEventType;
}

/**
 * The off-chain work that was historically inlined in
 * POST /transactions/submit after a confirmed submission. Shared with
 * GET /transactions/:hash so a transaction that was reported PENDING —
 * and only later landed — still gets exactly the same treatment.
 *
 * Every branch is best-effort and logged, never thrown: the on-chain
 * transaction has already succeeded, so a cache/Postgres failure must not
 * turn that into an error response. The caller guarantees this runs at
 * most once per submission (the atomic claim in
 * db/pendingSubmissions.ts covers the GET path).
 */
/**
 * The observation point for a live chain read: refresh the commitments
 * cache, record the witnessed status transition in the event log
 * (#541-#544 — recording publishes to SSE subscribers, fans out webhooks
 * and recalculates the deadline schedule via src/events/hooks.ts), apply
 * reputation consequences, queue SMS notifications and dispatch Web Push
 * (#624). Every step is best-effort past the cache write itself: the read
 * has already succeeded.
 */
function dispatchStatusPush(
  log: FastifyBaseLogger,
  contractId: string,
  previousStatus: string | null,
  commitment: Commitment,
  pushSender: PushSender | null,
): void {
  if (!pushSender) return;
  for (const { event, parties } of pushEventsForStatus(previousStatus, commitment)) {
    void dispatchPushEvent({ store: dbPushStore, sender: pushSender, event, parties, contractId, log }).catch((err: unknown) => {
      log.warn({ err }, "push dispatch failed");
    });
  }
}

async function observeCommitment(
  log: FastifyBaseLogger,
  contractId: string,
  commitment: Commitment,
  notifications: NotificationConfig,
  pushSender: PushSender | null = null,
): Promise<string | null> {
  const { previousStatus } = await upsertCommitment(contractId, commitment);
  await recordObservedEvent({ contractId, previousStatus, commitment }).catch((err: unknown) => {
    log.warn({ err }, "failed to record commitment event");
  });
  await applyReputationConsequences(contractId, previousStatus, commitment);
  await notifyCommitmentObserved(contractId, previousStatus, commitment, notifications, log).catch((err: unknown) => {
    log.warn({ err }, "failed to record SMS notification events");
  });
  // #518: a settled commitment queues its member remaining payout for the
  // cooperative's one-signature approval. Idempotent on replay; best effort so
  // an SDP/Postgres hiccup never turns an on-chain settlement into an error.
  if (commitment.status === "Settled") {
    const total = settledPayoutAmount(commitment);
    if (total > 0n) {
      await createSettlementBatch(contractId, total).catch((err: unknown) => {
        log.warn({ err }, "failed to create settlement payout batch");
      });
    }
  }
  dispatchStatusPush(log, contractId, previousStatus, commitment, pushSender);
  return previousStatus;
}

async function applySubmitSideEffects(
  log: FastifyBaseLogger,
  effects: SubmitSideEffects,
  notifications: NotificationConfig,
  txHash?: string,
  pushSender: PushSender | null = null,
): Promise<void> {
  if (effects.refreshContractId) {
    const refreshContractId = effects.refreshContractId;
    // A read from moments before the submit can still be in the 5 s read
    // cache (particularly with an injected wallet that signs instantly).
    // Dropping it here makes the post-submit refresh a real chain read, so
    // the API's own cache and the frontend both see the committed state.
    clearReadCache();
    await getCommitment(refreshContractId)
      .then(async (commitment) => {
        // observeCommitment also queues the settlement payout batch (#518).
        const previousStatus = await observeCommitment(log, refreshContractId, commitment, notifications, pushSender);
        const tranche =
          commitment.status === "Advance1Released" ? 1 :
          commitment.status === "Advance2Released" ? 2 : null;
        if (tranche && previousStatus !== commitment.status) {
          const advanceBps = tranche === 1 ? commitment.advance1_bps : commitment.advance2_bps;
          const releasedAmount = (commitment.total_amount * BigInt(advanceBps)) / 10000n;
          const deadline = tranche === 1 ? commitment.advance1_deadline : commitment.advance2_deadline;
          const expiresAt = deadline > 0n
            ? new Date(Number(deadline) * 1000).toISOString()
            : new Date(Date.now() + Number(commitment.claim_window_secs) * 1000).toISOString();
          await issueReleasedTranche({
            contractId: refreshContractId,
            tranche,
            releasedAmount: releasedAmount.toString(),
            expiresAt,
          });
        }
      })
      .catch((err: unknown) => {
        log.warn({ err }, "failed to refresh commitments cache after submit");
      });
  }
  // Marks the proposal finished so a stale "ready to finalize" state
  // doesn't linger for other viewers once the cancel actually landed.
  if (effects.completeProposalId) {
    await markCompleted(effects.completeProposalId).catch((err: unknown) => {
      log.warn({ err }, "failed to mark multisig proposal completed");
    });
  }
  // Persists the phone-number mapping only now that set_allocation has
  // actually landed on-chain -- see stageAllocationMembers's doc comment
  // for why this waits until here instead of writing at build time.
  if (effects.allocationContractId && effects.allocationMembers) {
    const contractId = effects.allocationContractId;
    await recordAllocationMembers(contractId, effects.allocationMembers)
      .then(async (recorded) => {
        // #551: each member's own entitlement SMS (share + USSD PIN),
        // sent once as soon as their row exists -- not gated on any
        // commitment status transition, unlike every other event.
        await queueAllocationRecordedMessages(contractId, recorded, notifications.locale, notifications.ussdShortCode ?? "");
        await deliverPendingMessages(notifications.provider, {
          contractId,
          whatsAppProvider: notifications.whatsAppProvider,
        });
      })
      .catch((err: unknown) => {
        log.warn({ err }, "failed to persist allocation member phone numbers");
      });
  }
  if (effects.supplierPaymentId && effects.voucherRedemptionIds && txHash) {
    await confirmSupplierPayment(
      effects.supplierPaymentId,
      txHash,
      effects.voucherRedemptionIds,
    ).catch((err: unknown) => {
      log.warn({ err }, "failed to confirm supplier voucher payment");
    });
  }
  if (effects.lotId && effects.lotChainEventType) {
    await mirrorLotChainEvent({
      lotId: effects.lotId,
      type: effects.lotChainEventType,
      txHash,
    }).catch((err: unknown) => {
      log.warn({ err }, "failed to mirror lot chain event after submit");
    });
  }
}

/**
 * CORS is a browser permission boundary, not API authentication. Require
 * deployments to name each frontend origin explicitly; an unset value
 * disables cross-origin access until a real frontend origin is known.
 */
function configuredCorsOrigins(): string[] | false {
  const configured = process.env.CORS_ORIGINS?.trim();
  if (!configured) return false;

  const origins = configured.split(",").map((origin) => origin.trim());
  for (const origin of origins) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(`CORS_ORIGINS must contain exact HTTP(S) origins; invalid origin: ${origin}`);
    }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin !== origin) {
      throw new Error(`CORS_ORIGINS must contain exact HTTP(S) origins without paths: ${origin}`);
    }
  }
  return origins;
}

/**
 * Blocks a barred address from appearing on a new commitment — the
 * enforcement half of the off-chain reputation system (see
 * src/reputation.ts and src/db/reputation.ts). Only called for `buyer`
 * and `cooperative`: those are the two roles the default/forfeiture model
 * actually bars (see site/roles.html); the warehouse operator isn't a
 * settlement party in that sense.
 */
async function requireNotBarred(address: string, fieldName: string): Promise<void> {
  const standing = await getStanding(address);
  if (standing?.barred) {
    throw new ForbiddenError(
      `${fieldName} ${address} is barred (${standing.barred_reason}) and cannot be added to a new commitment`,
    );
  }
}

/**
 * Contract methods that take no arguments beyond the invocation itself —
 * every escrow lifecycle transition except `initialize`. Source of truth
 * for which party's key must sign each one is the require_auth() calls in
 * HarvestLock-Contracts/contracts/escrow/src/lib.rs, not this list — this
 * list only decides which HTTP method names are servable, the contract
 * itself enforces who's allowed to actually do it.
 */
const NO_ARG_METHODS = new Set([
  "lock",
  "release_advance_1",
  "claim_advance_1",
  "reclaim_advance_1",
  "mark_checkpoint",
  "release_advance_2",
  "claim_advance_2",
  "reclaim_advance_2",
  // confirm_delivery moved out of this set once it started taking
  // arguments (delivered_quantity/grade_index, PRD §7 shortfall/grade
  // adjustment) — see its own route below, same reason initialize and
  // reassign_buyer aren't in this set either.
  "settle",
  // Needs TWO parties' Soroban auth (buyer AND cooperative — see lib.rs's
  // cancel()), not one. Serving the method here only builds the unsigned
  // XDR; a single classic signature per wallet is NOT enough, and naively
  // signing the same envelope twice fails on submission (tx_bad_auth_extra,
  // see api/README.md). The separate-wallets path is the staged
  // /tx/cancel/propose → /tx/propose/:id/sign pair below.
  "cancel",
  // Two-phase funding / default-forfeiture additions (lib.rs). All four
  // are single-signer or fully permissionless — none need the multi-party
  // signing path `cancel`/`reassign_buyer` do, so they fit the generic
  // no-arg route unchanged.
  "ready_for_delivery", // cooperative-gated
  "fund_remainder", // buyer-gated
  "expire_remainder_window", // permissionless — the buyer-default sweep
  "reclaim_on_nondelivery", // buyer-gated — the seller-non-delivery reclaim
  // Dispute flagging (lib.rs). flag_dispute has its own route below (it
  // takes an argument). resolve_dispute needs all THREE parties' auth —
  // same multi-party caveat as cancel above (signing the envelope once per
  // party does not work), served here only so its unsigned XDR can be
  // built; the separate-wallets path is its staged
  // /tx/resolve-dispute/propose route below. expire_dispute_window is
  // permissionless, same shape as expire_remainder_window.
  "resolve_dispute",
  "expire_dispute_window",
]);

/** bigint doesn't survive JSON.stringify — stringify it explicitly at the HTTP boundary. */
function serializeCommitment(c: Commitment) {
  return {
    ...c,
    total_amount: c.total_amount.toString(),
    claim_window_secs: c.claim_window_secs.toString(),
    remainder_window_secs: c.remainder_window_secs.toString(),
    created_at: c.created_at.toString(),
    delivery_deadline: c.delivery_deadline.toString(),
    advance1_deadline: c.advance1_deadline.toString(),
    advance2_deadline: c.advance2_deadline.toString(),
    remainder_deadline: c.remainder_deadline.toString(),
    fx_adjusted_total: c.fx_adjusted_total.toString(),
    fx_shortfall_amount: c.fx_shortfall_amount.toString(),
    fx_shortfall_deadline: c.fx_shortfall_deadline.toString(),
    dispute_deadline: c.dispute_deadline.toString(),
  };
}

// lib.rs enforces no floor/ceiling on any of these three window values
// (same reasoning as contracts HANDOFF.md item 5 for claim_window_secs:
// "as much a business decision as a technical one" — deliberately left as
// an API-level check, not a protocol invariant). All three are engineering
// defaults, not values anyone has validated against real cooperative/buyer
// behavior yet — revisit once there's a real pilot to observe.
//
// claim_window_secs: 1 hour floor (short enough to not stall a real
// commitment, long enough that an inattentive cooperative isn't set up to
// fail by a window closing before anyone could reasonably notice it
// opened), 90-day ceiling (generous relative to the mid-season-checkpoint
// cadence PRD §7 describes; mainly a guard against a fat-fingered value).
const MIN_CLAIM_WINDOW_SECS = 3600;
const MAX_CLAIM_WINDOW_SECS = 60 * 60 * 24 * 90;

// remainder_window_secs: the buyer's deadline to fund the remainder once
// the cooperative signals ready_for_delivery — missing it is an immediate
// permanent bar (this session's product decision, see TASKS.md), so the
// floor needs to be long enough a buyer genuinely has a fair chance to act,
// not so short that a missed notification becomes a default. Same 1-hour
// technical floor as claim_window_secs, but the recommended/default value
// (see buyer-app's CreateCommitmentForm) is 7 days, not this floor.
// 30-day ceiling: a remainder payment sitting "pending" for over a month
// stops looking like two-phase funding and starts looking like the
// deposit-only design was pointless.
const MIN_REMAINDER_WINDOW_SECS = 3600;
const MAX_REMAINDER_WINDOW_SECS = 60 * 60 * 24 * 30;

// delivery_window_secs: the overall deadline from initialize() until
// confirm_delivery must have happened, or the buyer can reclaim escrow and
// the cooperative is forfeiture-eligible (graduated, 3-strike — see
// TASKS.md). Floor is a full day, not an hour — unlike the other two
// windows this spans actual physical delivery, not just a wallet signature.
// 365-day ceiling: generous relative to any realistic agricultural season,
// mainly a guard against a fat-fingered value.
const MIN_DELIVERY_WINDOW_SECS = 60 * 60 * 24;
const MAX_DELIVERY_WINDOW_SECS = 60 * 60 * 24 * 365;

// The largest value initialize()'s i128 fields (total_amount, and
// OracleConfig's denominated_amount) can carry. nativeToScVal throws a
// plain Error for anything bigger, so an oversized digit string from a
// caller used to surface as an opaque 500 — checked as a 400 up front,
// same bug class as the malformed-address checks above (issue #201).
// The u32 fields have their own ceilings where they're validated
// (contractedQuantity against 2^32-1, bps fields against 10000).
const I128_MAX = 2n ** 127n - 1n;

// How long a proposal stays open for the other parties to sign before a
// fresh one can be proposed instead. Generous, matching the ~24-hour
// ledger-sequence window multiParty.ts already sets on the auth entries
// themselves (VALID_LEDGERS_AHEAD) -- the two should stay roughly in
// sync, since an "active" Postgres row referencing already-expired
// on-chain auth entries would be pointless.
const MULTISIG_PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;

/** Public shape of a multisig proposal -- hides internal fields (func/sorobanData XDR, already-signed entries) a client never needs. */
function serializeProposal(row: PendingMultisigProposal) {
  const pendingEntries = row.auth_entries
    .filter((e) => e.address !== null && e.signedEntryXdr === null)
    .map((e) => ({ address: e.address, entry_xdr: e.entryXdr }));
  return {
    id: row.id,
    contract_id: row.contract_id,
    method: row.method,
    proposer_address: row.proposer_address,
    status: row.status,
    pending_entries: pendingEntries,
    ready_xdr: row.status === "ready" ? row.final_xdr : null,
  };
}

interface InitializeBody {
  buyer: string;
  cooperative: string;
  warehouseOperator: string;
  token: string;
  totalAmount: string;
  advance1Bps: number;
  advance2Bps: number;
  claimWindowSecs: string;
  remainderWindowSecs: string;
  deliveryWindowSecs: string;
  contractedQuantity: number;
  gradePriceBps: number[];
  // Omit, or pass null, for a plain deal that needs no conversion -- see
  // lib.rs's OracleConfig doc comment (PRD §16.3).
  oracleConfig?: { oracleContract: string; priceAsset: string; maxAgeSecs: string; denominatedAmount: string } | null;
  sourcePublicKey: string;
}

export interface BuildServerOptions {
  /**
   * Overrides the SMS gateway chosen from SMS_PROVIDER. Tests use it to
   * capture messages; production leaves it unset.
   */
  smsProvider?: SmsProvider;
  /** Overrides the WhatsApp gateway chosen from WHATSAPP_PROVIDER (#548). Tests use it to capture messages. */
  whatsAppProvider?: WhatsAppProvider;
  /** Overrides KYB env config and the anchor network layer (tests). */
  kybConfig?: KybConfig;
  kybDeps?: KybDeps;
  /** Overrides how `GET /stats` computes its figures (tests); production reads Postgres and the chain. */
  statsLoader?: () => Promise<ImpactStats>;
  /** Content-addressed object storage for evidence and lot photos (#535); tests inject one. */
  objectStore?: ObjectStore;
  /** Pins the arbiter routes' clock, in unix seconds (tests). */
  arbiterNowSecs?: () => number;
  /** Overrides how the agreement routes read a commitment's terms (tests); production reads live via get_commitment/get_oracle_config. */
  agreementFetchTerms?: AgreementRouteOptions["fetchTerms"];
  /** Issue #624: Web Push sender. Tests inject a capture sender; production reads VAPID_* from env. */
  pushSender?: PushSender | null;

}

/** The production `GET /stats` computation: every cached commitment's live state, plus observed payout times. */
async function loadImpactStats(): Promise<ImpactStats> {
  const { rows } = await pool.query<StatsCommitmentRow>(STATS_COMMITMENTS_SQL);
  const chain = await readChainStates(
    rows.map((r) => r.contract_id),
    (contractId) => getCommitment(contractId),
  );
  const durations = await pool.query<{ secs: number }>(PAYOUT_DURATIONS_SQL);
  return computeImpactStats({
    rows,
    chain,
    payoutDurationsSecs: durations.rows.map((r) => Number(r.secs)),
    network: statsNetwork(networkPassphrase),
    now: new Date(),
  });
}

export async function buildServer(options: BuildServerOptions = {}) {
  // Every log line carries the active trace and span ids when tracing is on
  // (issue #587, docs/tracing.md), so a log line leads straight to its trace.
  const app = Fastify({
    logger: {
      mixin() {
        const ids = currentTraceIds();
        return ids ? { trace_id: ids.traceId, span_id: ids.spanId } : {};
      },
      serializers: {
        // Calendar feed tokens are bearer secrets that travel in the URL;
        // keep them out of access logs.
        req(req) {
          return {
            method: req.method,
            url: redactSecretPaths(req.url ?? ""),
            hostname: req.hostname,
            remoteAddress: req.ip,
            remotePort: req.socket?.remotePort,
          };
        },
      },
    },
  });

  // Keep the exact JSON bytes for webhook signature checks while preserving
  // normal parsed JSON for every other route.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    const raw = typeof body === "string" ? body : "";
    (req as typeof req & { rawBody?: string }).rawBody = raw;
    if (!raw.trim()) return done(null, {});
    try {
      done(null, JSON.parse(raw));
    } catch {
      // Keep Fastify's default wording and 400 status for malformed JSON.
      const bad = new Error("Body is not valid JSON but content-type is set to 'application/json'") as Error & {
        statusCode?: number;
      };
      bad.statusCode = 400;
      done(bad, undefined);
    }
  });

  // Resolved once at boot so a misconfigured gateway (SMS_PROVIDER=termii
  // without its key, an unknown SMS_LOCALE) fails the process at startup,
  // not on the first farmer-facing event weeks later.
  const notifications: NotificationConfig = {
    provider: options.smsProvider ?? smsProviderFromEnv(),
    locale: smsLocaleFromEnv(),
    whatsAppProvider: options.whatsAppProvider ?? whatsAppProviderFromEnv(),
    ussdShortCode: ussdShortCodeFromEnv(),
  };
  const pushSender: PushSender | null =
    options.pushSender === undefined ? webPushSenderFromEnv() : options.pushSender;
  // Same boot-time resolution for buyer KYB (src/kyb.ts): enforcing
  // with no trusted anchor configured is refused here rather than
  // silently blocking every new commitment.
  const kyb: KybConfig = options.kybConfig ?? kybConfigFromEnv(networkPassphrase);
  const kybDeps: KybDeps = options.kybDeps ?? defaultKybDeps;

  // Never reflect arbitrary Origin headers. Set CORS_ORIGINS to a comma-
  // separated list of exact frontend origins once deployment domains are
  // known; until then browser cross-origin access stays disabled. CORS is
  // not authentication: transaction writes still rely on contract auth.
  app.register(cors, { origin: configuredCorsOrigins() });

  // Await registration before defining routes so onRoute installs the hook.
  if (process.env.NODE_ENV !== "test") {
    installAudit(app);
    await app.register(rateLimit, {
      store: WindowStore, timeWindow: 60_000, max: budget, onExceeded,
      keyGenerator: req => bucket(req.method, req.routeOptions.url ?? "") + ":" + identity(req),
    });
  }

  // Explicit, not left to Fastify's own default handler (audit finding,
  // 9 Sept 2026 -- a comment here used to claim this existed before it
  // actually did). `HttpError` subclasses (BadRequestError, ForbiddenError)
  // keep exactly the behavior Fastify's default already gave them --
  // their own statusCode, their own message, both written to be
  // client-facing on purpose. `ContractError` additionally carries the
  // contract's own `{ code, name }` (see errors.ts), so a state-machine
  // rejection is a structured 409 (or a 404 on a read) rather than a 500
  // that looks like an outage. `ConfigurationError` (a missing/invalid
  // deployment env var, see errors.ts) is the one category genuinely
  // worth hiding from an external caller -- it's an operator mistake,
  // not client input, and naming the specific env var externally is
  // pure information disclosure with zero benefit to a legitimate
  // caller. Everything else (genuine RPC/transport failures, submission
  // timeouts, SDK decoding assertions) is deliberately left to
  // propagate with its real message and original statusCode, same as
  // before this handler existed. Checked, not assumed, that this doesn't
  // leak secret material: Keypair.fromSecret() never echoes an invalid
  // value back in its error message, and this project's own testing of
  // a pg connection failure showed an empty `.message`, not connection
  // detail -- see api/HANDOFF.md.
  // The trace id on every response, and in every error body below, so a
  // user's report of a failed request can be found in the tracing backend.
  app.addHook("onSend", async (_req, reply, payload) => {
    const ids = currentTraceIds();
    if (ids) reply.header("x-trace-id", ids.traceId);
    return payload;
  });

  // Error bodies gain `traceId` only when tracing is on, so the envelope
  // is unchanged otherwise.
  const withTrace = <T extends object>(body: T): T & { traceId?: string } => {
    const ids = currentTraceIds();
    return ids ? { ...body, traceId: ids.traceId } : body;
  };

  app.setErrorHandler((err, req, reply) => {
    // {statusCode, error, message} -- Fastify's own default shape, matched
    // exactly (not `{ error: message }`, a real mistake caught by every
    // existing test that reads `.json().message`, not `.json().error`,
    // for a thrown HttpError -- this handler replaces Fastify's default,
    // it isn't free to invent a different one).
    if (err instanceof ContractError) {
      return reply.code(err.statusCode).send(
        withTrace({
          statusCode: err.statusCode,
          error: STATUS_CODES[err.statusCode],
          message: err.message,
          contractError: err.contractError,
        }),
      );
    }
    if (err instanceof HttpError) {
      return reply.code(err.statusCode).send(withTrace({ statusCode: err.statusCode, error: STATUS_CODES[err.statusCode], message: err.message }));
    }
    if (err instanceof ConfigurationError) {
      req.log.error(err, "configuration error");
      return reply
        .code(500)
        .send(withTrace({ statusCode: 500, error: STATUS_CODES[500], message: "server is misconfigured — check the deployment logs" }));
    }
    req.log.error(err);
    const message = err instanceof Error ? err.message : String(err);
    const statusCode =
      err instanceof Error && "statusCode" in err && typeof err.statusCode === "number" ? err.statusCode : 500;
    return reply.code(statusCode).send(withTrace({ statusCode, error: STATUS_CODES[statusCode], message }));
  });

  // Fastify leaves `req.body` undefined for a request that declares no
  // Content-Type at all (an unsupported type is already a 415, and a
  // declared-but-empty JSON body already a 400 — both Fastify's own
  // handling, before any route code runs). Every handler below reads
  // fields off `req.body` directly, so that absence used to crash with
  // "Cannot read properties of undefined (reading '<field>')" — an
  // unhandled 500 for what is just a request that forgot its body.
  // Normalizing to an empty object lets each route's own field checks
  // answer with their normal, clear 400 instead. Found in the dispute-
  // route bad-input audit (issue #205): a bare POST to
  // /tx/flag-dispute with no body 500'd exactly this way.
  app.addHook("preValidation", async (req) => {
    if (req.body === undefined) req.body = {};
  });

  app.get("/health", async (_req, reply) => {
    let database: "ok" | "unavailable" = "ok";
    try {
      await pool.query("SELECT 1");
    } catch (err) {
      database = "unavailable";
      app.log.error({ err }, "health check could not reach Postgres");
    }

    // Public endpoint: expose health and latency only. Provider URLs can embed
    // API keys and raw error text can leak internals, so neither is returned.
    const providers = rpcPool.getMetrics().map((p, i) => ({
      name: `provider-${i + 1}`,
      healthy: p.healthy,
      latencyMs: p.latencyMs,
      consecutiveFailures: p.consecutiveFailures,
    }));
    const healthyRpcCount = providers.filter((p) => p.healthy).length;
    const rpcStatus: "ok" | "degraded" | "unavailable" =
      healthyRpcCount === 0
        ? "unavailable"
        : healthyRpcCount < providers.length
          ? "degraded"
          : "ok";

    const smsConfigured = Boolean(process.env.SMS_PROVIDER_URL || process.env.TWILIO_ACCOUNT_SID);
    const smsStatus: "ok" | "unconfigured" = smsConfigured ? "ok" : "unconfigured";

    const maxEventLag = Number(process.env.EVENT_INGEST_MAX_LAG_LEDGERS ?? 100);
    let eventsStatus: {
      status: "ok" | "lagging" | "unknown";
      lagLedgers: number | null;
      lastIndexedLedger: number | null;
      latestLedger: number | null;
      lastRunAt: string | null;
    } = {
      status: "unknown",
      lagLedgers: null,
      lastIndexedLedger: null,
      latestLedger: null,
      lastRunAt: null,
    };
    try {
      if (database === "ok") {
        const eventHealth = await getEventIndexerHealth();
        if (eventHealth) {
          eventsStatus = {
            status:
              eventHealth.lagLedgers === null
                ? "unknown"
                : eventHealth.lagLedgers > (Number.isFinite(maxEventLag) ? maxEventLag : 100)
                  ? "lagging"
                  : "ok",
            lagLedgers: eventHealth.lagLedgers,
            lastIndexedLedger: eventHealth.lastIndexedLedger,
            latestLedger: eventHealth.latestLedger,
            lastRunAt: eventHealth.lastRunAt,
          };
        }
      }
    } catch (err) {
      app.log.error({ err }, "health check could not read event indexer lag");
    }

    const incidents: Array<{
      id: string;
      title: string;
      status: string;
      updatedAt: string;
      message: string;
    }> = [];
    const now = new Date().toISOString();
    if (database === "unavailable") {
      incidents.push({
        id: "db-unavailable",
        title: "Database connectivity issue",
        status: "investigating",
        updatedAt: now,
        message: "API cannot reach the primary PostgreSQL database.",
      });
    }
    if (rpcStatus === "unavailable") {
      incidents.push({
        id: "rpc-unavailable",
        title: "Stellar RPC providers unreachable",
        status: "investigating",
        updatedAt: now,
        message: "All configured Stellar RPC providers are currently unhealthy.",
      });
    }

    // Liveness stays tied to the database alone: an RPC outage is reported in
    // the payload but must not make orchestrators pull the API out of rotation.
    const ok = database === "ok";
    return reply.code(ok ? 200 : 503).send({
      ok,
      updatedAt: now,
      checks: {
        api: "ok",
        database,
        rpc: {
          status: rpcStatus,
          providers,
        },
        sms: {
          status: smsStatus,
        },
        events: eventsStatus,
      },
      incidents,
    });
  });

  app.get("/version", async (_req, reply) => reply.send(getBuildInfo()));
  // Public impact statistics (issue #577), recomputed at most once a day
  // (src/stats.ts). Method: docs/impact-stats.md.
  const impactStats = createStatsCache(options.statsLoader ?? loadImpactStats);
  app.get("/stats", async (_req, reply) => {
    const stats = await impactStats();
    return reply.header("cache-control", "public, max-age=3600").send(stats);
  });

  app.post<{
    Body: { draftId?: string; buyerAddress?: string; phoneNumber?: string; ttlMs?: number };
  }>("/invites", async (req, reply) => {
    const { draftId, buyerAddress, phoneNumber, ttlMs } = req.body ?? {};
    if (!draftId || !buyerAddress) {
      return reply.code(400).send({ error: "draftId and buyerAddress are required" });
    }
    const result = await inviteStore.createInvite({ draftId, buyerAddress, phoneNumber, ttlMs });
    return reply.code(201).send(result);
  });

  app.get<{ Params: { token: string } }>("/invites/:token", async (req, reply) => {
    try {
      const invite = inviteStore.getInvite(req.params.token);
      // Never echo the invitee's phone number back to whoever holds the link.
      return reply.send({
        token: invite.token,
        draftId: invite.draftId,
        buyerAddress: invite.buyerAddress,
        expiresAt: invite.expiresAt,
      });
    } catch (err) {
      if (err instanceof InviteError) {
        const code = err.code === "NOT_FOUND" ? 404 : 410;
        return reply.code(code).send({ error: err.message, code: err.code });
      }
      throw err;
    }
  });

  app.post<{ Params: { token: string }; Body: { cooperativeAddress?: string } }>(
    "/invites/:token/accept",
    async (req, reply) => {
      const cooperativeAddress = req.body?.cooperativeAddress;
      if (!cooperativeAddress) {
        return reply.code(400).send({ error: "cooperativeAddress is required" });
      }
      try {
        const result = inviteStore.acceptInvite(req.params.token, cooperativeAddress);
        return reply.send(result);
      } catch (err) {
        if (err instanceof InviteError) {
          const code = err.code === "NOT_FOUND" ? 404 : 410;
          return reply.code(code).send({ error: err.message, code: err.code });
        }
        throw err;
      }
    },
  );


  const LEGACY_UNVERSIONED_PREFIXES = [
    "/commitments",
    "/transactions",
    "/allocation-members",
    "/kyb",
    "/parties",
    "/auth",
    "/member-auth",
    "/suppliers",
    "/lots",
    "/vouchers",
    "/metrics",
  ];
  const API_SUNSET_DATE = "Wed, 30 Sep 2027 23:59:59 GMT";

  app.addHook("onRequest", async (req, reply) => {
    const rawUrl = req.url;
    const pathOnly = rawUrl.split("?")[0] ?? rawUrl;
    if (
      !pathOnly.startsWith("/v1/") &&
      pathOnly !== "/v1" &&
      LEGACY_UNVERSIONED_PREFIXES.some((p) => pathOnly === p || pathOnly.startsWith(`${p}/`))
    ) {
      const target = `/v1${rawUrl}`;
      reply
        .header("Deprecation", "true")
        .header("Sunset", API_SUNSET_DATE)
        .header("Link", `<${target}>; rel="successor-version"`)
        .redirect(target, 308);
      return reply;
    }
  });

  app.register(
    async (app) => {
  registerFeatureFlagRoutes(app, postgresFeatureFlagStore);
  app.post<{
    Params: { contractId: string; tranche: string };
    Body: { voucherBps: number; categorySplits: unknown[] };
  }>("/commitments/:contractId/voucher-election/:tranche", async (req) => {
    requireValidContractId(req.params.contractId);
    const tranche = Number(req.params.tranche);
    if (tranche !== 1 && tranche !== 2) throw new BadRequestError("tranche must be 1 or 2");
    if (!Number.isInteger(req.body.voucherBps) || req.body.voucherBps < 0 || req.body.voucherBps > 10000) {
      throw new BadRequestError("voucherBps must be an integer from 0 to 10000");
    }
    if (!Array.isArray(req.body.categorySplits)) throw new BadRequestError("categorySplits must be an array");
    const categories = new Set<string>();
    const categoryTotal = req.body.categorySplits.reduce<number>((sum, item) => {
      if (!item || typeof item !== "object") throw new BadRequestError("invalid category split");
      const category = (item as { category?: unknown }).category;
      if (typeof category !== "string" || !category.trim()) throw new BadRequestError("category split category is required");
      if (categories.has(category.trim())) throw new BadRequestError("category splits must use distinct categories");
      categories.add(category.trim());
      const bps = (item as { bps?: unknown }).bps;
      if (!Number.isInteger(bps) || (bps as number) < 0) throw new BadRequestError("category split bps must be non-negative");
      return sum + (bps as number);
    }, 0);
    if (categoryTotal !== 10000) throw new BadRequestError("category split totals must equal 10000 bps");
    return upsertElection(req.params.contractId, tranche, req.body.voucherBps, req.body.categorySplits);
  });

  app.get<{ Params: { contractId: string; tranche: string } }>(
    "/commitments/:contractId/voucher-election/:tranche",
    async (req) => {
      requireValidContractId(req.params.contractId);
      const tranche = Number(req.params.tranche);
      if (tranche !== 1 && tranche !== 2) throw new BadRequestError("tranche must be 1 or 2");
      return { election: await getElection(req.params.contractId, tranche) };
    },
  );

  app.post<{ Params: { contractId: string; tranche: string }; Body: { allocations: { memberHash?: string; value: string; category: string }[]; releasedAmount: string; expiresAt: string } }>(
    "/commitments/:contractId/voucher-batches/:tranche/issue",
    async (req) => {
      requireValidContractId(req.params.contractId);
      const tranche = Number(req.params.tranche);
      if (tranche !== 1 && tranche !== 2) throw new BadRequestError("tranche must be 1 or 2");
      if (!Array.isArray(req.body.allocations) || typeof req.body.releasedAmount !== "string") {
        throw new BadRequestError("allocations and releasedAmount are required");
      }
      let releasedAmount: bigint;
      try { releasedAmount = BigInt(req.body.releasedAmount); } catch { throw new BadRequestError("releasedAmount must be an integer"); }
      if (releasedAmount <= 0n) throw new BadRequestError("releasedAmount must be positive");
      const expiresAt = Date.parse(req.body.expiresAt);
      if (!Number.isFinite(expiresAt)) throw new BadRequestError("expiresAt must be a valid ISO timestamp");
      try {
        return await issueVouchers({
          contractId: req.params.contractId,
          tranche,
          releasedAmount: releasedAmount.toString(),
          allocations: req.body.allocations,
          expiresAt: new Date(expiresAt).toISOString(),
        });
      } catch (err) {
        if (err instanceof Error && /locked|exceeds/.test(err.message)) throw new BadRequestError(err.message);
        throw err;
      }
    },
  );

  app.post<{ Body: { name: string; category: string; payoutAddress?: string } }>(
    "/suppliers",
    async (req) => {
      if (typeof req.body.name !== "string" || !req.body.name.trim()) throw new BadRequestError("name is required");
      if (typeof req.body.category !== "string" || !req.body.category.trim()) throw new BadRequestError("category is required");
      if (req.body.payoutAddress) requireValidPublicKey(req.body.payoutAddress, "payoutAddress");
      return createSupplier(req.body.name.trim(), req.body.category.trim(), req.body.payoutAddress);
    },
  );

  app.post<{ Params: { supplierId: string }; Body: { code: string; goodsDescription: string; deviceId?: string } }>(
    "/suppliers/:supplierId/redemptions",
    async (req, reply) => {
      requireValidUuid(req.params.supplierId, "supplierId");
      if (typeof req.body.code !== "string" || !req.body.code.trim()) throw new BadRequestError("code is required");
      if (typeof req.body.goodsDescription !== "string" || !req.body.goodsDescription.trim()) throw new BadRequestError("goodsDescription is required");
      const result = await redeemVoucher({
        code: req.body.code,
        supplierId: req.params.supplierId,
        goodsDescription: req.body.goodsDescription.trim(),
        deviceId: req.body.deviceId,
      });
      if (result.conflict) {
        return reply.code(409).send({
          statusCode: 409,
          error: "Conflict",
          message: result.reason ?? "voucher has already been redeemed, is expired, or is unknown",
        });
      }
      return result.redemption;
    },
  );

  app.get<{ Params: { supplierId: string } }>(
    "/suppliers/:supplierId/redemptions",
    async (req) => {
      requireValidUuid(req.params.supplierId, "supplierId");
      return listSupplierRedemptions(req.params.supplierId);
    },
  );

  app.post<{
    Params: { supplierId: string };
    Body: { redemptionIds: string[]; sourcePublicKey: string };
  }>("/suppliers/:supplierId/payments/build", async (req) => {
    requireValidUuid(req.params.supplierId, "supplierId");
    requireValidPublicKey(req.body.sourcePublicKey, "sourcePublicKey");
    if (!Array.isArray(req.body.redemptionIds) || req.body.redemptionIds.length === 0) {
      throw new BadRequestError("redemptionIds must be a non-empty array");
    }
    for (const id of req.body.redemptionIds) requireValidUuid(id, "redemptionId");
    const { rows: suppliers } = await pool.query<{ payout_address: string | null }>(
      "SELECT payout_address FROM voucher_suppliers WHERE id = $1",
      [req.params.supplierId],
    );
    if (!suppliers[0]?.payout_address) throw new BadRequestError("supplier has no payout address");
    requireValidPublicKey(suppliers[0].payout_address, "payoutAddress");
    const payment = await createSupplierPayment(req.params.supplierId, req.body.redemptionIds);
    const amountUnits = BigInt(payment.amount);
    const whole = amountUnits / 10_000_000n;
    const fraction = amountUnits % 10_000_000n;
    const amount = fraction === 0n
      ? whole.toString()
      : `${whole}.${fraction.toString().padStart(7, "0").replace(/0+$/, "")}`;
    const xdr = await buildPaymentTransaction({
      sourcePublicKey: req.body.sourcePublicKey,
      destinationPublicKey: suppliers[0].payout_address,
      amount,
    });
    return { paymentId: payment.id, amount: payment.amount, xdr };
  });

  // Deploys a fresh, uninitialized contract instance (deployer-paid — no
  // party auth required for a bare deploy). The caller still has to drive
  // /tx/initialize + /transactions/submit to actually bring it to life.
  //
  // Audited for the #201 bad-input sweep: this route carries no
  // caller-supplied values at all — no params, no body fields (the
  // deployer key and WASM hash come from deployment env, see
  // stellar/deploy.ts) — so there is no malformed value for it to accept
  // or 500 on beyond what Fastify itself rejects (malformed/unsupported
  // JSON bodies get the body parser's own 400/415 before this handler
  // runs). Its remaining failure modes are an operator misconfiguration
  // (ConfigurationError, deliberately a 500) and the network itself.
  // Per-route limit, far below the global one: every call spends real XLM
  // from the deployer, which also pays for every read simulation.
  registerSponsor(app);
  registerPayoutRoutes(app);
  registerReceivablesRoutes(app, kyb);
  registerSdpWebhookRoutes(app);
  registerSmsWebhookRoutes(app);
  registerUssdRoutes(app);
  const deployRateLimit = {
    max: Number(process.env.DEPLOY_RATE_LIMIT_MAX ?? 5),
    timeWindow: Number(process.env.DEPLOY_RATE_LIMIT_WINDOW_MS ?? 10 * 60_000),
  };
  app.post("/commitments/deploy", { config: { rateLimit: deployRateLimit } }, async (req, reply) => {
    await assertDeployerBalance(req.log);
    const contractId = await deployContractInstance();
    return reply.code(201).send({ contractId });
  });

  app.post<{ Params: { contractId: string }; Body: InitializeBody }>(
    "/commitments/:contractId/tx/initialize",
    async (req, reply) => {
      const { contractId } = req.params;
      requireValidContractId(contractId);
      const b = req.body;

      requireValidPublicKey(b.buyer, "buyer");
      if (typeof b.cooperative !== "string" || !StrKey.isValidContract(b.cooperative)) requireValidPublicKey(b.cooperative, "cooperative");
      requireValidPublicKey(b.warehouseOperator, "warehouseOperator");
      requireValidContractId(b.token);
      // The transaction source account the unsigned XDR is built against
      // — same always-validate rule as every address above.
      requireValidPublicKey(b.sourcePublicKey, "sourcePublicKey");
      await requireNotBarred(b.buyer, "buyer");
      await requireNotBarred(b.cooperative, "cooperative");
      // PRD §4.5: buyers are anchor-KYB'd before they can lock money in.
      // A no-op unless KYB_ENFORCEMENT=enforce (see src/kyb.ts).
      await requireKybVerified(kyb, b.buyer, "buyer");

      // Audited for the #201 bad-input sweep. Every conversion below used
      // to trust its input type and let the failure happen inside
      // BigInt()/nativeToScVal(): a missing or non-numeric totalAmount,
      // a non-numeric/NaN window value (NaN passes both range
      // comparisons, then BigInt("abc") throws), a negative or
      // non-integer advance bps, an oversized contractedQuantity, or an
      // i128/u32 overflow all came back as opaque 500s. Each field now
      // parses and range-checks its value up front, so every one of those
      // is the caller's clear 400, never a 500.
      let totalAmount: bigint;
      if (typeof b.totalAmount !== "string" && typeof b.totalAmount !== "number") {
        throw new BadRequestError(`totalAmount must be an integer, got ${b.totalAmount}`);
      }
      try {
        totalAmount = BigInt(b.totalAmount);
      } catch {
        throw new BadRequestError(`totalAmount must be an integer, got ${b.totalAmount}`);
      }
      if (totalAmount <= 0n) {
        throw new BadRequestError(`totalAmount must be positive, got ${b.totalAmount}`);
      }
      if (totalAmount > I128_MAX) {
        throw new BadRequestError(`totalAmount is out of range for a 128-bit integer, got ${b.totalAmount}`);
      }

      for (const [field, value] of [
        ["advance1Bps", b.advance1Bps],
        ["advance2Bps", b.advance2Bps],
      ] as const) {
        if (!Number.isInteger(value) || value < 0 || value > 10_000) {
          throw new BadRequestError(`${field} must be an integer between 0 and 10000, got ${value}`);
        }
      }

      const claimWindowSecs = Number(b.claimWindowSecs);
      if (!Number.isInteger(claimWindowSecs) || claimWindowSecs < MIN_CLAIM_WINDOW_SECS || claimWindowSecs > MAX_CLAIM_WINDOW_SECS) {
        throw new BadRequestError(`claimWindowSecs must be between ${MIN_CLAIM_WINDOW_SECS} and ${MAX_CLAIM_WINDOW_SECS} seconds, got ${b.claimWindowSecs}`);
      }
      const remainderWindowSecs = Number(b.remainderWindowSecs);
      if (
        !Number.isInteger(remainderWindowSecs) ||
        remainderWindowSecs < MIN_REMAINDER_WINDOW_SECS ||
        remainderWindowSecs > MAX_REMAINDER_WINDOW_SECS
      ) {
        throw new BadRequestError(`remainderWindowSecs must be between ${MIN_REMAINDER_WINDOW_SECS} and ${MAX_REMAINDER_WINDOW_SECS} seconds, got ${b.remainderWindowSecs}`);
      }
      const deliveryWindowSecs = Number(b.deliveryWindowSecs);
      if (
        !Number.isInteger(deliveryWindowSecs) ||
        deliveryWindowSecs < MIN_DELIVERY_WINDOW_SECS ||
        deliveryWindowSecs > MAX_DELIVERY_WINDOW_SECS
      ) {
        throw new BadRequestError(`deliveryWindowSecs must be between ${MIN_DELIVERY_WINDOW_SECS} and ${MAX_DELIVERY_WINDOW_SECS} seconds, got ${b.deliveryWindowSecs}`);
      }
      // Mirrors lib.rs's initialize() guards exactly -- no API-specific
      // narrowing here the way the three windows above have, since there's
      // no business judgment call to make on top of the contract's own
      // validation (unlike the windows, which are genuinely a product
      // decision, not just mirroring). The 2^32-1 ceiling isn't a
      // product rule either, it's the u32 the contract (and
      // nativeToScVal's encoding) can actually represent -- an oversized
      // integer used to throw out of the encoder as a 500.
      if (!Number.isInteger(b.contractedQuantity) || b.contractedQuantity <= 0 || b.contractedQuantity > 0xffff_ffff) {
        throw new BadRequestError(`contractedQuantity must be a positive integer (max 4294967295), got ${b.contractedQuantity}`);
      }
      // #537: off-chain double-pledging guard. No declared capacity means no cap.
      await assertWithinCooperativeCapacity(b.cooperative, b.contractedQuantity, contractId);
      if (
        !Array.isArray(b.gradePriceBps) ||
        b.gradePriceBps.length === 0 ||
        b.gradePriceBps.some((bps) => !Number.isInteger(bps) || bps < 0 || bps > 10_000)
      ) {
        throw new BadRequestError(`gradePriceBps must be a non-empty array of integers between 0 and 10000, got ${JSON.stringify(b.gradePriceBps)}`);
      }
      let parsedOracleConfig: {
        oracleContract: string;
        priceAsset: string;
        maxAgeSecs: bigint;
        denominatedAmount: bigint;
      } | null = null;
      if (b.oracleConfig != null) {
        requireValidContractId(b.oracleConfig.oracleContract);
        if (typeof b.oracleConfig.priceAsset !== "string" || b.oracleConfig.priceAsset.trim().length === 0) {
          throw new BadRequestError("oracleConfig.priceAsset must be a non-empty string");
        }
        const maxAgeSecs = Number(b.oracleConfig.maxAgeSecs);
        // Safe-integer, not just integer: Number.isInteger("1e21" via
        // Number(...)) is true, but the raw string would still make
        // BigInt()/the u64 encoder throw later -- parse once here and
        // pass the parsed value down, so validation and use can't drift.
        // The typeof guard is because Number(true) is 1: without it a
        // boolean would pass as a one-second window.
        if (
          (typeof b.oracleConfig.maxAgeSecs !== "string" && typeof b.oracleConfig.maxAgeSecs !== "number") ||
          !Number.isSafeInteger(maxAgeSecs) ||
          maxAgeSecs <= 0
        ) {
          throw new BadRequestError(`oracleConfig.maxAgeSecs must be a positive integer, got ${b.oracleConfig.maxAgeSecs}`);
        }
        let denominatedAmount: bigint;
        if (typeof b.oracleConfig.denominatedAmount !== "string" && typeof b.oracleConfig.denominatedAmount !== "number") {
          throw new BadRequestError(`oracleConfig.denominatedAmount must be an integer, got ${b.oracleConfig.denominatedAmount}`);
        }
        try {
          denominatedAmount = BigInt(b.oracleConfig.denominatedAmount);
        } catch {
          throw new BadRequestError(`oracleConfig.denominatedAmount must be an integer, got ${b.oracleConfig.denominatedAmount}`);
        }
        if (denominatedAmount <= 0n) {
          throw new BadRequestError(`oracleConfig.denominatedAmount must be positive, got ${b.oracleConfig.denominatedAmount}`);
        }
        if (denominatedAmount > I128_MAX) {
          throw new BadRequestError(`oracleConfig.denominatedAmount is out of range for a 128-bit integer, got ${b.oracleConfig.denominatedAmount}`);
        }
        parsedOracleConfig = {
          oracleContract: b.oracleConfig.oracleContract,
          priceAsset: b.oracleConfig.priceAsset,
          maxAgeSecs: BigInt(maxAgeSecs),
          denominatedAmount,
        };
      }

      const xdr = await buildInvokeTransaction({
        contractId,
        method: "initialize",
        sourcePublicKey: b.sourcePublicKey,
        args: initializeArgs({
          buyer: b.buyer,
          cooperative: b.cooperative,
          warehouseOperator: b.warehouseOperator,
          token: b.token,
          totalAmount,
          advance1Bps: b.advance1Bps,
          advance2Bps: b.advance2Bps,
          // The parsed numbers, not the raw body values: Number("3.6e3")
          // is a perfectly valid 3600-second window, but BigInt("3.6e3")
          // throws -- validation and encoding must agree on the value.
          claimWindowSecs: BigInt(claimWindowSecs),
          remainderWindowSecs: BigInt(remainderWindowSecs),
          deliveryWindowSecs: BigInt(deliveryWindowSecs),
          contractedQuantity: b.contractedQuantity,
          gradePriceBps: b.gradePriceBps,
          oracleConfig: parsedOracleConfig,
        }),
      });
      // #540: record the immutable terms as the genesis event for the
      // event-sourced commitments projection. The on-chain commitment_created
      // event only includes metadata, so without this replay cannot rebuild
      // the full row.
      await recordInitializeEvent(contractId, {
        buyer: b.buyer,
        cooperative: b.cooperative,
        warehouseOperator: b.warehouseOperator,
        token: b.token,
        totalAmount: totalAmount.toString(),
        advance1Bps: b.advance1Bps,
        advance2Bps: b.advance2Bps,
        claimWindowSecs: String(claimWindowSecs),
        remainderWindowSecs: String(remainderWindowSecs),
        deliveryWindowSecs: String(deliveryWindowSecs),
        contractedQuantity: b.contractedQuantity,
        gradePriceBps: b.gradePriceBps,
      });
      return { xdr };
    },
  );

  app.post<{ Params: { contractId: string; method: string }; Body: { sourcePublicKey: string } }>(
    "/commitments/:contractId/tx/:method",
    async (req, reply) => {
      const { contractId, method } = req.params;
      requireValidContractId(contractId);
      if (!NO_ARG_METHODS.has(method)) {
        throw new BadRequestError(`unknown or unsupported method: ${method}`);
      }
      // The generic no-arg route is what resolve_dispute and
      // expire_dispute_window go through (along with every other no-arg
      // lifecycle transition). A malformed sourcePublicKey used to reach
      // server.getAccount() in the SDK and come back an opaque 500 --
      // same bug class as the contract ID above (issue #205).
      requireValidPublicKey(req.body.sourcePublicKey, "sourcePublicKey");
      const xdr = await buildInvokeTransaction({
        contractId,
        method,
        sourcePublicKey: req.body.sourcePublicKey,
      });
      return { xdr };
    },
  );

  // reassign_buyer takes an argument (the new buyer), so it can't go
  // through the generic no-arg /tx/:method route above — same reason
  // initialize gets its own route. Needs THREE signatures on the
  // submitted envelope (outgoing buyer, cooperative, incoming buyer —
  // see lib.rs's reassign_buyer doc comment for why all three, not the
  // two the PRD line alone would suggest); the generic build/submit flow
  // handles that the same way it handles cancel's two, nothing extra
  // needed here.
  app.post<{ Params: { contractId: string }; Body: { newBuyer: string; sourcePublicKey: string } }>(
    "/commitments/:contractId/tx/reassign-buyer",
    async (req) => {
      const { contractId } = req.params;
      requireValidContractId(contractId);
      requireValidPublicKey(req.body.newBuyer, "newBuyer");
      requireValidPublicKey(req.body.sourcePublicKey, "sourcePublicKey");
      // PRD §4.8: the position is transferable "to another KYB-verified buyer".
      await requireKybVerified(kyb, req.body.newBuyer, "newBuyer");

      const xdr = await buildInvokeTransaction({
        contractId,
        method: "reassign_buyer",
        sourcePublicKey: req.body.sourcePublicKey,
        args: [new Address(req.body.newBuyer).toScVal()],
      });
      return { xdr };
    },
  );

  // confirm_delivery now takes delivered_quantity/grade_index (PRD §7
  // shortfall/grade adjustment — lib.rs's settle() pays out against the
  // settlement_bps this computes), so like initialize/reassign_buyer it
  // needs its own route instead of the generic no-arg one. Single-signer
  // (warehouse_operator only, per lib.rs's require_auth) — no multi-party
  // staging needed, unlike cancel/reassign_buyer.
  app.post<{
    Params: { contractId: string };
    Body: {
      deliveredQuantity?: number;
      gradeIndex?: number;
      lotId?: string;
      crop?: string;
      sourcePublicKey: string;
    };
  }>("/commitments/:contractId/tx/confirm-delivery", async (req, reply) => {
    const { contractId } = req.params;
    requireValidContractId(contractId);
    const body = req.body ?? ({} as typeof req.body);
    let deliveredQuantity = body.deliveredQuantity;
    let gradeIndex = body.gradeIndex;

    if (body.lotId !== undefined && body.lotId !== null) {
      if (typeof body.lotId !== "string" || body.lotId.trim() === "") {
        throw new BadRequestError("lotId must be a non-empty string");
      }
      const lot = await getLot(body.lotId.trim());
      if (!lot) throw new NotFoundError(`lot ${body.lotId} was not found`);
      if (lot.boundContractId && lot.boundContractId !== contractId) {
        throw new HttpError(
          409,
          `lot ${lot.id} is already bound to commitment ${lot.boundContractId}; one lot cannot be pledged twice`,
        );
      }
      if (lot.contractId && lot.contractId !== contractId) {
        throw new HttpError(409, `lot ${lot.id} belongs to commitment ${lot.contractId}, not ${contractId}`);
      }
      if (deliveredQuantity === undefined) deliveredQuantity = lot.weightKg;
      if (gradeIndex === undefined) gradeIndex = lot.gradeIndex;
      if (typeof deliveredQuantity !== "number" || !Number.isInteger(deliveredQuantity) || deliveredQuantity < 0) {
        throw new BadRequestError(`deliveredQuantity must be a non-negative integer, got ${deliveredQuantity}`);
      }
      if (typeof gradeIndex !== "number" || !Number.isInteger(gradeIndex) || gradeIndex < 0) {
        throw new BadRequestError(`gradeIndex must be a non-negative integer, got ${gradeIndex}`);
      }
      if (Math.abs(lot.weightKg - deliveredQuantity) > 0.001) {
        throw new HttpError(
          409,
          `deliveredQuantity ${deliveredQuantity} does not match lot ${lot.id} weight ${lot.weightKg} kg`,
        );
      }
      if (lot.gradeIndex !== gradeIndex) {
        throw new HttpError(409, `gradeIndex ${gradeIndex} does not match lot ${lot.id} grade ${lot.gradeIndex}`);
      }
    } else {
      if (typeof deliveredQuantity !== "number" || !Number.isInteger(deliveredQuantity) || deliveredQuantity < 0) {
        throw new BadRequestError(`deliveredQuantity must be a non-negative integer, got ${deliveredQuantity}`);
      }
      if (typeof gradeIndex !== "number" || !Number.isInteger(gradeIndex) || gradeIndex < 0) {
        throw new BadRequestError(`gradeIndex must be a non-negative integer, got ${gradeIndex}`);
      }
    }
    requireValidPublicKey(body.sourcePublicKey, "sourcePublicKey");

    const unsignedXdr = await buildInvokeTransaction({
      contractId,
      method: "confirm_delivery",
      sourcePublicKey: body.sourcePublicKey,
      args: [
        nativeToScVal(deliveredQuantity, { type: "u32" }),
        nativeToScVal(gradeIndex, { type: "u32" }),
      ],
    });
    if (body.lotId !== undefined && body.lotId !== null) {
      await bindLotForDelivery(String(body.lotId).trim(), contractId, {
        crop: body.crop,
        gradeIndex,
        weightKg: deliveredQuantity,
      });
    }
    return { xdr: unsignedXdr };
  });

  // flag_dispute takes an argument (which of the three named parties is
  // flagging), so — same reasoning as confirm_delivery/reassign_buyer —
  // it can't go through the generic no-arg route. Single-signer: lib.rs
  // only requires `flagger`'s own auth, not every party's, so unlike
  // resolve_dispute this needs no multi-party staging. The API doesn't
  // check `flagger` against the commitment's buyer/cooperative/warehouse
  // fields itself (same minimal-validation convention as confirm_delivery
  // not checking sourcePublicKey against warehouse_operator) — lib.rs's
  // own `NotAParty` check is the actual enforcement, this route just
  // validates the address is well-formed before ever touching the network.
  app.post<{ Params: { contractId: string }; Body: { flagger: string; sourcePublicKey: string } }>(
    "/commitments/:contractId/tx/flag-dispute",
    async (req) => {
      const { contractId } = req.params;
      requireValidContractId(contractId);
      requireValidPublicKey(req.body.flagger, "flagger");
      requireValidPublicKey(req.body.sourcePublicKey, "sourcePublicKey");

      const xdr = await buildInvokeTransaction({
        contractId,
        method: "flag_dispute",
        sourcePublicKey: req.body.sourcePublicKey,
        args: [new Address(req.body.flagger).toScVal()],
      });
      return { xdr };
    },
  );

  // set_allocation takes a Vec<AllocationMember> struct arg -- Soroban
  // structs serialize as an ScMap keyed by field name (Symbol), sorted;
  // nativeToScVal's automatic object->map inference gets the numeric
  // type wrong (defaults share_bps to u64, the contract wants u32), so
  // this builds each entry's map explicitly instead of trusting
  // inference. Verified against a real deployed contract via
  // simulateTransaction before ever wiring this into the route --
  // wrong field order or types here would fail on-chain, not visibly.
  function allocationMemberToScVal(memberHash: Buffer, shareBps: number): xdr.ScVal {
    return xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("member_hash"),
        val: nativeToScVal(memberHash, { type: "bytes" }),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("share_bps"),
        val: nativeToScVal(shareBps, { type: "u32" }),
      }),
    ]);
  }

  // Builds the unsigned set_allocation XDR and stages (but does not yet
  // persist) the phone-number mapping -- see
  // db/allocationMembers.ts's stageAllocationMembers doc comment for why
  // persisting waits until /transactions/submit confirms the tx actually
  // landed. Cooperative-gated on-chain (lib.rs's require_auth); this
  // route itself doesn't check who's calling, same as every other
  // single-signer tx-builder route -- the contract is what actually
  // enforces it.
  app.post<{
    Params: { contractId: string };
    Body: { members: { phoneNumber: string; shareBps: number; payoutAddress?: string | null }[]; sourcePublicKey: string };
  }>("/commitments/:contractId/tx/set-allocation", async (req, reply) => {
    const { contractId } = req.params;
    requireValidContractId(contractId);
    const { members } = req.body;
    if (!Array.isArray(members) || members.length === 0) {
      throw new BadRequestError("members must be a non-empty array");
    }
    let totalBps = 0;
    for (const m of members) {
      // `m?.` not `m.`: a JSON array can hold null/numbers/strings, and a
      // null element used to crash on `.phoneNumber` (TypeError → 500)
      // before this check ever ran (issue #203). Optional chaining makes
      // every non-object element fail the same clear 400 instead.
      if (typeof m?.phoneNumber !== "string" || m.phoneNumber.trim().length === 0) {
        throw new BadRequestError("every member needs a non-empty phoneNumber");
      }
      if (!Number.isInteger(m.shareBps) || m.shareBps < 0 || m.shareBps > 10_000) {
        throw new BadRequestError(`shareBps must be an integer between 0 and 10000, got ${m.shareBps}`);
      }
      if (typeof m.payoutAddress === "string" && m.payoutAddress.trim().length > 0) {
        requireValidPublicKey(m.payoutAddress.trim(), "payoutAddress");
      }
      totalBps += m.shareBps;
    }
    if (totalBps > 10_000) {
      throw new BadRequestError(`members' shareBps sum to ${totalBps}, over the 10000 bps ceiling`);
    }
    requireValidPublicKey(req.body.sourcePublicKey, "sourcePublicKey");

    const staged = stageAllocationMembers(members);
    const unsignedXdr = await buildInvokeTransaction({
      contractId,
      method: "set_allocation",
      sourcePublicKey: req.body.sourcePublicKey,
      args: [
        xdr.ScVal.scvVec(staged.map((m) => allocationMemberToScVal(Buffer.from(m.memberHash, "hex"), m.shareBps))),
      ],
    });
    return { xdr: unsignedXdr, members: staged };
  });

  // Live on-chain read -- source of truth, same convention as GET
  // /commitments/:contractId. Never includes a phone number (this
  // contract never stores one) -- pair with the off-chain identity map
  // (db/allocationMembers.ts) only where that's actually needed, which
  // this API doesn't expose over a read endpoint at all (see
  // allocationMembers.ts's getAllocationMembers doc comment).
  app.get<{ Params: { contractId: string } }>("/commitments/:contractId/allocation", async (req) => {
    requireValidContractId(req.params.contractId);
    const members = await getAllocation(req.params.contractId);
    let offChainByHash = new Map<string, string | null>();
    try {
      const rows = await getAllocationMembers(req.params.contractId);
      offChainByHash = new Map(rows.map((r) => [r.member_hash, r.payout_address ?? null]));
    } catch {
      // Keep read resilient when off-chain table hasn't been populated in unit tests.
    }
    return {
      // scValToNative decodes BytesN as a Uint8Array, not a Buffer --
      // Uint8Array.toString("hex") silently ignores the argument and
      // produces a comma-joined decimal list instead of a hex string,
      // which is exactly wrong and doesn't throw. Buffer.from(...) first
      // guarantees the real hex encoding regardless of which one it is.
      members: members.map((m) => {
        const memberHash = Buffer.from(m.member_hash).toString("hex");
        const payoutAddress = offChainByHash.get(memberHash) ?? null;
        return {
          memberHash,
          shareBps: m.share_bps,
          payoutAddress,
          hasPayoutRoute: payoutAddress !== null && payoutAddress.length > 0,
        };
      }),
    };
  });

  app.get<{ Params: { contractId: string } }>("/commitments/:contractId/rung-settings", async (req) => {
    const { contractId } = req.params;
    requireValidContractId(contractId);
    const settings = await getRungSettings(contractId);
    const offChain = await getAllocationMembers(contractId).catch(() => []);
    const totalMembers = offChain.length;
    const membersWithRoutes = offChain.filter((m) => Boolean(m.payout_address)).length;
    const membersMissingRoutes = totalMembers - membersWithRoutes;
    return {
      contractId,
      transparencyRung: settings.transparency_rung,
      coopMarginBps: settings.coop_margin_bps,
      rung2CoopConsented: settings.rung2_coop_consented,
      rung2BuyerConsented: settings.rung2_buyer_consented,
      rung2CoopSignedAt: settings.rung2_coop_signed_at,
      rung2BuyerSignedAt: settings.rung2_buyer_signed_at,
      rung2Active: settings.transparency_rung === 2 && settings.rung2_coop_consented && settings.rung2_buyer_consented,
      totalMembers,
      membersWithRoutes,
      membersMissingRoutes,
    };
  });

  app.post<{
    Params: { contractId: string };
    Body: { transparencyRung?: number; coopMarginBps?: number };
  }>("/commitments/:contractId/rung-settings", async (req) => {
    const { contractId } = req.params;
    requireValidContractId(contractId);
    const rung = req.body.transparencyRung;
    const marginBps = req.body.coopMarginBps ?? 0;
    if (rung !== 1 && rung !== 2 && rung !== 3) {
      throw new BadRequestError(`transparencyRung must be 1, 2, or 3, got ${rung}`);
    }
    if (!Number.isInteger(marginBps) || marginBps < 0 || marginBps > 10_000) {
      throw new BadRequestError(`coopMarginBps must be an integer between 0 and 10000, got ${marginBps}`);
    }
    const row = await upsertRungSettings({
      contractId,
      transparencyRung: rung as TransparencyRung,
      coopMarginBps: marginBps,
    });
    return {
      contractId,
      transparencyRung: row.transparency_rung,
      coopMarginBps: row.coop_margin_bps,
      rung2CoopConsented: row.rung2_coop_consented,
      rung2BuyerConsented: row.rung2_buyer_consented,
      rung2Active: row.transparency_rung === 2 && row.rung2_coop_consented && row.rung2_buyer_consented,
    };
  });

  app.post<{
    Params: { contractId: string };
    Body: { signerPublicKey?: string; role?: string };
  }>("/commitments/:contractId/rung2/consent", async (req) => {
    const { contractId } = req.params;
    requireValidContractId(contractId);
    requireValidPublicKey(req.body.signerPublicKey ?? "", "signerPublicKey");
    const role = req.body.role;
    if (role !== "cooperative" && role !== "buyer") {
      throw new BadRequestError(`role must be 'cooperative' or 'buyer', got ${role}`);
    }

    const commitment = await getCommitment(contractId);
    const expectedAddress = role === "cooperative" ? commitment.cooperative : commitment.buyer;
    if (req.body.signerPublicKey !== expectedAddress) {
      throw new ForbiddenError(`signerPublicKey must match the commitment's ${role} address`);
    }

    const offChain = await getAllocationMembers(contractId);
    if (offChain.length === 0) {
      throw new BadRequestError("Cannot enable Rung 2 direct payouts: no member allocation ledger is recorded yet.");
    }
    const missingCount = offChain.filter((m) => !m.payout_address).length;
    if (missingCount > 0) {
      throw new BadRequestError(
        `Cannot enable Rung 2 direct payouts: ${missingCount} member(s) lack a payout route.`,
      );
    }

    const row = await recordRung2Consent({ contractId, role });
    return {
      contractId,
      transparencyRung: row.transparency_rung,
      coopMarginBps: row.coop_margin_bps,
      rung2CoopConsented: row.rung2_coop_consented,
      rung2BuyerConsented: row.rung2_buyer_consented,
      rung2CoopSignedAt: row.rung2_coop_signed_at,
      rung2BuyerSignedAt: row.rung2_buyer_signed_at,
      rung2Active: row.transparency_rung === 2 && row.rung2_coop_consented && row.rung2_buyer_consented,
      totalMembers: offChain.length,
      membersWithRoutes: offChain.length,
      membersMissingRoutes: 0,
    };
  });

  // Live on-chain read. `null` if `initialize` never set an oracle_config
  // for this commitment -- a valid state, not an error (see
  // getOracleConfig's doc comment for why this differs from
  // /allocation's "let AllocationNotSet propagate" convention).
  //
  // Audited for the #204 bad-input sweep: contractId is the only
  // caller-supplied value this route (and /oracle-rate below) carries,
  // and requireValidContractId already answers a malformed one with a
  // clear 400 before anything touches the SDK or the chain -- consistent
  // with every other read route, no fix needed. A well-formed but
  // unknown/dead contract ID is a chain-read failure, not bad input, and
  // deliberately still propagates (same convention as getCommitment on
  // GET /commitments/:contractId). The tests for both routes in
  // test/server.test.ts lock the 400 behavior in.
  app.get<{ Params: { contractId: string } }>("/commitments/:contractId/oracle-config", async (req) => {
    requireValidContractId(req.params.contractId);
    const config = await getOracleConfig(req.params.contractId);
    if (!config) return { config: null };
    return {
      config: {
        oracleContract: config.oracle_contract,
        priceAsset: config.price_asset,
        maxAgeSecs: config.max_age_secs.toString(),
        denominatedAmount: config.denominated_amount.toString(),
      },
    };
  });

  // Live on-chain read, genuinely live every call -- this cross-calls the
  // configured Reflector oracle on every request, it isn't cached. Throws
  // (surfaces as a 500 with the contract's error message) if
  // oracle_config was never set, the oracle doesn't quote that asset, or
  // the quote is older than the configured bound -- see oracle_rate's own
  // doc comment in lib.rs for why a stale/missing rate is refused rather
  // than silently returned.
  app.get<{ Params: { contractId: string } }>("/commitments/:contractId/oracle-rate", async (req) => {
    requireValidContractId(req.params.contractId);
    const rate = await getOracleRate(req.params.contractId);
    return { price: rate.price.toString(), timestamp: rate.timestamp.toString() };
  });

  // NDPA s.34 erasure: nulls out the phone number behind a member_hash,
  // leaving the on-chain hash permanently unlinkable to a real person
  // (see allocationMembers.ts's eraseAllocationMember doc comment).
  // Idempotent -- erasing an already-erased hash still returns 200.
  app.delete<{ Params: { memberHash: string } }>("/allocation-members/:memberHash", async (req, reply) => {
    const { memberHash } = req.params;
    if (!/^[0-9a-f]{64}$/i.test(memberHash)) {
      throw new BadRequestError("memberHash must be a 64-character hex string (32 bytes)");
    }
    const found = await eraseAllocationMember(memberHash.toLowerCase());
    if (!found) {
      throw new NotFoundError(`no allocation member with hash ${memberHash}`);
    }
    return { erased: true };
  });

  // Staged multi-party signing -- see src/stellar/multiParty.ts and
  // db/pendingMultisigProposals.ts for the mechanism and schema. One
  // party proposes; the OTHER non-source parties each sign their own
  // auth entry via their own wallet (Freighter's signAuthEntry, not
  // signTransaction -- this is a single auth entry, not a whole tx) in a
  // separate request, at a separate time, from a separate device. Once
  // every entry is signed, the proposer signs the final XDR through the
  // *existing* sign -> /transactions/submit path below -- nothing new
  // needed there. `cancel` (two parties) and `reassign_buyer` (three)
  // both use this same mechanism; the sign step is fully method-agnostic
  // (a proposalId already uniquely identifies which method/table row is
  // involved), only propose/read need a route per method, since each
  // takes different arguments and has different "who's allowed to
  // propose" rules.
  app.post<{ Params: { contractId: string }; Body: { proposerPublicKey: string } }>(
    "/commitments/:contractId/tx/cancel/propose",
    async (req, reply) => {
      const { contractId } = req.params;
      requireValidContractId(contractId);
      requireValidPublicKey(req.body.proposerPublicKey, "proposerPublicKey");

      const existing = await findActiveProposal(contractId, "cancel");
      if (existing) {
        return reply.code(200).send(serializeProposal(existing));
      }

      const commitment = await getCommitment(contractId);
      if (req.body.proposerPublicKey !== commitment.buyer && req.body.proposerPublicKey !== commitment.cooperative) {
        throw new ForbiddenError(`proposerPublicKey must be the commitment's buyer or cooperative to propose a cancellation`);
      }

      const pieces = await buildMultiPartyProposal({
        contractId,
        method: "cancel",
        sourcePublicKey: req.body.proposerPublicKey,
      });
      const row = await createProposal({
        contractId,
        method: "cancel",
        proposerAddress: req.body.proposerPublicKey,
        funcXdr: pieces.funcXdr,
        sorobanDataXdr: pieces.sorobanDataXdr,
        entries: pieces.entries.map((e) => ({ address: e.address, entryXdr: e.entryXdr, signedEntryXdr: null })),
        expiresAt: new Date(Date.now() + MULTISIG_PROPOSAL_TTL_MS),
      });
      return reply.code(201).send(serializeProposal(row));
    },
  );

  // The active cancel proposal for a contract, if any -- what a viewer's
  // UI polls to show "X wants to cancel this commitment, approve?" or
  // "waiting on the other party" or "ready to finalize."
  app.get<{ Params: { contractId: string } }>("/commitments/:contractId/tx/cancel/propose", async (req) => {
    requireValidContractId(req.params.contractId);
    const proposal = await findActiveProposal(req.params.contractId, "cancel");
    return { proposal: proposal ? serializeProposal(proposal) : null };
  });

  // reassign_buyer's propose route: same shape as cancel's, but the
  // proposer must specifically be the CURRENT (outgoing) buyer -- unlike
  // cancel, which either party can initiate, reassignment is fundamentally
  // the outgoing buyer's own decision to give up the position (PRD §4.8:
  // "with cooperative consent," not "cooperative-initiated"). Takes
  // newBuyer since reassign_buyer, unlike cancel, needs an argument.
  app.post<{ Params: { contractId: string }; Body: { proposerPublicKey: string; newBuyer: string } }>(
    "/commitments/:contractId/tx/reassign-buyer/propose",
    async (req, reply) => {
      const { contractId } = req.params;
      requireValidContractId(contractId);
      requireValidPublicKey(req.body.proposerPublicKey, "proposerPublicKey");
      requireValidPublicKey(req.body.newBuyer, "newBuyer");
      await requireKybVerified(kyb, req.body.newBuyer, "newBuyer");

      const existing = await findActiveProposal(contractId, "reassign_buyer");
      if (existing) {
        return reply.code(200).send(serializeProposal(existing));
      }

      const commitment = await getCommitment(contractId);
      if (req.body.proposerPublicKey !== commitment.buyer) {
        throw new ForbiddenError(`proposerPublicKey must be the commitment's current buyer to propose reassigning it`);
      }

      const pieces = await buildMultiPartyProposal({
        contractId,
        method: "reassign_buyer",
        sourcePublicKey: req.body.proposerPublicKey,
        args: [new Address(req.body.newBuyer).toScVal()],
      });
      const row = await createProposal({
        contractId,
        method: "reassign_buyer",
        proposerAddress: req.body.proposerPublicKey,
        funcXdr: pieces.funcXdr,
        sorobanDataXdr: pieces.sorobanDataXdr,
        entries: pieces.entries.map((e) => ({ address: e.address, entryXdr: e.entryXdr, signedEntryXdr: null })),
        expiresAt: new Date(Date.now() + MULTISIG_PROPOSAL_TTL_MS),
      });
      return reply.code(201).send(serializeProposal(row));
    },
  );

  app.get<{ Params: { contractId: string } }>("/commitments/:contractId/tx/reassign-buyer/propose", async (req) => {
    requireValidContractId(req.params.contractId);
    const proposal = await findActiveProposal(req.params.contractId, "reassign_buyer");
    return { proposal: proposal ? serializeProposal(proposal) : null };
  });

  // resolve_dispute's propose route: same shape as cancel's (no extra
  // args, three-way symmetric eligibility -- unlike reassign_buyer's
  // "only the current buyer" rule) but any ONE of the three named
  // parties may propose, since lib.rs requires all three parties' auth
  // regardless of who initiates. buildMultiPartyProposal doesn't need to
  // know that in advance -- simulating resolve_dispute naturally produces
  // three non-source auth entries (buyer, cooperative, warehouse_operator
  // each call require_auth()), the same way reassign_buyer's simulation
  // already does for its own three.
  app.post<{ Params: { contractId: string }; Body: { proposerPublicKey: string } }>(
    "/commitments/:contractId/tx/resolve-dispute/propose",
    async (req, reply) => {
      const { contractId } = req.params;
      requireValidContractId(contractId);
      requireValidPublicKey(req.body.proposerPublicKey, "proposerPublicKey");

      const existing = await findActiveProposal(contractId, "resolve_dispute");
      if (existing) {
        return reply.code(200).send(serializeProposal(existing));
      }

      const commitment = await getCommitment(contractId);
      if (
        req.body.proposerPublicKey !== commitment.buyer &&
        req.body.proposerPublicKey !== commitment.cooperative &&
        req.body.proposerPublicKey !== commitment.warehouse_operator
      ) {
        throw new ForbiddenError(
          `proposerPublicKey must be the commitment's buyer, cooperative, or warehouse operator to propose resolving a dispute`,
        );
      }

      const pieces = await buildMultiPartyProposal({
        contractId,
        method: "resolve_dispute",
        sourcePublicKey: req.body.proposerPublicKey,
      });
      const row = await createProposal({
        contractId,
        method: "resolve_dispute",
        proposerAddress: req.body.proposerPublicKey,
        funcXdr: pieces.funcXdr,
        sorobanDataXdr: pieces.sorobanDataXdr,
        entries: pieces.entries.map((e) => ({ address: e.address, entryXdr: e.entryXdr, signedEntryXdr: null })),
        expiresAt: new Date(Date.now() + MULTISIG_PROPOSAL_TTL_MS),
      });
      return reply.code(201).send(serializeProposal(row));
    },
  );

  app.get<{ Params: { contractId: string } }>("/commitments/:contractId/tx/resolve-dispute/propose", async (req) => {
    requireValidContractId(req.params.contractId);
    // Also answers with a `resolve_dispute_split` proposal (staged by
    // accepting a split offer in mediation, issue #582), so each app's
    // existing dispute section can sign and finalize either kind; the
    // proposal's `method` says which it is.
    const proposal =
      (await findActiveProposal(req.params.contractId, "resolve_dispute")) ??
      (await findActiveProposal(req.params.contractId, "resolve_dispute_split"));
    return { proposal: proposal ? serializeProposal(proposal) : null };
  });

  app.post<{
    Params: { contractId: string; proposalId: string };
    Body: { signerPublicKey: string; signedEntryXdr: string };
  }>("/commitments/:contractId/tx/propose/:proposalId/sign", async (req) => {
    const { contractId, proposalId } = req.params;
    requireValidContractId(contractId);
    // Audited for the #202 bad-input sweep. Two values used to reach
    // infrastructure unfiltered: a non-UUID proposalId made Postgres
    // throw `invalid input syntax for type uuid` (500), and a
    // missing/non-string/malformed signedEntryXdr was persisted as-is,
    // only to explode later inside finalizeMultiPartyProposal's
    // fromXDR() when the last entry was signed (500 at a completely
    // different request, no less). Both are caller input and are now
    // checked here as clear 400s before the lookup or any write.
    requireValidUuid(proposalId, "proposalId");
    requireValidPublicKey(req.body.signerPublicKey, "signerPublicKey");
    if (typeof req.body.signedEntryXdr !== "string" || req.body.signedEntryXdr.trim().length === 0) {
      throw new BadRequestError("signedEntryXdr must be a non-empty string");
    }
    try {
      xdr.SorobanAuthorizationEntry.fromXDR(req.body.signedEntryXdr, "base64");
    } catch {
      throw new BadRequestError("signedEntryXdr is not a valid base64 Soroban authorization entry");
    }

    const proposal = await getProposalById(proposalId);
    if (!proposal || proposal.contract_id !== contractId) {
      throw new BadRequestError(`no pending proposal ${proposalId} for contract ${contractId}`);
    }
    if (new Date(proposal.expires_at).getTime() <= Date.now()) {
      throw new BadRequestError(`proposal ${proposalId} has expired -- propose a fresh one`);
    }
    if (proposal.status !== "pending") {
      throw new BadRequestError(`proposal ${proposalId} is already ${proposal.status}, not awaiting a signature`);
    }

    const result = await signProposalEntry(proposalId, req.body.signerPublicKey, req.body.signedEntryXdr);
    if (result.outcome === "not_found") {
      throw new BadRequestError(`no pending proposal ${proposalId}`);
    }
    if (result.outcome === "no_matching_pending_entry") {
      throw new BadRequestError(
        `${req.body.signerPublicKey} has no pending (unsigned) auth entry on proposal ${proposalId} -- wrong signer, or already signed`,
      );
    }

    if (result.allSigned) {
      const finalXdr = await finalizeMultiPartyProposal({
        sourcePublicKey: result.row.proposer_address,
        funcXdr: result.row.func_xdr,
        sorobanDataXdr: result.row.soroban_data_xdr,
        entries: result.row.auth_entries.map((e) => ({ address: e.address, entryXdr: e.entryXdr, signedEntryXdr: e.signedEntryXdr })),
      });
      await markReady(proposalId, finalXdr);
      return serializeProposal({ ...result.row, status: "ready", final_xdr: finalXdr });
    }
    return serializeProposal(result.row);
  });

  // A `ready` proposal's stored final XDR was built when the last signer
  // posted, not when the proposer gets around to finalizing. Its time bound
  // (300 s) and the proposer's sequence number can both be stale by then,
  // which turned "Finalize" into a button that failed for the remaining
  // proposal TTL while every signed entry was still valid. Rebuild from the
  // stored pieces here, at click time, with a fresh account + time bound;
  // the signed auth entries and simulation footprint are reused unchanged.
  // Only the proposer can sign the result, and the XDR was already public
  // via the GET proposal route, so this adds no new capability.
  app.post<{ Params: { contractId: string; proposalId: string } }>(
    "/commitments/:contractId/tx/propose/:proposalId/refresh-ready",
    async (req) => {
      const { contractId, proposalId } = req.params;
      requireValidContractId(contractId);
      requireValidUuid(proposalId, "proposalId");

      const proposal = await getProposalById(proposalId);
      if (!proposal || proposal.contract_id !== contractId) {
        throw new BadRequestError(`no proposal ${proposalId} for contract ${contractId}`);
      }
      if (new Date(proposal.expires_at).getTime() <= Date.now()) {
        throw new BadRequestError(`proposal ${proposalId} has expired -- propose a fresh one`);
      }
      if (proposal.status !== "ready") {
        throw new BadRequestError(`proposal ${proposalId} is ${proposal.status}, not ready to finalize`);
      }

      const xdr = await finalizeMultiPartyProposal({
        sourcePublicKey: proposal.proposer_address,
        funcXdr: proposal.func_xdr,
        sorobanDataXdr: proposal.soroban_data_xdr,
        entries: proposal.auth_entries.map((e) => ({
          address: e.address,
          entryXdr: e.entryXdr,
          signedEntryXdr: e.signedEntryXdr,
        })),
      });
      return { xdr };
    },
  );

  // Every write flows through here: the frontend builds via one of the
  // /tx routes above, has the right party's wallet sign, and submits the
  // signed envelope back to this single endpoint. On success, optionally
  // refreshes the Postgres cache from a live chain read — never trusts
  // the submitted tx's own claims about the resulting state.
  app.post<{
    Body: {
      xdr: string;
      refreshContractId?: string;
      completeProposalId?: string;
      allocationContractId?: string;
      allocationMembers?: StagedAllocationMember[];
      supplierPaymentId?: string;
      voucherRedemptionIds?: string[];
      lotId?: string;
      lotChainEventType?: LotChainEventType;
    };
  }>("/transactions/submit", async (req, reply) => {
    // Validated before submitting, not after: a bad refreshContractId
    // shouldn't leave the caller wondering whether their (real, funds-
    // moving) transaction went through or not because the response came
    // back an error either way.
    if (req.body.refreshContractId) {
      requireValidContractId(req.body.refreshContractId);
    }
    if (req.body.allocationContractId) {
      requireValidContractId(req.body.allocationContractId);
    }
    const result = await submitSignedTransaction(req.body.xdr);

    // The network accepted the transaction but confirmation outlived the
    // poll window. Persist the hash and every side-effect field so
    // GET /transactions/:hash can report the real outcome later and apply
    // them exactly once on the first SUCCESS. A persistence failure is
    // logged but still answered 202: the transaction is already on-chain,
    // so a 500 here would repeat the exact lie this change removes.
    if (result.status === "PENDING") {
      await createPendingSubmission({
        hash: result.hash,
        refreshContractId: req.body.refreshContractId,
        completeProposalId: req.body.completeProposalId,
        allocationContractId: req.body.allocationContractId,
        allocationMembers: req.body.allocationMembers,
        supplierPaymentId: req.body.supplierPaymentId,
        voucherRedemptionIds: req.body.voucherRedemptionIds,
        lotId: req.body.lotId,
        lotChainEventType: req.body.lotChainEventType,
      }).catch((err: unknown) => {
        req.log.error(
          { err },
          "failed to persist pending submission; GET /transactions/:hash will not be able to report it",
        );
      });
      return reply.code(202).send({ status: "PENDING", hash: result.hash });
    }

    await applySubmitSideEffects(req.log, req.body, notifications, result.hash, pushSender);
    return result;
  });

  /**
   * The follow-up for a PENDING submit. Polls the chain for the hash and
   * returns the same three-state vocabulary the submit route uses. The
   * first observation of SUCCESS atomically claims the stored side-effect
   * fields, so exactly one poll applies them even if a frontend polls
   * twice (or from two tabs) at once. Terminal rows are answered from
   * Postgres without touching the chain again.
   */
  // Structured mediation before arbitration (issue #582): src/mediationRoutes.ts.
  await app.register(mediationRoutes, { serializeProposal, proposalTtlMs: MULTISIG_PROPOSAL_TTL_MS });
  // Guardian recovery coordination and time-lock keeper (#514): src/recoveryRoutes.ts.
  await app.register(recoveryRoutes, {
    smsProvider: notifications.provider,
    submitFinalXdr: async (signedXdr: string) => {
      const result = await submitSignedTransaction(signedXdr);
      return { hash: result.hash };
    },
  });
  app.post("/admin/recovery/process", async () => ({
    completed: await processRecoveryTimeLocks({
      smsProvider: notifications.provider,
      submitFinalXdr: async (signedXdr: string) => {
        const result = await submitSignedTransaction(signedXdr);
        return { hash: result.hash };
      },
    }),
  }));

  // Dispute evidence and the shared timeline (issue #579): src/evidenceRoutes.ts.
  const objectStore = options.objectStore ?? createObjectStore();
  await app.register(evidenceRoutes, { objectStore });
  // Warehouse lot intake, receipt lifecycle and lookup: src/lotRoutes.ts (#532, #533, #534, #536).
  await app.register(lotRoutes, { objectStore });
  // Supplier onboarding/vetting (#531): src/supplierRoutes.ts.
  await app.register(supplierRoutes, { objectStore });
  // Voucher expiry/reversal (#529) and programme metrics (#530).
  await app.register(voucherRoutes);
  // Arbiter console (issue #580): docs/arbiter-console.md.
  await app.register(arbiterRoutes, { nowSecs: options.arbiterNowSecs });
  // Appeals process for reputation strikes (issue #570): src/appealsRoutes.ts.
  await app.register(appealsRoutes);
  // Signed agreement PDF generation and verification (issue #556): src/agreement/routes.ts.
  await app.register(agreementRoutes, { fetchTerms: options.agreementFetchTerms });
  // Public reputation profiles (#569) and their verifiable-credential export (#571): src/profileRoutes.ts.
  await app.register(profileRoutes);
  // Phone + OTP member login with SIM-swap safeguards (#507): src/memberAuthRoutes.ts.
  await app.register(memberAuthRoutes, { smsProvider: notifications.provider });
  // Wallet challenge -> access/refresh sessions for the three frontends (#508): src/sessionAuthRoutes.ts.
  await app.register(sessionAuthRoutes);

  // Operator monitoring, drought exposure, early warning, metrics, SLA (issues #573, #574, #575, #581).
  await app.register(monitoringRoutes, {});
  // The background job queue's operator view (issue #588): src/jobs/routes.ts.
  await app.register(jobRoutes);


  app.get<{ Params: { hash: string } }>("/transactions/:hash", async (req) => {
    requireValidTransactionHash(req.params.hash);
    const hash = req.params.hash.toLowerCase();

    const pending = await getPendingSubmission(hash);
    if (!pending) {
      throw new NotFoundError(`no pending submission with hash ${hash}`);
    }
    if (pending.status !== "pending") {
      return { status: pending.status === "success" ? "SUCCESS" : "FAILED", hash };
    }

    const status = await getTransactionStatus(hash);
    if (status === "PENDING") {
      return { status, hash };
    }
    if (status === "FAILED") {
      await markPendingSubmissionFailed(hash);
      return { status, hash };
    }

    const claimed = await claimPendingSubmissionSuccess(hash);
    if (claimed) {
      await applySubmitSideEffects(req.log, {
        refreshContractId: claimed.refresh_contract_id ?? undefined,
        completeProposalId: claimed.complete_proposal_id ?? undefined,
        allocationContractId: claimed.allocation_contract_id ?? undefined,
        allocationMembers: claimed.allocation_members ?? undefined,
        supplierPaymentId: claimed.supplier_payment_id ?? undefined,
        voucherRedemptionIds: claimed.voucher_redemption_ids ?? undefined,
        lotId: claimed.lot_id ?? undefined,
        lotChainEventType: (claimed.lot_chain_event_type ?? undefined) as LotChainEventType | undefined,
      }, notifications, hash, pushSender);
    }
    return { status, hash };
  });

  // Live chain read — the source of truth, per PRD §17. Refreshes the
  // Postgres cache as a side effect so /commitments (list) stays current
  // even for state changes this API didn't itself submit.
  app.get<{ Params: { contractId: string } }>("/commitments/:contractId", async (req) => {
    requireValidContractId(req.params.contractId);
    const commitment = await getCommitment(req.params.contractId);
    await observeCommitment(req.log, req.params.contractId, commitment, notifications, pushSender).catch((err: unknown) => {
      req.log.warn({ err }, "failed to refresh commitments cache");
    });
    return serializeCommitment(commitment);
  });

  // ---- Available actions (issue #607, src/availableActions.ts) ----
  app.get<{ Params: { contractId: string }; Querystring: { party?: string } }>(
    "/commitments/:contractId/available-actions",
    async (req) => {
      requireValidContractId(req.params.contractId);
      const party = req.query.party ?? "";
      requireValidPublicKey(party, "party");
      return resolveAvailableActions(req.params.contractId, party, {
        getCommitment,
        getRaw: getAvailableActionsRaw,
      });
    },
  );

  // ---- Per-party calendar feed (issue #608, src/calendar.ts) ----
  // The feed lists on-chain deadlines only, which are public chain data;
  // the token keeps the URL unguessable and revocable, it is not a login.
  app.post<{ Body: { party?: string } }>("/calendar-feeds", async (req, reply) => {
    const party = req.body?.party ?? "";
    requireValidPublicKey(party, "party");
    try {
      const token = await createFeed(party);
      const base = (process.env.PUBLIC_API_URL ?? "").replace(/\/$/, "");
      return reply.code(201).send({ token, url: `${base}/v1/calendar/${token}.ics` });
    } catch (err) {
      if (err instanceof FeedLimitError) throw new BadRequestError(err.message);
      throw err;
    }
  });

  app.delete<{ Params: { token: string } }>("/calendar-feeds/:token", async (req, reply) => {
    if (!(await revokeFeed(req.params.token))) throw new NotFoundError("calendar feed not found");
    return reply.code(204).send();
  });

  app.get<{ Params: { token: string } }>("/calendar/:token", async (req, reply) => {
    const token = req.params.token.replace(/\.ics$/, "");
    const feed = await findActiveFeed(token);
    if (!feed) throw new NotFoundError("calendar feed not found");
    const rows = await pool.query<{ contract_id: string }>(
      `SELECT contract_id FROM commitments
        WHERE (buyer_address = $1 OR cooperative_address = $1 OR warehouse_address = $1)
          AND status NOT IN ('Settled', 'Cancelled', 'Defaulted', 'Forfeited')
        ORDER BY created_at DESC LIMIT 50`,
      [feed.party],
    );
    const wanted = [];
    for (const row of rows.rows) {
      try {
        const c = await getCommitment(row.contract_id);
        wanted.push(...deadlineEvents(row.contract_id, c));
      } catch (err) {
        req.log.warn({ err, contractId: row.contract_id }, "calendar feed: skipping unreadable commitment");
      }
    }
    const events = await syncFeedEvents(feed.id, wanted);
    reply
      .header("Content-Type", "text/calendar; charset=utf-8")
      .header("Cache-Control", "private, max-age=300")
      .header("Referrer-Policy", "no-referrer");
    return reply.send(buildIcs("HarvestLock deadlines", events));
  });

  // ---- Wizard drafts (issue #605). The draft id is the capability. ----
  app.post<{ Body: { owner?: string; data?: unknown } }>("/drafts", async (req, reply) => {
    const owner = req.body?.owner ?? "";
    requireValidPublicKey(owner, "owner");
    try {
      const id = await createDraft(owner, sanitizeDraft(req.body?.data));
      return reply.code(201).send({ id });
    } catch (err) {
      if (err instanceof DraftValidationError) throw new BadRequestError(err.message);
      throw err;
    }
  });

  app.get<{ Params: { id: string } }>("/drafts/:id", async (req) => {
    requireValidUuid(req.params.id, "id");
    const draft = await getDraft(req.params.id);
    if (!draft) throw new NotFoundError("draft not found");
    return draft;
  });

  app.put<{ Params: { id: string }; Body: { data?: unknown } }>("/drafts/:id", async (req, reply) => {
    requireValidUuid(req.params.id, "id");
    try {
      if (!(await updateDraft(req.params.id, sanitizeDraft(req.body?.data)))) throw new NotFoundError("draft not found");
    } catch (err) {
      if (err instanceof DraftValidationError) throw new BadRequestError(err.message);
      throw err;
    }
    return reply.code(204).send();
  });

  app.delete<{ Params: { id: string } }>("/drafts/:id", async (req, reply) => {
    requireValidUuid(req.params.id, "id");
    if (!(await deleteDraft(req.params.id))) throw new NotFoundError("draft not found");
    return reply.code(204).send();
  });

  // ---- Over-delivery offers (issue #621, src/overDelivery.ts) ----
  // A cooperative (or the API's own delivery confirmation flow) offers the
  // buyer first refusal on surplus quantity. Accepting returns the unsigned
  // on-chain top-up XDR for the buyer's wallet to sign; expired offers are
  // rejected here and never reach the chain.
  app.post<{
    Params: { contractId: string };
    Body: { quantity?: unknown; unitPrice?: unknown; expiresInSecs?: unknown };
  }>("/commitments/:contractId/over-delivery-offers", async (req, reply) => {
    requireValidContractId(req.params.contractId);
    try {
      const input = validateCreateOfferInput({ contractId: req.params.contractId, ...(req.body ?? {}) });
      const offer = await createOverDeliveryOffer(input);
      const commitment = await getCommitment(req.params.contractId).catch(() => null);
      if (commitment && pushSender) {
        void dispatchPushEvent({
          store: dbPushStore,
          sender: pushSender,
          event: "over_delivery_offer",
          parties: [commitment.buyer],
          contractId: req.params.contractId,
          log: req.log,
        }).catch((err: unknown) => req.log.warn({ err }, "over-delivery push dispatch failed"));
      }
      return reply.code(201).send({ offer });
    } catch (err) {
      if (err instanceof OverDeliveryOfferError) throw new HttpError(err.statusCode, err.message);
      throw err;
    }
  });

  app.get<{ Params: { contractId: string } }>("/commitments/:contractId/over-delivery-offer", async (req) => {
    requireValidContractId(req.params.contractId);
    return { offer: await getOverDeliveryOffer(req.params.contractId) };
  });

  app.post<{
    Params: { contractId: string; offerId: string };
    Body: { buyerPublicKey?: string; sourcePublicKey?: string };
  }>("/commitments/:contractId/over-delivery-offer/:offerId/accept", async (req, reply) => {
    const { contractId, offerId } = req.params;
    requireValidContractId(contractId);
    requireValidUuid(offerId, "offerId");
    const buyerPublicKey = req.body?.buyerPublicKey ?? "";
    const sourcePublicKey = req.body?.sourcePublicKey ?? "";
    requireValidPublicKey(buyerPublicKey, "buyerPublicKey");
    requireValidPublicKey(sourcePublicKey, "sourcePublicKey");
    const commitment = await getCommitment(contractId);
    if (buyerPublicKey !== commitment.buyer) throw new ForbiddenError("Only the buyer can accept an over-delivery offer.");
    const offer = await getOverDeliveryOfferById(contractId, offerId);
    if (!offer) throw new NotFoundError("over-delivery offer not found");
    try {
      const { offer: accepted, topUp } = acceptOverDeliveryOffer(offer);
      const xdr = await buildInvokeTransaction({
        contractId,
        method: "accept_over_delivery",
        sourcePublicKey,
        args: [nativeToScVal(topUp.quantity, { type: "u32" })],
      });
      const updated = (await updateOverDeliveryOfferStatus(contractId, offerId, "accepted")) ?? accepted;
      return reply.send({ xdr, offer: updated });
    } catch (err) {
      if (err instanceof OverDeliveryOfferError) throw new HttpError(err.statusCode, err.message);
      throw err;
    }
  });

  app.post<{
    Params: { contractId: string; offerId: string };
    Body: { buyerPublicKey?: string };
  }>("/commitments/:contractId/over-delivery-offer/:offerId/decline", async (req) => {
    const { contractId, offerId } = req.params;
    requireValidContractId(contractId);
    requireValidUuid(offerId, "offerId");
    const buyerPublicKey = req.body?.buyerPublicKey ?? "";
    requireValidPublicKey(buyerPublicKey, "buyerPublicKey");
    const commitment = await getCommitment(contractId);
    if (buyerPublicKey !== commitment.buyer) throw new ForbiddenError("Only the buyer can decline an over-delivery offer.");
    const offer = await getOverDeliveryOfferById(contractId, offerId);
    if (!offer) throw new NotFoundError("over-delivery offer not found");
    try {
      const declined = declineOverDeliveryOffer(offer);
      const updated = (await updateOverDeliveryOfferStatus(contractId, offerId, "declined")) ?? declined;
      return { offer: updated };
    } catch (err) {
      if (err instanceof OverDeliveryOfferError) throw new HttpError(err.statusCode, err.message);
      throw err;
    }
  });

  // ---- Web Push subscriptions and preferences (issue #624, src/push.ts) ----
  app.get("/push/public-key", async () => ({ publicKey: vapidPublicKeyFromEnv() }));

  app.post<{ Body: unknown }>("/push/subscriptions", async (req, reply) => {
    try {
      const subscription = validateSubscriptionInput(req.body);
      requireValidPublicKey(subscription.party, "party");
      await upsertPushSubscription(subscription);
      return reply.code(201).send({ ok: true });
    } catch (err) {
      if (err instanceof PushValidationError) throw new BadRequestError(err.message);
      throw err;
    }
  });

  app.delete<{ Body: { party?: string; endpoint?: string } }>("/push/subscriptions", async (req) => {
    const party = req.body?.party ?? "";
    const endpoint = req.body?.endpoint ?? "";
    requireValidPublicKey(party, "party");
    if (!endpoint) throw new BadRequestError("endpoint is required.");
    const removed = await deletePushSubscription(party, endpoint);
    return { ok: true, removed };
  });

  app.get<{ Querystring: { party?: string } }>("/push/preferences", async (req) => {
    const party = req.query.party ?? "";
    requireValidPublicKey(party, "party");
    return { preferences: await getPushPreferences(party) };
  });

  app.put<{ Body: { party?: string; preferences?: Record<string, unknown> } }>("/push/preferences", async (req) => {
    const party = req.body?.party ?? "";
    requireValidPublicKey(party, "party");
    const preferences = normalizePreferences(req.body?.preferences);
    return { preferences: await upsertPushPreferences(party, preferences) };
  });

  // Per-event SMS delivery counts for one commitment (issue #7). Counts
  // only: never a recipient, phone number, or member hash. Reads the
  // local record, not the chain, so it reflects what this API has
  // observed so far (see src/notifications.ts on observation-triggering).
  app.get<{ Params: { contractId: string } }>("/commitments/:contractId/notifications", async (req) => {
    requireValidContractId(req.params.contractId);
    return { events: await getNotificationSummary(req.params.contractId) };
  });

  app.get<{ Querystring: { limit?: string; offset?: string } }>("/commitments", async (req, reply) => {
  // Number(undefined) and Number("abc") are both NaN -- never nullish --
  // so the previous `Number(req.query.limit) ?? 20` never fell back: a
  // bare GET /commitments sent LIMIT NaN to Postgres and 500'd with
  // "invalid input syntax for type bigint". That's the exact call
  // buyer-app/coop-pwa make (no query string at all), so the list route
  // was broken for them. Non-finite or out-of-range values now fall back
  // to the documented defaults instead of reaching the driver. A finite
  // limit is also clamped to MAX_PAGE_SIZE: falling back on bad values
  // alone still left a caller free to ask for limit=1000000, which is the
  // unbounded read issue #225 was filed against.
  const parsedLimit = Number(req.query.limit);
  const parsedOffset = Number(req.query.offset);
  const limit =
    Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(Math.floor(parsedLimit), MAX_PAGE_SIZE)
      : DEFAULT_PAGE_SIZE;
  const offset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? Math.floor(parsedOffset) : 0;
  const commitments = await listCommitments({ limit, offset });
  return reply.send(commitments);
});

  // Read-only: a party's current reputation standing (strikes, whether
  // they're barred, and why). Returns a "clean" default rather than 404
  // when no row exists yet, so a frontend doesn't need a special case for
  // "never struck" vs. "explicitly not barred."
  // ---- Buyer KYB via anchor verification (issue #11, src/kyb.ts) ----
  //
  // What a frontend needs to render the onboarding step: whether
  // verification is currently required, and which anchors can do it.
  app.get("/kyb/config", async () => ({
    enforcement: kyb.enforcement,
    trustedAnchors: kyb.trustedAnchors,
    validityDays: kyb.validityDays,
  }));

  // Both anchor-calling routes are rate limited: each one makes outbound
  // requests to a third party on the caller's behalf.
  const kybRateLimit = { max: 20, timeWindow: 60_000 };

  app.post<{ Body: { account?: string; anchorDomain?: string } }>(
    "/kyb/challenge",
    { config: { rateLimit: kybRateLimit } },
    async (req) => createKybChallenge(kyb, req.body, kybDeps),
  );

  app.post<{ Body: { account?: string; anchorDomain?: string; transaction?: string } }>(
    "/kyb/verify",
    { config: { rateLimit: kybRateLimit } },
    async (req) => verifyBuyerWithAnchor(kyb, req.body, kybDeps),
  );

  app.get<{ Params: { address: string } }>("/kyb/buyers/:address", async (req) => {
    requireValidPublicKey(req.params.address, "address");
    return getBuyerVerification(kyb, req.params.address);
  });

  app.get<{ Params: { address: string } }>("/kyb/buyers/:address/notifications", async (req) => {
    requireValidPublicKey(req.params.address, "address");
    return getBuyerKybNotifications(req.params.address);
  });

  app.post<{ Params: { anchorDomain: string }; Body: Record<string, unknown> }>(
    "/kyb/webhook/:anchorDomain",
    async (req) => handleSep12Webhook(kyb, req.params.anchorDomain, req.body ?? {}),
  );

  app.post("/kyb/recheck", async () => checkVerifiedBuyersKybStatus(kyb, kybDeps));

  // ---- Withholding tax report for buyers (#618) ----
  app.post<{ Body: RecordWithholdingInput }>("/reports/withholding-tax/payments", async (req, reply) => {
    const entry = await recordWithholdingPayment(req.body);
    return reply.code(201).send(entry);
  });

  app.get<{
    Params: { buyerAddress: string };
    Querystring: { from?: string; to?: string; format?: string };
  }>("/reports/withholding-tax/:buyerAddress", async (req, reply) => {
    const report = await generateWithholdingReport({
      buyerAddress: req.params.buyerAddress,
      from: req.query.from ?? null,
      to: req.query.to ?? null,
    });
    if (req.query.format === "csv") {
      return reply
        .header("Content-Type", "text/csv; charset=utf-8")
        .header("Content-Disposition", 'attachment; filename="withholding-tax-report.csv"')
        .send(formatWithholdingReportCsv(report));
    }
    return report;
  });

  // ---- Cooperative declared capacity (#537) ----
  app.put<{ Params: { address: string }; Body: { capacityQuantity?: unknown } }>(
    "/cooperatives/:address/capacity",
    async (req) => {
      requireValidPublicKey(req.params.address, "address");
      return setCooperativeCapacity(req.params.address, req.body?.capacityQuantity);
    },
  );

  app.get<{ Params: { address: string }; Querystring: { pendingQuantity?: string } }>(
    "/cooperatives/:address/capacity",
    async (req) => {
      requireValidPublicKey(req.params.address, "address");
      return getCooperativeCapacityStatus(req.params.address, req.query.pendingQuantity);
    },
  );

  // ---- Warehouse capacity calendar and booking (#619) ----
  app.put<{
    Params: { warehouseId: string };
    Body: { day: string; capacityKg: number };
  }>("/warehouses/:warehouseId/capacity", async (req) => {
    return setWarehouseCapacity({
      warehouseId: req.params.warehouseId,
      day: req.body.day,
      capacityKg: req.body.capacityKg,
    });
  });

  app.post<{
    Params: { warehouseId: string };
    Body: { day: string; slotTime: string; cooperativeAddress: string; contractId: string; quantityKg: number };
  }>("/warehouses/:warehouseId/bookings", async (req, reply) => {
    const result = await bookDeliverySlot({
      warehouseId: req.params.warehouseId,
      ...req.body,
    });
    return reply.code(201).send(result);
  });

  app.get<{
    Params: { warehouseId: string };
    Querystring: { from: string; to: string };
  }>("/warehouses/:warehouseId/calendar", async (req) => {
    return getWarehouseCalendar({
      warehouseId: req.params.warehouseId,
      from: req.query.from,
      to: req.query.to,
    });
  });

  // ---- Buyer-defined concentration limits (#555) ----
  app.post<{
    Body: { scopeType: string; scopeValue: string; limitAmount: string | number; mode?: string };
  }>("/exposure-limits", async (req, reply) => {
    const limit = await createExposureLimit(req.body);
    return reply.code(201).send(limit);
  });

  app.get("/exposure-limits", async () => listExposureLimits());

  app.delete<{ Params: { id: string } }>("/exposure-limits/:id", async (req, reply) => {
    await deleteExposureLimit(req.params.id);
    return reply.code(204).send();
  });

  app.post<{
    Body: { cooperativeAddress: string; region?: string; crop?: string; amount: string | number };
  }>("/exposure-limits/check", async (req) => {
    const breaches = await checkExposure(req.body);
    return { breaches, blocked: breaches.some((b) => b.mode === "block") };
  });

  app.post<{
    Body: { cooperativeAddress: string; region?: string; crop?: string; amount: string | number };
  }>("/exposure-limits/record", async (req, reply) => {
    const recorded = await recordExposureCommitment(req.body);
    return reply.code(201).send(recorded);
  });

  // ---- Lot storage quality loss and re-grading (#620) ----
  app.post<{
    Params: { lotId: string };
    Body: {
      contractId: string;
      previousGrade: string;
      newGrade: string;
      reason: string;
      evidenceUrl: string;
      assessedBy: string;
      buyerAddress: string;
      cooperativeAddress: string;
    };
  }>("/lots/:lotId/regrade", async (req, reply) => {
    const result = await regradeLot({
      lotId: req.params.lotId,
      ...req.body,
    });
    return reply.code(201).send(result);
  });

  app.get<{ Params: { lotId: string } }>("/lots/:lotId/regrades", async (req) => {
    return getLotRegradeHistory(req.params.lotId);
  });

  app.get<{ Params: { address: string } }>("/parties/:address/regrade-notifications", async (req) => {
    return getRegradeNotifications(req.params.address);
  });

  app.get<{ Params: { address: string } }>("/parties/:address/standing", async (req) => {
    requireValidPublicKey(req.params.address, "address");
    const standing = await getStanding(req.params.address);
    return (
      standing ?? {
        address: req.params.address,
        strike_count: 0,
        barred: false,
        barred_reason: null,
        barred_at: null,
      }
    );
  });

  // ---- Bulk CSV import of cooperative members (#564) ----
  app.post<{
    Params: { contractId: string };
    Body: { csv: string; sourcePublicKey: string };
  }>("/commitments/:contractId/members/import", async (req, reply) => {
    const { contractId } = req.params;
    requireValidContractId(contractId);
    if (typeof req.body.csv !== "string" || req.body.csv.trim().length === 0) {
      throw new BadRequestError("csv must be a non-empty string");
    }
    requireValidPublicKey(req.body.sourcePublicKey, "sourcePublicKey");

    const result = parseCsvImport(req.body.csv);

    if (result.valid.length === 0) {
      return reply.code(400).send({
        imported: 0,
        errors: result.errors,
        totalRows: result.totalRows,
      });
    }

    let totalBps = 0;
    for (const m of result.valid) {
      totalBps += m.shareBps;
    }
    if (totalBps > 10_000) {
      throw new BadRequestError(`valid members' shareBps sum to ${totalBps}, over the 10000 bps ceiling`);
    }

    const staged = stageAllocationMembers(result.valid);
    const unsignedXdr = await buildInvokeTransaction({
      contractId,
      method: "set_allocation",
      sourcePublicKey: req.body.sourcePublicKey,
      args: [
        xdr.ScVal.scvVec(staged.map((m) => allocationMemberToScVal(Buffer.from(m.memberHash, "hex"), m.shareBps))),
      ],
    });

    return reply.code(200).send({
      xdr: unsignedXdr,
      members: staged,
      imported: result.valid.length,
      errors: result.errors,
      totalRows: result.totalRows,
    });
  });

  // ---- Season statements for cooperatives and members (#566) ----
  app.get<{
    Params: { cooperativeAddress: string };
    Querystring: { seasonStart: string; seasonEnd: string; format?: string };
  }>("/cooperatives/:cooperativeAddress/statements", async (req, reply) => {
    requireValidPublicKey(req.params.cooperativeAddress, "cooperativeAddress");
    const { seasonStart, seasonEnd } = req.query;
    if (!seasonStart || !seasonEnd) {
      throw new BadRequestError("seasonStart and seasonEnd query parameters are required");
    }

    const statement = await generateSeasonStatement({
      cooperativeAddress: req.params.cooperativeAddress,
      seasonStart,
      seasonEnd,
    });

    if (req.query.format === "text") {
      return reply
        .header("Content-Type", "text/plain; charset=utf-8")
        .send(formatStatementText(statement));
    }

    return statement;
  });

  registerStreamRoutes(app);
  registerWebhookRoutes(app);
  registerDeadlineContactRoutes(app);

    },
    { prefix: "/v1" },
  );

  // Event fan-out (#541/#542/#544): every recorded commitment event
  // enqueues webhook deliveries and recalculates the deadline
  // schedule. Registered once per process (guard inside), so test
  // servers built repeatedly do not stack listeners.
  registerEventHooks({
    log: (err, msg) => app.log.warn({ err }, msg),
  });

  registerAdminRoutes(app, postgresFeatureFlagStore);

  app.addHook("onClose", async () => {
    // Let in-flight event fan-out finish while the pool is still open,
    // then release the SSE LISTEN client (#541): pool.end() would
    // otherwise wait forever on a checked-out connection.
    await drainEventHooks().catch(() => undefined);
    await closeEventNotifier().catch(() => undefined);
    await pool.end();
  });

  return app;
}
