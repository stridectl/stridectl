/**
 * STRIDECTL-MILESTONE-03 — Offline-first Backend Adapter Verifier.
 *
 * The default verifier never executes a model request. It checks the structural
 * adapter contract, non-invasive discovery/auth metadata, safe profile paths,
 * and normalized error classification. Missing CLIs are reported as skipped,
 * not silently accepted. `exerciseExecution` is an explicit opt-in and should
 * only be used where launching each installed backend is intended.
 */
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { createBackendAdapter, DEFAULT_BACKEND_IDS } from "./backends.js";
import { classifyBackendError } from "./errors.js";
import type {
  AIBackendAdapter,
  AIRequest,
  AuthStatus,
  BackendConfig,
  BackendId,
  BackendInfo,
} from "./contract.js";

export type VerificationCheckStatus = "passed" | "failed" | "skipped";
export type BackendVerificationStatus = "passed" | "partial" | "failed";
export type OverallVerificationStatus = "passed" | "partial" | "failed";

export interface ContractViolation {
  backendId: BackendId | "all";
  method: string;
  reason: string;
}

export interface VerificationCheck {
  status: VerificationCheckStatus;
  reason?: string;
}

/** Allowlisted auth summary; never serializes unknown adapter-provided fields. */
export interface SafeAuthStatus {
  state: AuthStatus["state"] | "invalid";
  delegated: boolean;
  method: AuthStatus["method"] | "invalid";
  source: "keystore" | "env" | "config" | "none" | "invalid";
  indicators: string[];
}

export interface ExecutionCycleReport {
  status: VerificationCheckStatus;
  eventCount: number;
  sawDone: boolean;
  terminated: boolean;
  reason?: string;
  violations: string[];
}

export interface BackendVerificationReport {
  id: BackendId;
  status: BackendVerificationStatus;
  /** Structural six-method check only; never includes discovery/auth/prepare. */
  contractOk: boolean;
  discovery: BackendInfo | null;
  auth: SafeAuthStatus | null;
  prepare: BackendConfig | null;
  checks: {
    contract: VerificationCheck;
    discovery: VerificationCheck;
    authentication: VerificationCheck;
    prepare: VerificationCheck;
  };
  executionCycle: ExecutionCycleReport;
  skippedReasons: string[];
  violations: ContractViolation[];
}

export interface AdapterVerificationSummary {
  timestamp: string;
  overallStatus: OverallVerificationStatus;
  /** True only when every registered backend is installed and all checks pass. */
  overallPass: boolean;
  errorClassification: VerificationCheck & { violations: string[] };
  backends: Record<BackendId, BackendVerificationReport>;
  violations: ContractViolation[];
}

export type AdapterFactory = (
  id: BackendId,
  options: { homeDir: string; env: NodeJS.ProcessEnv }
) => AIBackendAdapter;

export interface VerifyAllAdaptersOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  workspaceName?: string;
  /** Test seam; production callers should use the default backend factory. */
  adapterFactory?: AdapterFactory;
  /** Explicitly launches each installed backend CLI. Off by default. */
  exerciseExecution?: boolean;
  executionTimeoutMs?: number;
}

const REQUIRED_METHODS: ReadonlyArray<keyof AIBackendAdapter> = [
  "discover",
  "checkAuthentication",
  "prepare",
  "execute",
  "stream",
  "terminate",
];

const SAFE_AUTH_INDICATORS = new Set([
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "CODEX_API_KEY",
  "GOOGLE_API_KEY",
  "GOOSE_PROVIDER",
  "~/.local/share/opencode/auth.json",
  "~/.config/opencode/opencode.json",
  "~/.codex/auth.json",
  "~/.codex/config.toml",
  "~/.config/goose/config.yaml",
]);
const SENSITIVE_ENV_NAME = /API[_-]?KEY|(?:^|[_-])(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE[_-]?KEY|ACCESS[_-]?KEY|AUTH(?:ORIZATION|[_-]?(?:TOKEN|KEY|SECRET))|COOKIE|SESSION[_-]?(?:TOKEN|KEY|SECRET)|DATABASE_URL|CONNECTION_STRING)(?:$|[_-])/i;
const SENSITIVE_OUTPUT_PATTERN = /(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|Bearer\s+[A-Za-z0-9._~+/-]{8,})/i;
const KNOWN_CAPABILITIES = new Set(["structured_sdk", "headless_cli", "json_stream"]);
const REDACTED_VALUE = "[redacted]";

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function collectSensitiveEnvValues(env: NodeJS.ProcessEnv): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!SENSITIVE_ENV_NAME.test(name) || typeof value !== "string" || value.trim().length < 8) continue;
    values.add(value);
    if (value.trim().length >= 8) values.add(value.trim());
  }
  return [...values].sort((a, b) => b.length - a.length);
}

function redactText(value: string, sensitiveValues: readonly string[]): string {
  return sensitiveValues.reduce((result, secret) => result.split(secret).join(REDACTED_VALUE), value);
}

function containsSensitiveValue(value: string, sensitiveValues: readonly string[]): boolean {
  return sensitiveValues.some((secret) => secret.length > 0 && value.includes(secret));
}

function redactSensitiveValues<T>(value: T, sensitiveValues: readonly string[]): T {
  if (typeof value === "string") return redactText(value, sensitiveValues) as T;
  if (Array.isArray(value)) return value.map((item) => redactSensitiveValues(item, sensitiveValues)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        redactText(key, sensitiveValues),
        redactSensitiveValues(item, sensitiveValues),
      ])
    ) as T;
  }
  return value;
}

function isStrictDescendant(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate);
  return Boolean(rel) && rel !== "." && rel !== ".." &&
    !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

async function canonicalizeAllowMissing(target: string): Promise<string> {
  let cursor = resolve(target);
  const missingParts: string[] = [];
  while (true) {
    try {
      const canonical = await realpath(cursor);
      return resolve(canonical, ...missingParts.reverse());
    } catch (error) {
      const code = errorCode(error);
      if (code !== "ENOENT") throw error;
      try {
        const info = await lstat(cursor);
        if (info.isSymbolicLink()) throw new Error("home_path_is_dangling_symlink");
      } catch (statError) {
        const statCode = errorCode(statError);
        if (statCode !== "ENOENT") throw statError;
      }
      const parent = dirname(cursor);
      if (parent === cursor) throw error;
      missingParts.push(basename(cursor));
      cursor = parent;
    }
  }
}

async function findSymlinkComponent(
  canonicalHome: string,
  canonicalCandidate: string
): Promise<"symlink" | "unverifiable" | null> {
  if (canonicalCandidate === canonicalHome || !isStrictDescendant(canonicalHome, canonicalCandidate)) {
    return "unverifiable";
  }
  const rel = relative(canonicalHome, canonicalCandidate);
  let cursor = canonicalHome;
  for (const component of rel.split(sep).filter(Boolean)) {
    cursor = resolve(cursor, component);
    try {
      const info = await lstat(cursor);
      if (info.isSymbolicLink()) return "symlink";
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT") return null;
      return "unverifiable";
    }
  }
  return null;
}

export function verifyAdapterContract(
  adapter: AIBackendAdapter
): ContractViolation[] {
  const violations: ContractViolation[] = [];
  for (const method of REQUIRED_METHODS) {
    if (typeof adapter?.[method] !== "function") {
      violations.push({
        backendId: adapter.id,
        method: String(method),
        reason: `missing_method:${String(method)}`,
      });
    }
  }
  return violations;
}

export function verifyDiscovery(
  info: BackendInfo | null,
  expectedId: BackendId,
  sensitiveValues: readonly string[] = []
): string[] {
  if (!info || typeof info !== "object") return ["discovery_result_missing"];
  const violations: string[] = [];
  if (info.id !== expectedId) violations.push("discovery_backend_id_mismatch");
  if (typeof info.installed !== "boolean") violations.push("discovery_installed_flag_invalid");
  if (!(info.binaryPath === null || typeof info.binaryPath === "string")) {
    violations.push("discovery_binary_path_invalid");
  }
  if (!(info.source === "sandbox" || info.source === "path" || info.source === "none")) {
    violations.push("discovery_source_invalid");
  }
  if (!(info.version === null || typeof info.version === "string")) {
    violations.push("discovery_version_invalid");
  }
  if (!Array.isArray(info.headlessCapabilities) ||
      info.headlessCapabilities.some((item) => typeof item !== "string" || !KNOWN_CAPABILITIES.has(item))) {
    violations.push("discovery_capabilities_invalid");
  }
  if (typeof info.binaryPath === "string" &&
      (SENSITIVE_OUTPUT_PATTERN.test(info.binaryPath) || containsSensitiveValue(info.binaryPath, sensitiveValues))) {
    violations.push("discovery_binary_path_contains_sensitive_data");
  }
  if (typeof info.version === "string" &&
      (SENSITIVE_OUTPUT_PATTERN.test(info.version) || containsSensitiveValue(info.version, sensitiveValues))) {
    violations.push("discovery_version_contains_sensitive_data");
  }
  if (info.installed === true && (!info.binaryPath || !isAbsolute(info.binaryPath) || info.source === "none")) {
    violations.push("discovery_installed_backend_path_inconsistent");
  }
  if (info.installed === false && (info.binaryPath !== null || info.source !== "none")) {
    violations.push("discovery_missing_backend_path_inconsistent");
  }
  return violations;
}

export function verifyAuthentication(auth: AuthStatus | null): string[] {
  if (!auth || typeof auth !== "object") return ["authentication_result_missing"];
  const violations: string[] = [];
  if (auth.delegated !== true) violations.push("auth_must_be_delegated");
  if (!(auth.state === "configured" || auth.state === "unconfigured" || auth.state === "unknown")) {
    violations.push("auth_state_invalid");
  }
  if (!(auth.method === "native_env" || auth.method === "native_config" || auth.method === "none")) {
    violations.push("auth_method_invalid");
  }
  if (auth.source !== undefined && !(auth.source === "keystore" || auth.source === "env" || auth.source === "config" || auth.source === "none")) {
    violations.push("auth_source_invalid");
  }
  if (!Array.isArray(auth.indicators) || auth.indicators.some((item) => typeof item !== "string" || !SAFE_AUTH_INDICATORS.has(item))) {
    violations.push("auth_indicators_invalid_or_unsafe");
  }
  if (auth.state === "configured" && (auth.method === "none" || !auth.indicators?.length)) {
    violations.push("configured_auth_has_no_safe_indicator");
  }
  if (auth.state === "unconfigured" && (auth.method !== "none" || auth.indicators?.length)) {
    violations.push("unconfigured_auth_has_indicators");
  }
  return violations;
}

interface PrepareAnalysis {
  violations: string[];
  safeConfigPaths: string[];
}

async function inspectPrepare(
  config: BackendConfig | null,
  expectedId: BackendId,
  homeDir: string,
  workspaceName: string,
  sensitiveValues: readonly string[] = []
): Promise<PrepareAnalysis> {
  if (!config || typeof config !== "object") {
    return { violations: ["prepare_result_missing"], safeConfigPaths: [] };
  }
  const violations: string[] = [];
  const safeConfigPaths: string[] = [];
  if (config.id !== expectedId) violations.push("prepare_backend_id_mismatch");
  if (!Array.isArray(config.configPaths) || config.configPaths.length === 0) {
    violations.push("prepare_returned_no_config_paths");
    return { violations, safeConfigPaths };
  }

  const lexicalHome = resolve(homeDir);
  const profileRoot = resolve(lexicalHome, ".stridectl", "profiles", workspaceName);
  let canonicalHome: string;
  try {
    canonicalHome = await canonicalizeAllowMissing(lexicalHome);
  } catch {
    return { violations: [...violations, "prepare_home_path_unverifiable"], safeConfigPaths };
  }
  const canonicalProfileRoot = resolve(canonicalHome, ".stridectl", "profiles", workspaceName);

  for (const candidate of config.configPaths) {
    if (typeof candidate !== "string" || !isAbsolute(candidate)) {
      violations.push("prepare_config_path_not_absolute");
      continue;
    }
    if (SENSITIVE_OUTPUT_PATTERN.test(candidate) || containsSensitiveValue(candidate, sensitiveValues)) {
      violations.push("prepare_config_path_contains_sensitive_data");
      continue;
    }

    const resolvedCandidate = resolve(candidate);
    if (!isStrictDescendant(profileRoot, resolvedCandidate)) {
      violations.push("prepare_config_path_outside_workspace_profile");
      continue;
    }
    const relativeToHome = relative(lexicalHome, resolvedCandidate);
    const canonicalCandidate = resolve(canonicalHome, relativeToHome);
    if (!isStrictDescendant(canonicalProfileRoot, canonicalCandidate)) {
      violations.push("prepare_config_path_outside_workspace_profile");
      continue;
    }

    const symlinkStatus = await findSymlinkComponent(canonicalHome, canonicalCandidate);
    if (symlinkStatus === "symlink") {
      violations.push("prepare_config_path_symlink_component");
      continue;
    }
    if (symlinkStatus === "unverifiable") {
      violations.push("prepare_config_path_unverifiable");
      continue;
    }
    safeConfigPaths.push(resolvedCandidate);
  }
  return { violations: [...new Set(violations)], safeConfigPaths };
}

export async function verifyPrepare(
  config: BackendConfig | null,
  expectedId: BackendId,
  homeDir: string,
  workspaceName: string,
  sensitiveValues: readonly string[] = []
): Promise<string[]> {
  return (await inspectPrepare(config, expectedId, homeDir, workspaceName, sensitiveValues)).violations;
}

/** Pure self-check for the error taxonomy. It never contacts a backend. */
export function verifyErrorClassification(): string[] {
  const cases = [
    ["401 unauthorized", 1, "auth_required", false],
    ["HTTP 429 rate limit", 1, "rate_limited", true],
    ["request timed out", 1, "timeout", true],
    ["operation cancelled by SIGTERM", 143, "cancelled", false],
    ["backend_not_installed:codex", 1, "binary_missing", false],
    ["unclassified child failure", 2, "execution_failed", false],
  ] as const;
  const violations: string[] = [];
  for (const [message, exitCode, expectedCode, expectedRetryable] of cases) {
    const actual = classifyBackendError("opencode", message, exitCode);
    if (actual.code !== expectedCode || actual.retryable !== expectedRetryable) {
      violations.push(`classification_mismatch:${expectedCode}`);
    }
    if (actual.delegatedAuthHint !== (expectedCode === "auth_required")) {
      violations.push(`delegated_auth_hint_mismatch:${expectedCode}`);
    }
  }
  return violations;
}

/**
 * Explicit lifecycle exercise. This invokes adapter.execute() and may consume
 * provider quota or cause backend-side effects. It is never called by default.
 */
export async function verifyExecutionCycle(
  adapter: AIBackendAdapter,
  options: { workspaceName?: string; timeoutMs?: number } = {}
): Promise<ExecutionCycleReport> {
  const timeoutMs = Math.max(250, Math.min(30_000, Number(options.timeoutMs) || 5_000));
  const workspaceName = options.workspaceName ?? "verify-ws";
  const exerciseDir = await mkdtemp(resolve(tmpdir(), "stridectl-verify-exercise-"));
  const violations: string[] = [];
  let eventCount = 0;
  let sawDone = false;
  let terminated = false;
  let execution: Awaited<ReturnType<AIBackendAdapter["execute"]>> | null = null;
  let executePhaseTimedOut = false;
  let streamTimedOut = false;
  let failureReason: string | undefined;
  const controller = new AbortController();

  try {
    const request: AIRequest = {
      prompt: "stridectl adapter conformance smoke test; do not modify files or invoke tools",
      workspace: { name: workspaceName, rootDir: exerciseDir },
      cwd: exerciseDir,
      timeoutMs,
      signal: controller.signal,
    };
    const executePromise = Promise.resolve().then(() => adapter.execute(request));
    // A non-cooperative adapter may resolve after the deadline. Terminate any
    // late execution rather than leaving a child process running unobserved.
    void executePromise.then((lateExecution) => {
      if (executePhaseTimedOut && !execution) {
        void Promise.resolve()
          .then(() => adapter.terminate(lateExecution))
          .catch(() => undefined);
      }
    }, () => undefined);

    let executeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      execution = await Promise.race([
        executePromise,
        new Promise<never>((_, reject) => {
          executeTimer = setTimeout(() => {
            executePhaseTimedOut = true;
            controller.abort();
            reject(new Error("execution_execute_timeout"));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (executeTimer) clearTimeout(executeTimer);
    }

    const consume = async () => {
      for await (const event of adapter.stream(execution!)) {
        eventCount += 1;
        if (event.type === "error") violations.push("execution_stream_emitted_error");
        if (event.type === "done") {
          sawDone = true;
          if (event.payload.exitCode !== 0) violations.push("execution_exit_not_zero");
        }
      }
    };
    let streamTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        consume(),
        new Promise<never>((_, reject) => {
          streamTimer = setTimeout(() => {
            streamTimedOut = true;
            reject(new Error("execution_stream_timeout"));
          }, timeoutMs + 1_500);
        }),
      ]);
    } finally {
      if (streamTimer) clearTimeout(streamTimer);
    }
    if (!sawDone) violations.push("execution_done_event_missing");
  } catch {
    if (executePhaseTimedOut) {
      failureReason = "execute_phase_timed_out";
      violations.push("execution_execute_timeout");
    } else if (streamTimedOut) {
      failureReason = "execution_stream_timed_out";
      violations.push("execution_stream_timeout");
    } else {
      failureReason = "execution_cycle_failed";
      violations.push("execution_cycle_failed_or_timed_out");
    }
  } finally {
    if (execution) {
      try {
        await adapter.terminate(execution);
        terminated = true;
      } catch {
        violations.push("execution_termination_failed");
      }
    }
    try {
      await rm(exerciseDir, { recursive: true, force: true });
    } catch {
      violations.push("execution_workspace_cleanup_failed");
    }
  }

  return {
    status: violations.length === 0 ? "passed" : "failed",
    eventCount,
    sawDone,
    terminated,
    ...(failureReason ? { reason: failureReason } : {}),
    violations,
  };
}

function check(status: VerificationCheckStatus, reason?: string): VerificationCheck {
  return reason ? { status, reason } : { status };
}

function sanitizeDiscovery(
  info: BackendInfo | null,
  expectedId: BackendId,
  sensitiveValues: readonly string[]
): BackendInfo | null {
  if (!info || typeof info !== "object") return null;
  const source = info.source === "sandbox" || info.source === "path" || info.source === "none"
    ? info.source
    : "none";
  const binaryPath = typeof info.binaryPath === "string" && isAbsolute(info.binaryPath) &&
    !SENSITIVE_OUTPUT_PATTERN.test(info.binaryPath) && !containsSensitiveValue(info.binaryPath, sensitiveValues)
    ? info.binaryPath
    : null;
  return {
    id: expectedId,
    installed: info.installed === true,
    binaryPath,
    source,
    version: typeof info.version === "string"
      ? (SENSITIVE_OUTPUT_PATTERN.test(info.version)
          ? REDACTED_VALUE
          : redactText(info.version, sensitiveValues).slice(0, 120))
      : null,
    headlessCapabilities: Array.isArray(info.headlessCapabilities)
      ? info.headlessCapabilities.filter((item): item is BackendInfo["headlessCapabilities"][number] =>
          typeof item === "string" && KNOWN_CAPABILITIES.has(item))
      : [],
  };
}

function sanitizeAuth(auth: AuthStatus | null): SafeAuthStatus | null {
  if (!auth || typeof auth !== "object") return null;
  const validStates = ["configured", "unconfigured", "unknown"] as const;
  const validMethods = ["native_env", "native_config", "keystore", "none"] as const;
  const validSources = ["keystore", "env", "config", "none"] as const;
  const state = validStates.includes(auth.state) ? auth.state : "invalid";
  const method = validMethods.includes(auth.method) ? auth.method : "invalid";
  const source: SafeAuthStatus["source"] =
    auth.source && (validSources as readonly string[]).includes(auth.source) ? auth.source : "invalid";
  return {
    state,
    delegated: auth.delegated === true,
    method,
    source,
    indicators: Array.isArray(auth.indicators)
      ? auth.indicators.filter((item) => typeof item === "string" && SAFE_AUTH_INDICATORS.has(item))
      : [],
  };
}

function sanitizePrepare(
  config: BackendConfig | null,
  expectedId: BackendId,
  safeConfigPaths: string[]
): BackendConfig | null {
  if (!config || typeof config !== "object" || !Array.isArray(config.configPaths)) return null;
  return { id: expectedId, configPaths: safeConfigPaths };
}

function addIssues(target: ContractViolation[], backendId: BackendId | "all", method: string, reasons: string[]) {
  for (const reason of reasons) target.push({ backendId, method, reason });
}

export async function verifyAllAdapters(
  options: VerifyAllAdaptersOptions = {}
): Promise<AdapterVerificationSummary> {
  const homeDir = resolve(options.homeDir ?? homedir());
  const env = options.env ?? process.env;
  const sensitiveValues = collectSensitiveEnvValues(env);
  const workspaceName = options.workspaceName ?? "verify-ws";
  if (!workspaceName.trim() || workspaceName === "." || workspaceName === ".." || /[\\/]/.test(workspaceName)) {
    throw new Error("workspace_name_invalid");
  }
  const factory = options.adapterFactory ?? ((id, factoryOptions) => createBackendAdapter(id, factoryOptions));
  const allViolations: ContractViolation[] = [];
  const backends = {} as Record<BackendId, BackendVerificationReport>;

  for (const id of DEFAULT_BACKEND_IDS) {
    const adapter = factory(id, { homeDir, env });
    const violations = verifyAdapterContract(adapter);
    const available = (method: keyof AIBackendAdapter) => typeof adapter?.[method] === "function";

    let discovery: BackendInfo | null = null;
    let auth: SafeAuthStatus | null = null;
    let prepare: BackendConfig | null = null;
    const checks = {
      contract: check(violations.length ? "failed" : "passed", violations.length ? "structural_contract_violations" : undefined),
      discovery: check("skipped", "not_run"),
      authentication: check("skipped", "not_run"),
      prepare: check("skipped", "not_run"),
    };

    if (available("discover")) {
      try {
        const rawDiscovery = await adapter.discover();
        const issues = verifyDiscovery(rawDiscovery, id, sensitiveValues);
        discovery = sanitizeDiscovery(rawDiscovery, id, sensitiveValues);
        addIssues(violations, id, "discover", issues);
        checks.discovery = check(issues.length ? "failed" : "passed", issues[0]);
      } catch {
        addIssues(violations, id, "discover", ["discovery_operation_failed"]);
        checks.discovery = check("failed", "discovery_operation_failed");
      }
    } else {
      checks.discovery = check("failed", "discover_method_missing");
    }

    if (available("checkAuthentication")) {
      try {
        const rawAuth = await adapter.checkAuthentication();
        const issues = verifyAuthentication(rawAuth);
        auth = sanitizeAuth(rawAuth);
        addIssues(violations, id, "checkAuthentication", issues);
        checks.authentication = check(issues.length ? "failed" : "passed", issues[0]);
      } catch {
        addIssues(violations, id, "checkAuthentication", ["authentication_operation_failed"]);
        checks.authentication = check("failed", "authentication_operation_failed");
      }
    } else {
      checks.authentication = check("failed", "checkAuthentication_method_missing");
    }

    if (available("prepare")) {
      try {
        const rawPrepare = await adapter.prepare({ name: workspaceName, rootDir: homeDir });
        const analysis = await inspectPrepare(rawPrepare, id, homeDir, workspaceName, sensitiveValues);
        prepare = sanitizePrepare(rawPrepare, id, analysis.safeConfigPaths);
        addIssues(violations, id, "prepare", analysis.violations);
        checks.prepare = check(analysis.violations.length ? "failed" : "passed", analysis.violations[0]);
      } catch {
        addIssues(violations, id, "prepare", ["prepare_operation_failed"]);
        checks.prepare = check("failed", "prepare_operation_failed");
      }
    } else {
      checks.prepare = check("failed", "prepare_method_missing");
    }

    const skippedReasons: string[] = [];
    let executionCycle: ExecutionCycleReport = {
      status: "skipped",
      eventCount: 0,
      sawDone: false,
      terminated: false,
      violations: [],
    };
    if (discovery?.installed !== true && checks.discovery.status === "passed") {
      skippedReasons.push("backend_not_installed");
    }

    if (options.exerciseExecution) {
      if (discovery?.installed === true && REQUIRED_METHODS.every((method) => available(method))) {
        executionCycle = await verifyExecutionCycle(adapter, {
          workspaceName,
          timeoutMs: options.executionTimeoutMs,
        });
        if (executionCycle.status === "failed") {
          addIssues(violations, id, "executionCycle", executionCycle.violations);
        }
      } else {
        executionCycle = {
          ...executionCycle,
          reason: "backend_missing_or_contract_incomplete",
        };
        skippedReasons.push("execution_exercise_not_available");
      }
    }

    const backendStatus: BackendVerificationStatus = violations.length
      ? "failed"
      : discovery?.installed === true
        ? "passed"
        : "partial";

    const report: BackendVerificationReport = {
      id,
      status: backendStatus,
      contractOk: checks.contract.status === "passed",
      discovery,
      auth,
      prepare,
      checks,
      executionCycle,
      skippedReasons,
      violations,
    };
    backends[id] = report;
    allViolations.push(...violations);
  }

  const classificationViolations = verifyErrorClassification();
  const errorClassification = {
    status: classificationViolations.length ? "failed" as const : "passed" as const,
    ...(classificationViolations.length ? { reason: "error_classification_self_check_failed" } : {}),
    violations: classificationViolations,
  };
  if (classificationViolations.length) {
    addIssues(allViolations, "all", "errorClassification", classificationViolations);
  }

  const hasFailed = allViolations.length > 0 || Object.values(backends).some((backend) => backend.status === "failed");
  const hasSkipped = Object.values(backends).some((backend) => backend.status === "partial");
  const overallStatus: OverallVerificationStatus = hasFailed ? "failed" : hasSkipped ? "partial" : "passed";

  return redactSensitiveValues({
    timestamp: new Date().toISOString(),
    overallStatus,
    overallPass: overallStatus === "passed",
    errorClassification,
    backends,
    violations: allViolations,
  }, sensitiveValues);
}
