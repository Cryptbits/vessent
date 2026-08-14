/**
 * Every error the system deliberately throws extends AppError so the API
 * layer can map it to a stable HTTP status + machine-readable code without
 * string-matching messages. Unknown/unexpected errors are never leaked to
 * clients — they are logged and converted to a generic 500.
 */
export abstract class AppError extends Error {
  abstract readonly httpStatus: number;
  abstract readonly code: string;

  constructor(
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = this.constructor.name;
    Error.captureStackTrace?.(this, this.constructor);
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        details: this.details,
      },
    };
  }
}

export class ValidationError extends AppError {
  readonly httpStatus = 400;
  readonly code = "VALIDATION_ERROR";
}

export class AuthenticationError extends AppError {
  readonly httpStatus = 401;
  readonly code = "AUTHENTICATION_ERROR";
}

export class AuthorizationError extends AppError {
  readonly httpStatus = 403;
  readonly code = "AUTHORIZATION_ERROR";
}

export class NotFoundError extends AppError {
  readonly httpStatus = 404;
  readonly code = "NOT_FOUND";
}

export class ConflictError extends AppError {
  readonly httpStatus = 409;
  readonly code = "CONFLICT";
}

/** Thrown when a nonce has already been consumed — replay attempt. */
export class ReplayDetectedError extends AppError {
  readonly httpStatus = 409;
  readonly code = "REPLAY_DETECTED";
}

export class RateLimitError extends AppError {
  readonly httpStatus = 429;
  readonly code = "RATE_LIMIT_EXCEEDED";
}

/**
 * A policy check failed deliberately (e.g. cap exceeded, stale price,
 * FDC condition false). This is a first-class, expected outcome of the
 * authorization pipeline — NOT a system failure — and is always carried
 * with a machine-readable `reason` code plus the proof that backs it.
 */
export class PolicyDeniedError extends AppError {
  readonly httpStatus = 200; // deliberate: a denial is a successful evaluation, not an error response
  readonly code = "POLICY_DENIED";

  constructor(
    public readonly reason: string,
    details?: Record<string, unknown>,
  ) {
    super(`Intent denied: ${reason}`, details);
  }
}

/**
 * Distinguishes "the chain rejected the broadcast" from a policy denial.
 * See blueprint §Fix 5 — these must never be conflated in logs or status.
 */
export class ExecutionFailedError extends AppError {
  readonly httpStatus = 502;
  readonly code = "EXECUTION_FAILED";
}

export class UpstreamServiceError extends AppError {
  readonly httpStatus = 502;
  readonly code = "UPSTREAM_SERVICE_ERROR";
}

export class TimeoutError extends AppError {
  readonly httpStatus = 504;
  readonly code = "TIMEOUT";
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}
