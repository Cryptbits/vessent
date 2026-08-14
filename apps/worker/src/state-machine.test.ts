import { describe, expect, it } from "vitest";
import { IntentStatus } from "@vessent/shared";
import {
  assertValidTransition,
  isTerminalStatus,
  InvalidStateTransitionError,
} from "./state-machine.js";

describe("state machine", () => {
  it("allows the documented happy-path transitions", () => {
    expect(() =>
      assertValidTransition(IntentStatus.PENDING, IntentStatus.POLICY_CHECKED),
    ).not.toThrow();
    expect(() =>
      assertValidTransition(IntentStatus.POLICY_CHECKED, IntentStatus.FDC_PENDING),
    ).not.toThrow();
    expect(() =>
      assertValidTransition(IntentStatus.FDC_PENDING, IntentStatus.FDC_RESOLVED),
    ).not.toThrow();
    expect(() =>
      assertValidTransition(IntentStatus.FDC_RESOLVED, IntentStatus.FCC_APPROVED),
    ).not.toThrow();
    expect(() =>
      assertValidTransition(IntentStatus.FCC_APPROVED, IntentStatus.EXECUTED),
    ).not.toThrow();
  });

  it("rejects skipping straight from pending to executed", () => {
    expect(() => assertValidTransition(IntentStatus.PENDING, IntentStatus.EXECUTED)).toThrow(
      InvalidStateTransitionError,
    );
  });

  it("rejects any transition out of a terminal state", () => {
    expect(() => assertValidTransition(IntentStatus.EXECUTED, IntentStatus.PENDING)).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => assertValidTransition(IntentStatus.FCC_DENIED, IntentStatus.FCC_APPROVED)).toThrow(
      InvalidStateTransitionError,
    );
  });

  it("correctly identifies terminal states", () => {
    expect(isTerminalStatus(IntentStatus.EXECUTED)).toBe(true);
    expect(isTerminalStatus(IntentStatus.EXECUTION_FAILED)).toBe(true);
    expect(isTerminalStatus(IntentStatus.EXPIRED)).toBe(true);
    expect(isTerminalStatus(IntentStatus.FCC_DENIED)).toBe(true);
    expect(isTerminalStatus(IntentStatus.PENDING)).toBe(false);
    expect(isTerminalStatus(IntentStatus.FDC_PENDING)).toBe(false);
  });

  it("allows fdc_pending to expire via the timeout sweep", () => {
    expect(() =>
      assertValidTransition(IntentStatus.FDC_PENDING, IntentStatus.EXPIRED),
    ).not.toThrow();
  });
});
