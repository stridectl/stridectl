/**
 * Co-CLI Stage 3 — Normalized error taxonomy across OpenCode, Codex, and Goose.
 *
 * Maps backend-specific stderr / exit codes into a unified error contract
 * without leaking credentials or hiding native auth delegation.
 */
import type { BackendId } from "./contract.js";

export type NormalizedErrorCode =
  | "auth_required"
  | "rate_limited"
  | "timeout"
  | "cancelled"
  | "binary_missing"
  | "execution_failed";

export interface NormalizedBackendError {
  backendId: BackendId;
  code: NormalizedErrorCode;
  message: string;
  retryable: boolean;
  delegatedAuthHint: boolean;
  exitCode?: number | null;
}

export function classifyBackendError(
  backendId: BackendId,
  message: string,
  exitCode: number | null = null
): NormalizedBackendError {
  const lower = message.toLowerCase();

  if (
    lower.includes("401") ||
    lower.includes("unauthorized") ||
    lower.includes("invalid api key") ||
    lower.includes("not authenticated") ||
    lower.includes("login required")
  ) {
    return {
      backendId,
      code: "auth_required",
      message,
      retryable: false,
      delegatedAuthHint: true,
      exitCode,
    };
  }

  if (
    lower.includes("429") ||
    lower.includes("rate limit") ||
    lower.includes("quota exceeded") ||
    lower.includes("too many requests")
  ) {
    return {
      backendId,
      code: "rate_limited",
      message,
      retryable: true,
      delegatedAuthHint: false,
      exitCode,
    };
  }

  if (lower.includes("timeout") || lower.includes("timed out")) {
    return {
      backendId,
      code: "timeout",
      message,
      retryable: true,
      delegatedAuthHint: false,
      exitCode,
    };
  }

  if (lower.includes("cancelled") || lower.includes("sigterm") || lower.includes("sigkill")) {
    return {
      backendId,
      code: "cancelled",
      message,
      retryable: false,
      delegatedAuthHint: false,
      exitCode,
    };
  }

  if (lower.includes("backend_not_installed") || lower.includes("enoent")) {
    return {
      backendId,
      code: "binary_missing",
      message,
      retryable: false,
      delegatedAuthHint: false,
      exitCode,
    };
  }

  return {
    backendId,
    code: "execution_failed",
    message,
    retryable: false,
    delegatedAuthHint: false,
    exitCode,
  };
}
