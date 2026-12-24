/* Auto-generated from api/openapi.yaml by scripts/generate-api-client.mjs. Do not edit by hand. */

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface ApiOperation {
  operationId: string;
  method: HttpMethod;
  path: string;
}

export const API_OPERATIONS = [
  {
    "operationId": "getHealth",
    "method": "GET",
    "path": "/health"
  },
  {
    "operationId": "getVersion",
    "method": "GET",
    "path": "/version"
  },
  {
    "operationId": "getFeatureFlags",
    "method": "GET",
    "path": "/feature-flags"
  },
  {
    "operationId": "listAdminFeatureFlags",
    "method": "GET",
    "path": "/admin/feature-flags"
  },
  {
    "operationId": "updateAdminFeatureFlag",
    "method": "PATCH",
    "path": "/admin/feature-flags/{key}"
  },
  {
    "operationId": "getVoucherElection",
    "method": "GET",
    "path": "/commitments/{contractId}/voucher-election/{tranche}"
  },
  {
    "operationId": "setVoucherElection",
    "method": "POST",
    "path": "/commitments/{contractId}/voucher-election/{tranche}"
  },
  {
    "operationId": "issueVoucherBatch",
    "method": "POST",
    "path": "/commitments/{contractId}/voucher-batches/{tranche}/issue"
  },
  {
    "operationId": "createSupplier",
    "method": "POST",
    "path": "/suppliers"
  },
  {
    "operationId": "listSupplierRedemptions",
    "method": "GET",
    "path": "/suppliers/{supplierId}/redemptions"
  },
  {
    "operationId": "redeemVoucher",
    "method": "POST",
    "path": "/suppliers/{supplierId}/redemptions"
  },
  {
    "operationId": "buildSupplierPayment",
    "method": "POST",
    "path": "/suppliers/{supplierId}/payments/build"
  },
  {
    "operationId": "deployCommitment",
    "method": "POST",
    "path": "/commitments/deploy"
  },
  {
    "operationId": "buildInitializeTransaction",
    "method": "POST",
    "path": "/commitments/{contractId}/tx/initialize"
  },
  {
    "operationId": "buildNoArgumentTransaction",
    "method": "POST",
    "path": "/commitments/{contractId}/tx/{method}"
  },
  {
    "operationId": "buildReassignBuyerTransaction",
    "method": "POST",
    "path": "/commitments/{contractId}/tx/reassign-buyer"
  },
  {
    "operationId": "buildConfirmDeliveryTransaction",
    "method": "POST",
    "path": "/commitments/{contractId}/tx/confirm-delivery"
  },
  {
    "operationId": "buildFlagDisputeTransaction",
    "method": "POST",
    "path": "/commitments/{contractId}/tx/flag-dispute"
  },
  {
    "operationId": "buildSetAllocationTransaction",
    "method": "POST",
    "path": "/commitments/{contractId}/tx/set-allocation"
  },
  {
    "operationId": "getAllocation",
    "method": "GET",
    "path": "/commitments/{contractId}/allocation"
  },
  {
    "operationId": "getRungSettings",
    "method": "GET",
    "path": "/commitments/{contractId}/rung-settings"
  },
  {
    "operationId": "updateRungSettings",
    "method": "POST",
    "path": "/commitments/{contractId}/rung-settings"
  },
  {
    "operationId": "consentRung2",
    "method": "POST",
    "path": "/commitments/{contractId}/rung2/consent"
  },
  {
    "operationId": "getOracleConfig",
    "method": "GET",
    "path": "/commitments/{contractId}/oracle-config"
  },
  {
    "operationId": "getOracleRate",
    "method": "GET",
    "path": "/commitments/{contractId}/oracle-rate"
  },
  {
    "operationId": "eraseAllocationMember",
    "method": "DELETE",
    "path": "/allocation-members/{memberHash}"
  },
  {
    "operationId": "proposeCancel",
    "method": "POST",
    "path": "/commitments/{contractId}/tx/cancel/propose"
  },
  {
    "operationId": "getCancelProposal",
    "method": "GET",
    "path": "/commitments/{contractId}/tx/cancel/propose"
  },
  {
    "operationId": "proposeReassignBuyer",
    "method": "POST",
    "path": "/commitments/{contractId}/tx/reassign-buyer/propose"
  },
  {
    "operationId": "getReassignBuyerProposal",
    "method": "GET",
    "path": "/commitments/{contractId}/tx/reassign-buyer/propose"
  },
  {
    "operationId": "proposeResolveDispute",
    "method": "POST",
    "path": "/commitments/{contractId}/tx/resolve-dispute/propose"
  },
  {
    "operationId": "getResolveDisputeProposal",
    "method": "GET",
    "path": "/commitments/{contractId}/tx/resolve-dispute/propose"
  },
  {
    "operationId": "signProposalEntry",
    "method": "POST",
    "path": "/commitments/{contractId}/tx/propose/{proposalId}/sign"
  },
  {
    "operationId": "submitTransaction",
    "method": "POST",
    "path": "/transactions/submit"
  },
  {
    "operationId": "getMediationThread",
    "method": "GET",
    "path": "/commitments/{contractId}/mediation"
  },
  {
    "operationId": "postMediationMessage",
    "method": "POST",
    "path": "/commitments/{contractId}/mediation/messages"
  },
  {
    "operationId": "postMediationOffer",
    "method": "POST",
    "path": "/commitments/{contractId}/mediation/offers"
  },
  {
    "operationId": "acceptMediationOffer",
    "method": "POST",
    "path": "/commitments/{contractId}/mediation/offers/{offerId}/accept"
  },
  {
    "operationId": "withdrawMediationOffer",
    "method": "POST",
    "path": "/commitments/{contractId}/mediation/offers/{offerId}/withdraw"
  },
  {
    "operationId": "getDisputeTimeline",
    "method": "GET",
    "path": "/commitments/{contractId}/evidence/timeline"
  },
  {
    "operationId": "submitDisputeEvidence",
    "method": "POST",
    "path": "/commitments/{contractId}/evidence"
  },
  {
    "operationId": "getDisputeEvidenceFile",
    "method": "GET",
    "path": "/commitments/{contractId}/evidence/{evidenceId}/file"
  },
  {
    "operationId": "getArbiterQueue",
    "method": "GET",
    "path": "/arbiters/{address}/disputes"
  },
  {
    "operationId": "declareArbiterConflict",
    "method": "POST",
    "path": "/commitments/{contractId}/arbiter/declarations"
  },
  {
    "operationId": "buildAcceptArbitration",
    "method": "POST",
    "path": "/commitments/{contractId}/tx/accept-arbitration"
  },
  {
    "operationId": "createArbiterRuling",
    "method": "POST",
    "path": "/commitments/{contractId}/arbiter/rulings"
  },
  {
    "operationId": "recordArbiterRulingExecution",
    "method": "POST",
    "path": "/commitments/{contractId}/arbiter/rulings/{rulingId}/execution"
  },
  {
    "operationId": "listPublicRulings",
    "method": "GET",
    "path": "/commitments/{contractId}/rulings"
  },
  {
    "operationId": "getJobSummary",
    "method": "GET",
    "path": "/admin/jobs/summary"
  },
  {
    "operationId": "listJobs",
    "method": "GET",
    "path": "/admin/jobs"
  },
  {
    "operationId": "retryJob",
    "method": "POST",
    "path": "/admin/jobs/{id}/retry"
  },
  {
    "operationId": "getTransactionStatus",
    "method": "GET",
    "path": "/transactions/{hash}"
  },
  {
    "operationId": "getCommitment",
    "method": "GET",
    "path": "/commitments/{contractId}"
  },
  {
    "operationId": "listCommitments",
    "method": "GET",
    "path": "/commitments"
  },
  {
    "operationId": "getPartyStanding",
    "method": "GET",
    "path": "/parties/{address}/standing"
  },
  {
    "operationId": "getCommitmentNotifications",
    "method": "GET",
    "path": "/commitments/{contractId}/notifications"
  },
  {
    "operationId": "getKybConfig",
    "method": "GET",
    "path": "/kyb/config"
  },
  {
    "operationId": "createKybChallenge",
    "method": "POST",
    "path": "/kyb/challenge"
  },
  {
    "operationId": "verifyBuyerWithAnchor",
    "method": "POST",
    "path": "/kyb/verify"
  },
  {
    "operationId": "getBuyerVerification",
    "method": "GET",
    "path": "/kyb/buyers/{address}"
  }
] as const satisfies readonly ApiOperation[];

export type OperationId = (typeof API_OPERATIONS)[number]["operationId"];
