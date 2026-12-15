/** Stable error codes surfaced by the CLI and host integration. */
export type AssayErrorCode =
  | "CONFIG_INVALID"
  | "CONFIG_MISSING"
  | "CONTEXT_INVALID"
  | "ACCESS_DENIED"
  | "PERMISSION_DENIED"
  | "CONTRACT_INVALID"
  | "POLICY_INVALID"
  | "REVIEW_FAILED"
  | "REVIEW_ABORTED"
  | "SUBMISSION_UNSUPPORTED"
  | "SUBMISSION_FAILED"
  | "EVAL_INVALID"
  | "IO_FAILED"
  | "USAGE";

/** An expected Assay failure with a stable code and actionable message. */
export class AssayError extends Error {
  readonly code: AssayErrorCode;
  readonly details?: unknown;

  constructor(options: {
    code: AssayErrorCode;
    message: string;
    details?: unknown;
    cause?: unknown;
  }) {
    super(options.message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AssayError";
    this.code = options.code;
    if (options.details !== undefined) this.details = options.details;
  }
}
