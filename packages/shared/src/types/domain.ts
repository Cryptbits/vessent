/**
 * Domain types shared between the API, worker, contracts scripts, and DB
 * package. These mirror the state machine defined in the blueprint
 * (Section 2 / Step 4-15) exactly — do not add states here without
 * updating the blueprint and the migration that backs the `intents.status`
 * check constraint.
 */

export const IntentStatus = {
  PENDING: "pending",
  POLICY_CHECKED: "policy_checked",
  FDC_PENDING: "fdc_pending",
  FDC_RESOLVED: "fdc_resolved",
  FCC_APPROVED: "fcc_approved",
  FCC_DENIED: "fcc_denied",
  EXECUTED: "executed",
  EXECUTION_FAILED: "execution_failed",
  EXPIRED: "expired",
} as const;
export type IntentStatus = (typeof IntentStatus)[keyof typeof IntentStatus];

export const ActionType = {
  TRANSFER: "transfer",
  SWAP: "swap",
  CONTRACT_CALL: "contract_call",
} as const;
export type ActionType = (typeof ActionType)[keyof typeof ActionType];

export const AttestationCheckType = {
  FTSO: "FTSO",
  FDC: "FDC",
} as const;
export type AttestationCheckType = (typeof AttestationCheckType)[keyof typeof AttestationCheckType];

export const DenialReason = {
  EXCEEDS_MAX_TRADE_SIZE: "EXCEEDS_MAX_TRADE_SIZE",
  EXCEEDS_REMAINING_BUDGET: "EXCEEDS_REMAINING_BUDGET",
  ASSET_NOT_ALLOWED: "ASSET_NOT_ALLOWED",
  TARGET_NOT_ALLOWED: "TARGET_NOT_ALLOWED",
  OUTSIDE_TIME_WINDOW: "OUTSIDE_TIME_WINDOW",
  STALE_PRICE_FEED: "STALE_PRICE_FEED",
  FDC_CONDITION_FALSE: "FDC_CONDITION_FALSE",
  FDC_ATTESTATION_TIMEOUT: "FDC_ATTESTATION_TIMEOUT",
  POLICY_VERSION_MISMATCH: "POLICY_VERSION_MISMATCH",
  UNSUPPORTED_FEED: "UNSUPPORTED_FEED",
  POLICY_INACTIVE: "POLICY_INACTIVE",
} as const;
export type DenialReason = (typeof DenialReason)[keyof typeof DenialReason];

export interface PolicyConstraints {
  maxTradeSizeUsd: string; // decimal string, never a float, to avoid precision bugs
  allowedAssets: string[]; // contract addresses or FTSO feed ids
  allowedTargets?: string[];
  timeWindow?: { startHourUtc: number; endHourUtc: number };
  priceStalenessBlocks: number; // default 2 per blueprint
  requiresExternalCondition?: {
    attestationType: string;
    conditionRef: string;
  };
}

export interface CheckResult {
  type: AttestationCheckType;
  feedId?: string;
  attestationType?: string;
  value?: string;
  proofHash?: string;
  passed: boolean;
  reason?: DenialReason;
}

export interface AuthorizationProof {
  intentId: string;
  policyId: string;
  policyVersionHash: string;
  checks: CheckResult[];
  codeHash: string;
  attestationMode: "tee" | "simulated";
  decision: "APPROVED" | "DENIED";
  reason?: DenialReason;
  createdAt: string;
}

export interface IntentRequest {
  policyId: string;
  actionType: ActionType;
  asset: string;
  amount: string; // decimal string
  targetAddress: string;
  constraints?: {
    maxSlippageBps?: number;
    deadline?: string;
  };
  externalConditionRef?: string;
  nonce: string;
  clientTimestamp: string;
}
