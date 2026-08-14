import { IntentStatus, type IntentStatus as IntentStatusType } from "@vessent/shared";

/**
 * The only transitions the system considers legal, mirroring the flow
 * in the Technical Implementation Blueprint §2 (Step 4 through 15).
 * Both the API and worker route every status change through
 * `assertValidTransition` rather than writing a bare UPDATE, so an
 * invalid jump (e.g. `pending` straight to `executed`, skipping every
 * check) is a caught programming error instead of a silent data
 * integrity gap that would only surface later in the audit log.
 */
const LEGAL_TRANSITIONS: Record<IntentStatusType, IntentStatusType[]> = {
  [IntentStatus.PENDING]: [IntentStatus.POLICY_CHECKED, IntentStatus.FCC_DENIED],
  [IntentStatus.POLICY_CHECKED]: [
    IntentStatus.FDC_PENDING,
    IntentStatus.FCC_APPROVED,
    IntentStatus.FCC_DENIED,
    IntentStatus.EXPIRED, // stale-transient-state sweep: pipeline threw before completing
  ],
  [IntentStatus.FDC_PENDING]: [IntentStatus.FDC_RESOLVED, IntentStatus.EXPIRED],
  [IntentStatus.FDC_RESOLVED]: [
    IntentStatus.FCC_APPROVED,
    IntentStatus.FCC_DENIED,
    IntentStatus.EXPIRED, // stale-transient-state sweep: pipeline threw before completing
  ],
  [IntentStatus.FCC_APPROVED]: [IntentStatus.EXECUTED, IntentStatus.EXECUTION_FAILED],
  [IntentStatus.FCC_DENIED]: [], // terminal
  [IntentStatus.EXECUTED]: [], // terminal
  [IntentStatus.EXECUTION_FAILED]: [], // terminal - retries create a fresh intent, they do not resurrect this one
  [IntentStatus.EXPIRED]: [], // terminal
};

export class InvalidStateTransitionError extends Error {
  constructor(
    public readonly from: IntentStatusType,
    public readonly to: IntentStatusType,
  ) {
    super(`Illegal intent state transition: ${from} -> ${to}`);
    this.name = "InvalidStateTransitionError";
  }
}

export function assertValidTransition(from: IntentStatusType, to: IntentStatusType): void {
  const allowed = LEGAL_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new InvalidStateTransitionError(from, to);
  }
}

export function isTerminalStatus(status: IntentStatusType): boolean {
  return LEGAL_TRANSITIONS[status].length === 0;
}
