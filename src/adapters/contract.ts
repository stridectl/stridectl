/**
 * Co-CLI Stage 1 — Unified AIBackendAdapter contract.
 *
 * StrideCtl sits above native AI CLIs (opencode, codex, goose) as a companion
 * control plane. Provider authentication and model execution are delegated to
 * the native backend CLIs; StrideCtl never impersonates a provider application
 * or extracts/replaces native provider credentials.
 */

export type BackendId = "opencode" | "codex" | "goose" | "openrouter-http";

export type HeadlessCapability =
  | "structured_sdk"
  | "headless_cli"
  | "json_stream";

export interface BackendInfo {
  id: BackendId;
  installed: boolean;
  binaryPath: string | null;
  source: "sandbox" | "path" | "none";
  version: string | null;
  headlessCapabilities: HeadlessCapability[];
}

export type AuthState = "configured" | "unconfigured" | "unknown";

export interface AuthStatus {
  state: AuthState;
  /** True for native CLI delegation; false for direct HTTP providers such as OpenRouter. */
  delegated: boolean;
  /** Non-invasive signal source; never includes secret values. */
  method: "native_env" | "native_config" | "keystore" | "none";
  /**
   * Effective credential provenance. "keystore" = StrideCtl BYOK keystore
   * (~/.stridectl/keys.json) supplies the value at spawn instead of the
   * process env — doctor must not claim native delegation for those.
   * Optional for backward compat with older adapter results.
   */
  source?: "keystore" | "env" | "config" | "none";
  /** Names of detected env vars or config files (never their contents). */
  indicators: string[];
}

export interface WorkspaceRef {
  name: string;
  rootDir: string;
}

export interface BackendConfig {
  id: BackendId;
  configPaths: string[];
}

export interface AIRequest {
  prompt: string;
  model?: string;
  workspace?: WorkspaceRef;
  /** Optional extra args passed after backend headless flags. */
  extraArgs?: string[];
  /** Optional working directory override. */
  cwd?: string;
  /** Optional execution timeout in milliseconds (bounded cancellation). */
  timeoutMs?: number;
  /** Optional cooperative cancellation signal for bounded adapter execution. */
  signal?: AbortSignal;
}

export interface AIExecution {
  executionId: string;
  backendId: BackendId;
  pid?: number;
  binaryPath?: string;
  args?: string[];
  startedAt?: string;
}

export interface AIEvent {
  type: "text" | "tool" | "telemetry" | "error" | "done";
  payload: Record<string, unknown>;
  timestamp: string;
}

export interface AIBackendAdapter {
  readonly id: BackendId;
  discover(): Promise<BackendInfo>;
  checkAuthentication(): Promise<AuthStatus>;
  prepare(workspace: WorkspaceRef): Promise<BackendConfig>;
  execute(request: AIRequest): Promise<AIExecution>;
  stream(execution: AIExecution): AsyncIterable<AIEvent>;
  terminate(execution: AIExecution): Promise<void>;
}

export interface BackendDoctorEntry {
  id: BackendId;
  info: BackendInfo;
  auth: AuthStatus;
}

export class Stage1BoundaryError extends Error {
  constructor(backendId: BackendId, method: string) {
    super(
      `stage1_boundary:${backendId}.${method} is outside authorized Stage 1 scope (discovery and non-invasive auth detection only)`
    );
    this.name = "Stage1BoundaryError";
  }
}
