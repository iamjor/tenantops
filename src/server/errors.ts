/**
 * Domain errors carry a stable code that maps to an HTTP status and a localized message key.
 * Messages shown to users never include stack traces, SQL errors or account-enumeration detail.
 */
export type ErrorCode =
  | "bad_request"
  | "validation_failed"
  | "unauthenticated"
  | "mfa_required"
  | "mfa_enrollment_required"
  | "reauth_required"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "stale_version"
  | "rate_limited"
  | "payload_too_large"
  | "unavailable"
  | "capability_unavailable"
  | "internal";

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  validation_failed: 422,
  unauthenticated: 401,
  mfa_required: 401,
  mfa_enrollment_required: 403,
  reauth_required: 403,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  stale_version: 409,
  rate_limited: 429,
  payload_too_large: 413,
  unavailable: 503,
  capability_unavailable: 409,
  internal: 500,
};

export class DomainError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  /** Safe, user-presentable details (field names, reason keys). Never secrets or raw upstream errors. */
  readonly details?: Record<string, unknown>;
  constructor(code: ErrorCode, message?: string, details?: Record<string, unknown>) {
    super(message ?? code);
    this.code = code;
    this.status = STATUS[code];
    this.details = details;
  }
}

export const forbidden = (reason = "forbidden") => new DomainError("forbidden", reason, { reason });
// Cross-workspace or guessed IDs return not_found so existence is not revealed.
export const notFound = () => new DomainError("not_found");
export const conflict = (reason: string, details?: Record<string, unknown>) =>
  new DomainError("conflict", reason, { reason, ...details });
